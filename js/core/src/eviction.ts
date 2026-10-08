import type { CacheEntry, StorageAdapter, ProactiveSweepConfig, IdleCacheDecayConfig } from "./types.js";
import { asError } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import type { MetadataStore } from "./metadata-store.js";
import type { CacheEventEmitter } from "./event-emitter.js";
import type { PluginRunner } from "./plugin-runner.js";

const DEFAULT_LAST_ACTIVE_KEY = "__mediacache_lastActiveAt__";

/** Candidates requested per ranking round (query pushdown or in-memory sort). */
const EVICTION_BATCH = 16;

/**
 * Eviction manager - handles policy-based eviction, TTL expiry, and size-based cleanup.
 * The Great Forgetting is not chaos; it is governed by policy.
 */
export class EvictionManager {
  /** Running totals, so a pass can report what it actually freed. */
  private evictedBytes = 0;
  private evictedCount = 0;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private proactiveSweepTimer: ReturnType<typeof setInterval> | null = null;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;
  private visibilityHandler: (() => void) | null = null;
  /** Fire-and-forget work in flight, so {@link drain} can wait for it. */
  private readonly background = new Set<Promise<unknown>>();
  private policyType: string;
  private lastActiveAt: number = Date.now();
  private proactiveSweepConfig: Required<ProactiveSweepConfig>;
  private idleCacheDecayConfig: Required<IdleCacheDecayConfig>;
  readonly lastActiveKey: string;

  private onChunkEvict?: (parentCacheKey: string, chunkStart: number, chunkEnd: number) => Promise<void>;

  /** Keys that must not be evicted right now (in-flight download / actively
   *  streamed video). Deleting their bytes mid-write would corrupt the stream. */
  private isProtected?: (cacheKey: string) => boolean;

  constructor(
    private storage: StorageAdapter,
    private metadata: MetadataStore,
    private emitter: CacheEventEmitter,
    private plugins: PluginRunner,
    private maxSizeBytes: number | null,
    private cleanupIntervalMs: number | null,
    policyType: string = "decay",
    proactiveSweep?: ProactiveSweepConfig,
    idleCacheDecay?: IdleCacheDecayConfig,
    _name?: string,
    onChunkEvict?: (parentCacheKey: string, chunkStart: number, chunkEnd: number) => Promise<void>,
    private readonly log: Log = silentLog,
  ) {
    this.onChunkEvict = onChunkEvict;
    this.policyType = policyType;
    // Namespacing is applied by the wrapped storage adapter (design §9.2), so
    // this is a plain logical key - `_name` is retained only for call-site
    // positional compatibility.
    this.lastActiveKey = DEFAULT_LAST_ACTIVE_KEY;
    this.proactiveSweepConfig = {
      enabled: proactiveSweep?.enabled ?? false,
      targetPercent: proactiveSweep?.targetPercent ?? 50,
      intervalHours: proactiveSweep?.intervalHours ?? 24,
    };
    this.idleCacheDecayConfig = {
      enabled: idleCacheDecay?.enabled ?? false,
      halfLifeDays: idleCacheDecay?.halfLifeDays ?? 7,
      minBudgetBytes: idleCacheDecay?.minBudgetBytes ?? 0,
      sweepIntervalHours: idleCacheDecay?.sweepIntervalHours ?? 12,
    };
  }

  /**
   * Register a predicate identifying keys that must never be evicted right now
   * (e.g. a resource with an in-flight download or an actively-streamed video).
   * Applied by every size-driven sweep so a stream is never deleted mid-write.
   */
  setProtectedKeyPredicate(pred: (cacheKey: string) => boolean): void {
    this.isProtected = pred;
  }

  async start(): Promise<void> {
    // Restore persisted lastActiveAt
    await this.loadLastActiveAt();

    // Startup catch-up sweep (before markActive resets the idle budget)
    await this.runBackgroundSweep();

    this.markActive();

    if (this.cleanupIntervalMs && this.cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        void this.track(this.runCleanup()).catch((err: unknown) => {
          this.log.error("eviction.failed", { reason: "scheduled-cleanup", error: asError(err) });
        });
      }, this.cleanupIntervalMs);
    }

    if (this.proactiveSweepConfig.enabled) {
      const intervalMs = this.proactiveSweepConfig.intervalHours * 3_600_000;
      this.proactiveSweepTimer = setInterval(() => {
        void this.track(this.runProactiveSweep()).catch((err: unknown) => {
          this.log.error("eviction.failed", { reason: "proactive-sweep", error: asError(err) });
        });
      }, intervalMs);
    }

    if (this.idleCacheDecayConfig.enabled) {
      const intervalMs = this.idleCacheDecayConfig.sweepIntervalHours * 3_600_000;
      this.idleSweepTimer = setInterval(() => {
        void this.track(this.runIdleSweep()).catch((err: unknown) => {
          this.log.error("eviction.failed", { reason: "idle-sweep", error: asError(err) });
        });
      }, intervalMs);
    }

    if (typeof document !== "undefined") {
      this.visibilityHandler = () => {
        if (document.visibilityState === "hidden") {
          void this.track(this.persistLastActiveAt());
        } else {
          void this.track(this.runBackgroundSweep().then(() => this.markActive()));
        }
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
    }
  }

  /**
   * Wait for background work that has already started.
   *
   * `stop()` cancels the *timers*, but a sweep the timer already fired keeps
   * deleting files, and `markActive()` writes the last-active marker without
   * awaiting it. Both outlive teardown, so a caller that tears the cache down
   * and then removes its directory races writes it has no way to see. Call
   * after `stop()`.
   */
  async drain(): Promise<void> {
    // A loop, not a single await: draining work can start more of it -
    // `runBackgroundSweep().then(markActive)` schedules a write as it settles.
    while (this.background.size > 0) {
      await Promise.allSettled([...this.background]);
    }
  }

  /** Register async work started outside a caller's await, so `drain()` sees it. */
  private track<T>(work: Promise<T>): Promise<T> {
    this.background.add(work);
    void work.catch(() => {}).then(() => this.background.delete(work));
    return work;
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.proactiveSweepTimer) {
      clearInterval(this.proactiveSweepTimer);
      this.proactiveSweepTimer = null;
    }
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
  }

  markActive(): void {
    this.lastActiveAt = Date.now();
    void this.track(this.persistLastActiveAt());
  }

  /**
   * Run a full cleanup cycle: remove expired entries, then enforce size limit.
   */
  async runCleanup(): Promise<void> {
    const startedAt = Date.now();
    const before = this.evictedBytes;
    const countBefore = this.evictedCount;

    await this.removeExpired();
    await this.enforceSizeLimit();

    const entriesEvicted = this.evictedCount - countBefore;
    if (entriesEvicted > 0) {
      this.log.debug("eviction.run", {
        entriesEvicted,
        freedBytes: this.evictedBytes - before,
        durationMs: Date.now() - startedAt,
        reason: "cleanup",
      });
    }
  }

  /**
   * Remove entries past their TTL - but preserve stale entries that carry
   * revalidation tokens (ETag / Last-Modified).  Those stay in the index so
   * the strategy engine can send If-None-Match / If-Modified-Since and get a
   * cheap 304 instead of re-downloading.  They still count toward the size
   * budget, so enforceSizeLimit() can reclaim them under pressure.
   */
  async removeExpired(): Promise<void> {
    const now = Date.now();
    const expired = this.metadata.getExpired(now);

    for (const entry of expired) {
      if (entry.etag || entry.lastModified) continue;
      await this.evictEntry(entry, "ttl");
    }
  }

  /**
   * One ranked batch of eviction candidates: tier-3 query pushdown when the
   * index adapter + policy support it (tier3-query-pushdown-design.md §3),
   * otherwise the in-memory ranking. Batched (vs the old 1-per-loop) so the
   * in-memory path sorts once per `EVICTION_BATCH` evictions instead of once
   * per eviction - safe because evicting an entry never changes the ranking
   * inputs of the remaining candidates.
   */
  private async nextCandidateBatch(): Promise<CacheEntry[]> {
    return (
      (await this.metadata.getEvictionCandidatesViaQuery(
        EVICTION_BATCH,
        this.isProtected,
      )) ?? this.metadata.getEvictionCandidates(EVICTION_BATCH, this.isProtected)
    );
  }

  /**
   * A batch can go stale mid-drain: evicting the last chunk of a parent
   * cascades into removing the parent (and vice versa a parent eviction
   * removes its chunks), so later batch members may already be gone. Skip
   * them instead of re-evicting (which would emit duplicate events).
   */
  private isCandidateAlive(entry: CacheEntry): boolean {
    return entry.parentCacheKey
      ? this.metadata.getChunkRow(entry.cacheKey) != null
      : this.metadata.has(entry.cacheKey);
  }

  /**
   * Enforce the maximum cache size by evicting entries per the configured policy.
   */
  async enforceSizeLimit(): Promise<void> {
    if (this.maxSizeBytes === null) return;

    let totalSize = await this.storage.getTotalSize();
    let vetoed = false;
    let exhausted = false;

    while (totalSize > this.maxSizeBytes) {
      const batch = await this.nextCandidateBatch();
      if (batch.length === 0) break;

      let progressed = false;
      for (const entry of batch) {
        if (totalSize <= this.maxSizeBytes) break;
        if (!this.isCandidateAlive(entry)) continue;

        const allowed = await this.plugins.runCacheWillEvict(
          entry.url,
          entry.cacheKey,
          {}
        );
        if (!allowed) {
          this.log.debug("eviction.vetoed", { cacheKey: entry.cacheKey, plugin: "cacheWillEvict" });
          vetoed = true;
          // Skip this candidate, not the pass. The hook vetoes *an* eviction,
          // and a cache with one protected entry near the front of the
          // candidate order would otherwise stop evicting anything at all and
          // sit over budget indefinitely. The C++ core has always done this
          // (`eviction_manager.cpp`, `++vetoed; continue;`). Termination is
          // unchanged: a batch where every candidate is vetoed leaves
          // `progressed` false and breaks out as exhausted.
          continue;
        }

        await this.evictEntry(entry, this.policyType);
        totalSize -= entry.size;
        progressed = true;
      }
      if (!progressed) {
        exhausted = true;
        break;
      }
    }

    // Leaving this pass over budget is not self-correcting: the next pass will
    // face the same protected set. Saying so once per pass is how anyone finds
    // out their cache has stopped honouring its limit.
    if (totalSize > this.maxSizeBytes) {
      this.log.warn("eviction.blocked", {
        reason: vetoed ? "plugin-veto" : exhausted ? "candidates-protected" : "no-candidates",
        totalBytes: totalSize,
        maxSizeBytes: this.maxSizeBytes,
        message: "the cache is above its size budget and this pass could not reduce it",
      });
    }
  }

  /**
   * Evict a single entry by key. Top-level keys resolve from the index;
   * synthetic chunk keys (`<parent>:range:<start>-<end>`) resolve from the
   * parent's packed table (§9) so callers can still evict one chunk by key.
   */
  async evict(
    cacheKey: string,
    reason: string
  ): Promise<void> {
    const entry =
      this.metadata.get(cacheKey) ?? this.metadata.getChunkRow(cacheKey) ?? { cacheKey };
    await this.evictEntry(entry, reason);
  }

  /**
   * Evict a candidate row. Accepts real index entries AND ephemeral chunk rows
   * from `getEvictionCandidates()` / `getExpired()` (which carry `parentCacheKey` +
   * `chunkStart`/`chunkEnd` but do not live in the index map).
   */
  private async evictEntry(
    entry: Partial<CacheEntry> & { cacheKey: string },
    reason: string,
  ): Promise<void> {
    const cacheKey = entry.cacheKey;
    const freedBytes = entry.size ?? 0;
    this.evictedBytes += freedBytes;
    this.evictedCount += 1;

    if (entry.parentCacheKey) {
      // Evicting a chunk - delete only the chunk's bytes, then its packed-table
      // record. `storage.delete(cacheKey)` reclaims the chunked-mode fragment blob
      // (same key string); `onChunkEvict` → RangeStore.deleteRange updates the
      // manifest and handles segmented/sparse shapes.
      await this.storage.delete(cacheKey);
      if (this.onChunkEvict && entry.chunkStart != null && entry.chunkEnd != null) {
        await this.onChunkEvict(entry.parentCacheKey, entry.chunkStart, entry.chunkEnd);
      }
      if (entry.chunkStart != null && entry.chunkEnd != null) {
        this.metadata.removeChunkMeta(entry.parentCacheKey, entry.chunkStart, entry.chunkEnd);
      }

      // Update parent's cached size
      const parent = this.metadata.get(entry.parentCacheKey);
      if (parent) {
        parent.size = Math.max(0, parent.size - freedBytes);
        parent.bytesReceived = parent.size;
        if (parent.totalBytes && parent.totalBytes > 0) {
          parent.complete = parent.size >= parent.totalBytes;
        }
        this.metadata.set(entry.parentCacheKey, parent);
      }

      // If no chunks remain, remove parent too
      const remaining = this.metadata.getChunks(entry.parentCacheKey);
      if (remaining.length === 0) {
        const parentEntry = this.metadata.get(entry.parentCacheKey);
        const parentFreed = parentEntry?.size ?? 0;
        await this.storage.delete(entry.parentCacheKey);
        this.metadata.delete(entry.parentCacheKey);
        this.emitter.emit({
          type: "cacheEvicted",
          timestamp: Date.now(),
          cacheKey: entry.parentCacheKey,
          reason,
          freedBytes: parentFreed,
        });
      }
    } else if (entry.videoEvictionMode || (entry.chunks && Object.keys(entry.chunks).length > 0)) {
      // Evicting a video parent - also remove all its chunks (packed table)
      const chunks = this.metadata.getChunks(cacheKey);
      for (const chunk of chunks) {
        await this.storage.delete(chunk.cacheKey);
        if (this.onChunkEvict && chunk.chunkStart != null && chunk.chunkEnd != null) {
          await this.onChunkEvict(cacheKey, chunk.chunkStart, chunk.chunkEnd);
        }
      }
      this.metadata.removeChunks(cacheKey);
      await this.storage.delete(cacheKey);
      this.metadata.delete(cacheKey);
    } else {
      // Regular non-video entry
      await this.storage.delete(cacheKey);
      this.metadata.delete(cacheKey);
    }

    await this.metadata.persist();

    this.emitter.emit({
      type: "cacheEvicted",
      timestamp: Date.now(),
      cacheKey,
      reason,
      freedBytes,
    });
  }

  /**
   * Proactive sweep: trim to targetPercent of maxSizeBytes, even when under limit.
   */
  async runProactiveSweep(): Promise<number> {
    // On-demand contract: this always runs. `proactiveSweep.enabled` gates only
    // the automatic timer (see runBackgroundSweep / start), not manual calls
    // through `cache.runProactiveSweep()`. A disabled config still carries a
    // sensible targetPercent (default 50), so a caller can reclaim to that
    // watermark whenever they choose.
    if (this.maxSizeBytes === null) return 0;

    const targetSize = this.maxSizeBytes * this.proactiveSweepConfig.targetPercent / 100;

    let count = 0;
    await this.removeExpired();

    let totalSize = await this.storage.getTotalSize();
    while (totalSize > targetSize) {
      const batch = await this.nextCandidateBatch();
      if (batch.length === 0) break;

      let progressed = false;
      for (const entry of batch) {
        if (totalSize <= targetSize) break;
        if (!this.isCandidateAlive(entry)) continue;

        await this.evictEntry(entry, this.policyType);
        totalSize -= entry.size;
        count++;
        progressed = true;
      }
      if (!progressed) break;
    }
    return count;
  }

  /**
   * Idle sweep: compute decaying budget based on inactivity, evict down to it.
   */
  async runIdleSweep(): Promise<number> {
    if (!this.idleCacheDecayConfig.enabled || this.maxSizeBytes === null) return 0;

    const budget = this.computeIdleBudget();

    let count = 0;
    await this.removeExpired();

    let totalSize = await this.storage.getTotalSize();
    while (totalSize > budget) {
      const batch = await this.nextCandidateBatch();
      if (batch.length === 0) break;

      let progressed = false;
      for (const entry of batch) {
        if (totalSize <= budget) break;
        if (!this.isCandidateAlive(entry)) continue;

        await this.evictEntry(entry, this.policyType);
        totalSize -= entry.size;
        count++;
        progressed = true;
      }
      if (!progressed) break;
    }
    return count;
  }

  /**
   * Run both proactive sweep and idle sweep.
   */
  async runBackgroundSweep(): Promise<number> {
    // Automatic aggregate sweep - honours the enable flags (runProactiveSweep
    // itself no longer self-gates, so the check lives here). runIdleSweep keeps
    // its own guard.
    let total = 0;
    if (this.proactiveSweepConfig.enabled) total += await this.runProactiveSweep();
    total += await this.runIdleSweep();
    return total;
  }

  /**
   * Compute the effective cache budget based on idle time.
   * budget = maxSizeBytes * exp(-ln2 / halfLifeDays * idleDays)
   */
  computeIdleBudget(): number {
    if (!this.idleCacheDecayConfig.enabled || this.maxSizeBytes === null) {
      return this.maxSizeBytes ?? Infinity;
    }

    const idleMs = Date.now() - this.lastActiveAt;
    // Treat sub-second gaps as "just active" - otherwise floating-point
    // `Math.exp` of a near-zero exponent yields 0.99999… and `Math.floor`
    // silently eats one byte of budget right after `markActive()`.
    if (idleMs < 1000) return this.maxSizeBytes;

    const idleDays = idleMs / 86_400_000;
    const halfLifeDays = this.idleCacheDecayConfig.halfLifeDays || 7;

    const decayFactor = Math.exp(-Math.LN2 / halfLifeDays * idleDays);
    let budget = Math.round(this.maxSizeBytes * decayFactor);

    budget = Math.max(budget, this.idleCacheDecayConfig.minBudgetBytes);
    budget = Math.min(budget, this.maxSizeBytes);

    return budget;
  }

  private async loadLastActiveAt(): Promise<void> {
    try {
      const raw = await this.storage.read(this.lastActiveKey);
      if (raw) {
        const text = new TextDecoder().decode(raw);
        const val = parseInt(text, 10);
        if (!isNaN(val) && val > 0) {
          this.lastActiveAt = val;
        }
      }
    } catch (err) {
      // Falling back to "now" makes the cache look freshly active, which delays
      // idle decay rather than breaking it.
      this.log.warn("storage.read_failed", {
        reason: "last-active-marker",
        error: asError(err),
      });
    }
  }

  private async persistLastActiveAt(): Promise<void> {
    try {
      const buf = new TextEncoder().encode(String(this.lastActiveAt)).buffer as ArrayBuffer;
      await this.storage.write(this.lastActiveKey, buf);
    } catch (err) {
      this.log.warn("index.flush_failed", {
        reason: "last-active-marker",
        error: asError(err),
      });
    }
  }

  /**
   * Check a single entry on access - evict if expired AND has no revalidation
   * tokens.  Entries with ETag / Last-Modified are kept so the strategy engine
   * can 304-revalidate cheaply on the next get().
   * Returns true if the entry is still valid (or revalidatable).
   */
  isValid(cacheKey: string): boolean {
    const entry = this.metadata.get(cacheKey);
    if (!entry) return false;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      if (entry.etag || entry.lastModified) {
        return false; // stale but revalidatable - don't evict
      }
      void this.track(this.evict(cacheKey, "ttl"));
      return false;
    }
    return !entry.stale;
  }
}
