import type {
  CacheEntry,
  CacheStrategy,
  ChunkMeta,
  FailureRecord,
  StorageAdapter,
  IndexPersistenceConfig,
  IndexCoherenceConfig,
  VideoShape,
} from "./types.js";
import type { IndexAdapter } from "./index-storage.js";
import type { EvictionPolicy } from "./eviction-policy.js";
import { StorageBackedIndexAdapter } from "./index-storage.js";
import { asError } from "./errors.js";
import {
  isFailureOnlyEntry,
  isSweepable,
  type NegativeCacheOptions,
} from "./negative-cache.js";
import { silentLog, type Log } from "./logging/index.js";
import { ttlIsSet } from "./ttl.js";

/** Catch clauses hand us `unknown`; the log contract wants an Error. */
const METADATA_PREFIX = "__meta__:";
const DEFAULT_INDEX_KEY = "__meta_index__";

/**
 * Pre-§9 indexes materialised one `CacheEntry` per chunk
 * (`<parent>:range:<s>-<e>` with `parentCacheKey` set) alongside the packed table.
 * The packed table is the single source of truth now; stale persisted child
 * rows are dropped at load (pre-release clean break, no migration).
 */
function isLegacyChildRow(entry: CacheEntry): boolean {
  return entry.parentCacheKey != null && entry.parentCacheKey !== "";
}

/**
 * Records persisted before the `key` → `cacheKey` rename carry no `cacheKey`.
 * They are dropped at load rather than migrated (pre-release clean break).
 */
function isPreCacheKeyRecord(entry: CacheEntry): boolean {
  return typeof entry.cacheKey !== "string";
}

/** Tier-2 parent record: chunks are their own records - never embed the table. */
function stripChunks(entry: CacheEntry): CacheEntry {
  if (!entry.chunks) return entry;
  const { chunks: _chunks, ...rest } = entry;
  return rest as CacheEntry;
}

/** Resolved cadence after defaults (design §9.6). */
interface ResolvedPersistence {
  mode: "auto" | "coalesced" | "through";
  debounceMs: number;
  maxDelayMs: number;
  maxBatch: number;
  flushOnHidden: boolean;
}

const DEFAULT_PERSISTENCE: ResolvedPersistence = {
  mode: "auto",
  debounceMs: 100,
  maxDelayMs: 1000,
  maxBatch: 256,
  flushOnHidden: true,
};

/** Resolved cross-realm coherence after defaults (design §9.6 / persistence doc §5). */
interface ResolvedCoherence {
  shared: boolean;
  readThrough: boolean;
  staleMs: number;
}

/**
 * Manages cache entry metadata, persisted via an IndexAdapter.
 * By default falls back to the main StorageAdapter (wrapped).
 *
 * Persistence is **capability-driven** (design §9.4/§9.6): on a blob-tier
 * adapter the in-memory `Map` is authoritative and is written back as one blob;
 * on a granular adapter (`capabilities.granularEntries`) only the entries that
 * actually changed are written/deleted per-record. A **per-entry dirty set**
 * (not a single bool) drives both, so a coalesced flush touches only what moved.
 */
export class MetadataStore {
  private cache = new Map<string, CacheEntry>();
  /** Keys whose entry changed since the last flush (upsert/access/stale). */
  private dirtyCacheKeys = new Set<string>();
  /** Keys removed since the last flush (delete/clear/chunk removal). */
  private removedCacheKeys = new Set<string>();
  /**
   * Tier-2 only: packed-table chunk ids changed / removed since the last flush,
   * grouped by parent. A chunk mutation on a tier-2 backend dirties ONLY its
   * chunk record - never the parent entry - so a segment write persists as one
   * O(1) `putChunk` instead of re-putting the parent's whole table (§9 of
   * storage-vs-index-what-lives-where.md).
   */
  private dirtyChunks = new Map<string, Set<string>>();
  private removedChunks = new Map<string, Set<string>>();
  private indexStorage: IndexAdapter;
  private evictionPolicy: EvictionPolicy | null = null;
  readonly indexKey: string;

  /** Whether the index adapter supports per-record writes (tier 1). */
  private readonly granular: boolean;
  /** Whether the index adapter supports per-chunk records (tier 2). */
  private readonly chunksGranular: boolean;
  private readonly persistence: ResolvedPersistence;
  private readonly coherence: ResolvedCoherence;
  /** Read-through recency: epoch ms of the last backend consult per key. */
  private lastReadAt = new Map<string, number>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** The flush currently writing, so a later one queues behind it. */
  private inflight: Promise<void> | null = null;
  private firstDirtyAt = 0;
  private disposed = false;
  private hiddenFlushHandler: (() => void) | null = null;
  /**
   * Tier-3 pushdown eligibility cache (§ tier3-query-pushdown-design 3.1):
   * chunk-granularity parents disable the query path (their candidates are
   * synthesized from packed chunk tables, which the backend can't rank).
   * Recomputed lazily - invalidated at the markDirty/markRemoved choke points
   * every mutation flows through, plus load/read-through adoption.
   */
  private chunkParentsStale = true;
  private chunkParentsCached = false;
  /** Latched off after an adapter `evictionCandidates` throw (fail-safe). */
  private queryPushdownDisabled = false;

  constructor(
    storage: StorageAdapter,
    indexStorage?: IndexAdapter,
    persistence?: IndexPersistenceConfig,
    coherence?: IndexCoherenceConfig,
    /**
     * The owning cache's log. Optional so a test can construct a store in
     * isolation; silent by default, never a module-level fallback.
     */
    private readonly log: Log = silentLog,
  ) {
    this.indexStorage = indexStorage ?? new StorageBackedIndexAdapter(storage);
    // Namespacing is applied by the wrapped storage/index adapter (design §9.2),
    // so the index key is a plain logical key here.
    this.indexKey = DEFAULT_INDEX_KEY;

    this.granular =
      this.indexStorage.capabilities.granularEntries === true &&
      typeof this.indexStorage.putEntry === "function" &&
      typeof this.indexStorage.iterate === "function";
    this.chunksGranular =
      this.granular &&
      this.indexStorage.capabilities.granularChunks === true &&
      typeof this.indexStorage.putChunk === "function" &&
      typeof this.indexStorage.deleteChunk === "function" &&
      typeof this.indexStorage.getChunks === "function";

    let mode = persistence?.mode ?? DEFAULT_PERSISTENCE.mode;
    // `through` is only honoured on granular backends - on a blob store it would
    // rewrite (and clobber) the whole blob per mutation (design §9.6). Fall back.
    if (mode === "through" && !this.granular) {
      this.log.warn("config.option_downgraded", {
        field: "indexPersistence.mode",
        reason: "adapter-not-granular",
        message: "'through' requires a granular index adapter; falling back to coalesced.",
      });
      mode = "coalesced";
    }
    this.persistence = {
      mode,
      debounceMs: persistence?.debounceMs ?? DEFAULT_PERSISTENCE.debounceMs,
      maxDelayMs: persistence?.maxDelayMs ?? DEFAULT_PERSISTENCE.maxDelayMs,
      maxBatch: persistence?.maxBatch ?? DEFAULT_PERSISTENCE.maxBatch,
      flushOnHidden: persistence?.flushOnHidden ?? DEFAULT_PERSISTENCE.flushOnHidden,
    };

    // Coherence (design §9.6 / persistence doc §5): `shared` implies
    // read-through unless explicitly disabled. Like `through`, read-through is
    // only honoured on granular backends - a blob store would reparse the
    // whole index per read.
    const shared = coherence?.shared ?? false;
    let readThrough = coherence?.readThrough ?? shared;
    if (readThrough && !this.granular) {
      this.log.warn("config.option_downgraded", {
        field: "indexCoherence.readThrough",
        reason: "adapter-not-granular",
        message:
          "readThrough requires a granular index adapter; disabling (a blob backend would " +
          "reparse the whole index per read).",
      });
      readThrough = false;
    }
    this.coherence = {
      shared,
      readThrough,
      staleMs: Math.max(0, coherence?.staleMs ?? 0),
    };

    // Lifecycle flush (design §9.6 "flushOnHidden"): backgrounding the page is
    // the last reliable moment to make coalesced changes durable.
    if (
      this.persistence.flushOnHidden &&
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function"
    ) {
      this.hiddenFlushHandler = () => {
        if (document.visibilityState === "hidden") {
          void this.persist().catch((err) =>
            this.log.warn("index.flush_failed", { reason: "flush-on-hidden", error: asError(err) }),
          );
        }
      };
      document.addEventListener("visibilitychange", this.hiddenFlushHandler);
      // pagehide fires on bfcache navigation where visibilitychange may not.
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("pagehide", this.hiddenFlushHandler);
      }
    }
  }

  /** True when cross-realm `shared` mode is on (sweeps default off - §5.7). */
  get isShared(): boolean {
    return this.coherence.shared;
  }

  /** True when public reads consult the backing index (cross-realm coherence). */
  get isReadThrough(): boolean {
    return this.coherence.readThrough;
  }

  private markDirty(cacheKey: string): void {
    this.chunkParentsStale = true;
    this.dirtyCacheKeys.add(cacheKey);
    this.removedCacheKeys.delete(cacheKey);
  }

  private markRemoved(cacheKey: string): void {
    this.chunkParentsStale = true;
    this.removedCacheKeys.add(cacheKey);
    this.dirtyCacheKeys.delete(cacheKey);
    // A removed parent's chunk records go with it (adapter deleteEntry does not
    // cascade into the tier-2 chunk store).
    if (this.chunksGranular) {
      this.dirtyChunks.delete(cacheKey);
      const entry = this.cache.get(cacheKey);
      const ids = entry?.chunks ? Object.keys(entry.chunks) : [];
      if (ids.length > 0) {
        const removed = this.removedChunks.get(cacheKey) ?? new Set<string>();
        for (const id of ids) removed.add(id);
        this.removedChunks.set(cacheKey, removed);
      }
    }
  }

  /** Tier-2: mark one packed-table chunk changed (does NOT dirty the parent). */
  private markChunkDirty(parentCacheKey: string, chunkId: string): void {
    const dirty = this.dirtyChunks.get(parentCacheKey) ?? new Set<string>();
    dirty.add(chunkId);
    this.dirtyChunks.set(parentCacheKey, dirty);
    this.removedChunks.get(parentCacheKey)?.delete(chunkId);
  }

  /** Tier-2: mark one packed-table chunk removed (does NOT dirty the parent). */
  private markChunkRemoved(parentCacheKey: string, chunkId: string): void {
    const removed = this.removedChunks.get(parentCacheKey) ?? new Set<string>();
    removed.add(chunkId);
    this.removedChunks.set(parentCacheKey, removed);
    this.dirtyChunks.get(parentCacheKey)?.delete(chunkId);
  }

  private get pendingChunkCount(): number {
    let n = 0;
    for (const s of this.dirtyChunks.values()) n += s.size;
    for (const s of this.removedChunks.values()) n += s.size;
    return n;
  }

  /** Anything pending a write-back. */
  private get hasPending(): boolean {
    return (
      this.dirtyCacheKeys.size > 0 ||
      this.removedCacheKeys.size > 0 ||
      this.dirtyChunks.size > 0 ||
      this.removedChunks.size > 0
    );
  }

  private get pendingCount(): number {
    return this.dirtyCacheKeys.size + this.removedCacheKeys.size + this.pendingChunkCount;
  }

  /**
   * The resolved index-storage adapter (the explicit `indexStorage`, or the
   * main StorageAdapter wrapped). Exposed so sibling metadata (e.g. per-video
   * signed-URL sidecars) persists to the same place as the index.
   */
  get index(): IndexAdapter {
    return this.indexStorage;
  }

  setEvictionPolicy(policy: EvictionPolicy): void {
    this.evictionPolicy = policy;
  }

  /** Normalise an on-disk/over-the-wire entry's optional fields in place. */
  private hydrate(entry: CacheEntry): CacheEntry {
    if (entry.score === undefined) entry.score = 0;
    if (entry.accessCount === undefined) entry.accessCount = 0;
    if (entry.pinned === undefined) entry.pinned = false;
    if (entry.parentCacheKey === undefined) entry.parentCacheKey = undefined;
    if ((entry as any).swrExpiresAt === undefined) entry.swrExpiresAt = null;
    // Persisted request-defaults (added with cross-SDK put). Older on-disk
    // entries lack these fields - leaving them undefined is the correct
    // fallthrough into the cache-config layer of resolveFetchContext.
    return entry;
  }

  async load(): Promise<void> {
    this.chunkParentsStale = true;
    // Granular backend: stream records straight into the Map (no whole-blob
    // read+parse). The blob path remains the LCD for tier-0 adapters.
    if (this.granular && this.indexStorage.iterate) {
      try {
        for await (const entry of this.indexStorage.iterate()) {
          // Pre-§9 indexes persisted per-chunk child rows; the packed table is
          // the single source of truth now - drop them (pre-release clean break).
          if (isPreCacheKeyRecord(entry) || isLegacyChildRow(entry)) continue;
          this.cache.set(entry.cacheKey, this.hydrate(entry));
        }
        // Tier-2: parent records are persisted WITHOUT their packed chunk
        // table (each chunk is its own record); rehydrate per chunk-bearing
        // parent - one indexed query per video.
        if (this.chunksGranular) {
          for (const entry of this.cache.values()) {
            if (!entry.videoEvictionMode && !entry.chunkType) continue;
            const chunks = await this.indexStorage.getChunks!(entry.cacheKey);
            if (Object.keys(chunks).length > 0) entry.chunks = chunks;
          }
        }
      } catch (err) {
        this.log.warn("storage.corrupt", {
          reason: "granular-index-unreadable",
          error: asError(err),
          message: "starting with an empty index",
        });
        this.cache.clear();
      }
      return;
    }

    const json = await this.indexStorage.getBlob(this.indexKey);
    if (!json) return;

    try {
      const entries: CacheEntry[] = JSON.parse(json);
      for (const entry of entries) {
        if (isPreCacheKeyRecord(entry) || isLegacyChildRow(entry)) continue;
        this.cache.set(entry.cacheKey, this.hydrate(entry));
      }
    } catch (err) {
      this.log.warn("storage.corrupt", {
        reason: "index-unparseable",
        error: asError(err),
        message: "starting with an empty index",
      });
      this.cache.clear();
    }
  }

  /**
   * Flush all pending changes **now** (the durability point). Cancels any armed
   * coalesce timer. Blob tier rewrites the whole index; granular tier writes
   * only the changed entries and deletes the removed ones (design §9.6).
   */
  async persist(): Promise<void> {
    // Disarm synchronously, before yielding, so a timer that has not fired yet
    // cannot fire behind this call.
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.firstDirtyAt = 0;

    // Queue behind a flush that is already writing rather than running beside
    // it. Two passes over the same index records interleave, and - the reason
    // this matters for teardown - `dispose()` would otherwise see `hasPending`
    // already cleared by the running flush and return while its writes were
    // still in the air.
    const run = (this.inflight ?? Promise.resolve()).then(() => this.flushPending());
    // A failure must not poison every later flush, so the chain swallows it;
    // the caller still sees it through `run`.
    this.inflight = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async flushPending(): Promise<void> {
    if (!this.hasPending) return;

    if (this.granular) {
      const dirty = [...this.dirtyCacheKeys];
      const removed = [...this.removedCacheKeys];
      this.dirtyCacheKeys.clear();
      this.removedCacheKeys.clear();
      for (const cacheKey of removed) {
        await this.indexStorage.deleteEntry?.(cacheKey);
      }
      for (const cacheKey of dirty) {
        const entry = this.cache.get(cacheKey);
        if (entry) {
          // Tier-2: chunks are their own records - strip the packed table from
          // the parent record or every parent touch would rewrite all of it.
          await this.indexStorage.putEntry?.(
            this.chunksGranular ? stripChunks(entry) : entry,
          );
        } else {
          await this.indexStorage.deleteEntry?.(cacheKey); // upserted then gone
        }
      }
      if (this.chunksGranular) {
        const dirtyChunks = [...this.dirtyChunks];
        const removedChunks = [...this.removedChunks];
        this.dirtyChunks.clear();
        this.removedChunks.clear();
        for (const [parentCacheKey, ids] of removedChunks) {
          for (const id of ids) {
            await this.indexStorage.deleteChunk!(parentCacheKey, id);
          }
        }
        for (const [parentCacheKey, ids] of dirtyChunks) {
          const table = this.cache.get(parentCacheKey)?.chunks;
          for (const id of ids) {
            const meta = table?.[id];
            if (meta) await this.indexStorage.putChunk!(parentCacheKey, id, meta);
            else await this.indexStorage.deleteChunk!(parentCacheKey, id);
          }
        }
      }
      return;
    }

    // Blob tier: the in-memory Map is authoritative; write it whole.
    const entries = Array.from(this.cache.values());
    await this.indexStorage.setBlob(this.indexKey, JSON.stringify(entries));
    this.dirtyCacheKeys.clear();
    this.removedCacheKeys.clear();
  }

  /**
   * Coalesced write-back (design §9.6). Marks intent and arms a debounced flush
   * capped by `maxDelayMs`, flushing early once `maxBatch` changes accumulate.
   * Use this on hot, loss-tolerant paths (recency bumps); use {@link persist}
   * directly for structural changes that must be durable immediately.
   */
  schedulePersist(): void {
    if (this.disposed || !this.hasPending) return;
    // Granular write-through: persist eagerly, each op is O(1) and clobber-free.
    if (this.persistence.mode === "through" && this.granular) {
      void this.persist();
      return;
    }
    if (this.firstDirtyAt === 0) this.firstDirtyAt = Date.now();
    const sinceFirst = Date.now() - this.firstDirtyAt;
    if (this.pendingCount >= this.persistence.maxBatch || sinceFirst >= this.persistence.maxDelayMs) {
      void this.persist();
      return;
    }
    const wait = Math.min(this.persistence.debounceMs, this.persistence.maxDelayMs - sinceFirst);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.persist().catch((err) =>
        this.log.warn("index.flush_failed", { reason: "coalesced", error: asError(err) }),
      );
    }, wait);
    this.flushTimer.unref?.();
  }

  /**
   * Lifecycle flush + teardown: cancel the timer and write any pending changes.
   * Always called on cache destroy (design §9.6 "lifecycle flushes always on").
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.hiddenFlushHandler) {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", this.hiddenFlushHandler);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", this.hiddenFlushHandler);
      }
      this.hiddenFlushHandler = null;
    }
    await this.persist();
  }

  get(cacheKey: string): CacheEntry | null {
    return this.cache.get(cacheKey) ?? null;
  }

  /**
   * Cross-realm read-through (design §9.6 / persistence doc §5): re-read one
   * key from the backing index and reconcile the local copy, so another realm's
   * create / update / delete becomes visible here. No-op unless
   * `indexCoherence.readThrough` is on (granular backends only).
   *
   * Semantics:
   * - `staleMs` gates frequency: skip if this key was consulted more recently.
   * - A locally-dirty key wins (our un-flushed write is newer than the store).
   * - Backend `null` ⇒ cross-realm delete ⇒ drop the local entry.
   * - Backend present ⇒ adopt it, but keep the LOCAL packed chunk table:
   *   per-chunk coherence is deferred (parent-level only, doc §4) and tier-2
   *   parent records are persisted chunks-stripped anyway.
   */
  async refreshFromBackend(cacheKey: string): Promise<void> {
    if (!this.coherence.readThrough) return;
    const now = Date.now();
    if (this.coherence.staleMs > 0) {
      const last = this.lastReadAt.get(cacheKey) ?? 0;
      if (now - last < this.coherence.staleMs) return;
    }
    if (this.dirtyCacheKeys.has(cacheKey) || this.removedCacheKeys.has(cacheKey)) return;

    try {
      const backend = await this.indexStorage.getEntry?.(cacheKey);
      this.lastReadAt.set(cacheKey, now);
      if (!backend) {
        const local = this.cache.get(cacheKey);
        if (local) {
          // Cross-realm delete. Drop local state without re-persisting the
          // removal - the other realm already deleted the record.
          this.cache.delete(cacheKey);
          this.dirtyChunks.delete(cacheKey);
          this.removedChunks.delete(cacheKey);
          this.chunkParentsStale = true;
        }
        return;
      }
      const local = this.cache.get(cacheKey);
      const adopted = this.hydrate(backend);
      if (local?.chunks) adopted.chunks = local.chunks;
      this.cache.set(cacheKey, adopted);
      this.chunkParentsStale = true;
    } catch (err) {
      this.log.warn("index.refresh_failed", { cacheKey: cacheKey, error: asError(err) });
    }
  }

  /** {@link refreshFromBackend} + local lookup, for async read entry points. */
  async getCoherent(cacheKey: string): Promise<CacheEntry | null> {
    await this.refreshFromBackend(cacheKey);
    return this.get(cacheKey);
  }

  set(cacheKey: string, metadata: CacheEntry): void {
    this.cache.set(cacheKey, metadata);
    this.markDirty(cacheKey);
  }

  delete(cacheKey: string): void {
    // Mark first: markRemoved cascades the parent's packed-table chunk ids
    // (tier-2) and needs the entry still present to read them.
    this.markRemoved(cacheKey);
    this.cache.delete(cacheKey);
  }

  has(cacheKey: string): boolean {
    return this.cache.has(cacheKey);
  }

  getAll(): CacheEntry[] {
    return Array.from(this.cache.values());
  }

  upsertStreamingEntry(
    cacheKey: string,
    url: string,
    totalSize: number | null,
    opts?: { videoEvictionMode?: VideoShape; chunkType?: string }
  ): void {
    const existing = this.cache.get(cacheKey);
    if (existing) {
      if (totalSize != null && totalSize > 0) {
        existing.totalBytes = totalSize;
      }
      if (opts?.videoEvictionMode && !existing.videoEvictionMode) {
        existing.videoEvictionMode = opts.videoEvictionMode;
      }
      if (opts?.chunkType && !existing.chunkType) {
        existing.chunkType = opts.chunkType;
      }
      existing.lastAccessedAt = Date.now();
      this.markDirty(cacheKey);
    } else {
      const entry = this.createEntry(cacheKey, url, cacheKey, {
        totalBytes: totalSize,
        size: 0,
      });
      if (opts?.videoEvictionMode) {
        entry.videoEvictionMode = opts.videoEvictionMode;
      }
      if (opts?.chunkType) {
        entry.chunkType = opts.chunkType;
      }
      this.cache.set(cacheKey, entry);
      this.markDirty(cacheKey);
    }
  }

  /**
   * Record a failure against a key, creating a bytes-less row when the asset
   * has never succeeded.
   *
   * The row deliberately carries the `url` - that is what stops it being read
   * as a provisional stub (an interrupted download, which has no URL to refetch
   * from) - and `complete: false`, which is what stops it ever being served.
   * Both are load-bearing, not incidental.
   *
   * `maxEntries` is enforced here rather than by the eviction manager, because
   * these rows free no bytes: they are invisible to a byte budget, so nothing
   * else would ever bound them.
   */
  setFailure(
    cacheKey: string,
    url: string,
    record: FailureRecord,
    opts: NegativeCacheOptions
  ): void {
    const existing = this.cache.get(cacheKey);
    if (existing) {
      existing.failure = record;
      this.markDirty(cacheKey);
    } else {
      const entry = this.createEntry(cacheKey, url, cacheKey, { size: 0 });
      entry.complete = false;
      entry.failure = record;
      this.cache.set(cacheKey, entry);
      this.markDirty(cacheKey);
    }
    this.pruneFailureRows(opts);
  }

  /**
   * Drop a key's failure record. Returns what was dropped, or `null`.
   *
   * A row that held nothing but the failure goes with it - leaving a
   * zero-byte incomplete row behind would be an index that claims an asset it
   * does not have.
   */
  clearFailure(cacheKey: string): FailureRecord | null {
    const entry = this.cache.get(cacheKey);
    const record = entry?.failure;
    if (!entry || !record) return null;
    if (isFailureOnlyEntry(entry)) {
      this.delete(cacheKey);
    } else {
      delete entry.failure;
      this.markDirty(cacheKey);
    }
    return record;
  }

  /** Every row currently holding a failure record. */
  getFailures(): CacheEntry[] {
    const out: CacheEntry[] = [];
    for (const entry of this.cache.values()) {
      if (entry.failure) out.push(entry);
    }
    return out;
  }

  /**
   * Drop failure rows that are past their retention, then the
   * least-recently-failed ones if there are still more than `maxEntries`.
   *
   * Runs on write rather than on a timer - the set only grows when something
   * fails, so that is the only moment it can need pruning, and it saves the
   * feature owning a timer it otherwise has none of.
   *
   * Only failure-*only* rows are candidates. A row with real bytes is a cache
   * entry that happens to have failed a revalidation, and dropping it would
   * throw away the stale copy `staleIfError` exists to serve; its record goes
   * when the entry does.
   */
  private pruneFailureRows(opts: NegativeCacheOptions): void {
    const rows = this.getFailures().filter(
      (entry) => isFailureOnlyEntry(entry) && !entry.pinned
    );

    const survivors: CacheEntry[] = [];
    for (const entry of rows) {
      if (entry.failure && isSweepable(entry.failure, opts)) {
        this.delete(entry.cacheKey);
      } else {
        survivors.push(entry);
      }
    }

    if (opts.maxEntries <= 0) return;
    const excess = survivors.length - opts.maxEntries;
    if (excess <= 0) return;
    survivors
      .sort((a, b) => (a.failure?.lastFailedAt ?? 0) - (b.failure?.lastFailedAt ?? 0))
      .slice(0, excess)
      .forEach((entry) => this.delete(entry.cacheKey));
  }

  updateLastAccess(cacheKey: string): void {
    const entry = this.cache.get(cacheKey);
    if (entry) {
      const now = Date.now();
      if (this.evictionPolicy) {
        this.evictionPolicy.onAccess(entry, now);
      } else {
        entry.lastAccessedAt = now;
        entry.accessCount++;
      }
      this.markDirty(cacheKey);
      // Propagate access to parent
      if (entry.parentCacheKey) {
        const parent = this.cache.get(entry.parentCacheKey);
        if (parent) {
          parent.lastAccessedAt = now;
          this.markDirty(entry.parentCacheKey);
        }
      }
    }
  }

  markStale(cacheKey: string): void {
    const entry = this.cache.get(cacheKey);
    if (entry) {
      entry.stale = true;
      this.markDirty(cacheKey);
    }
  }

  getByTag(tag: string): CacheEntry[] {
    return this.getAll().filter((e) => e.tags.includes(tag));
  }

  /**
   * A parent's cached chunks as ephemeral `CacheEntry`-shaped rows synthesized
   * from the packed table (§9) - the SINGLE source of truth for chunk metadata.
   * Same key shape as the old materialised child rows
   * (`<parent>:range:<fromBytes>-<toBytes>`), so `listChunks()` and the eviction
   * policies see an unchanged surface. Sorted by byte offset. The rows are NOT
   * in the index map - mutate chunks via `upsertChunkMeta`/`removeChunkMeta`.
   */
  getChunks(parentCacheKey: string): CacheEntry[] {
    const parent = this.cache.get(parentCacheKey);
    if (!parent?.chunks) return [];
    const sorted = Object.entries(parent.chunks).sort(
      (a, b) => a[1].offset - b[1].offset,
    );
    return sorted.map(([id, meta], i) =>
      this.synthesizeChunkRow(parent, id, meta, i),
    );
  }

  /**
   * Resolve a synthetic chunk key (`<parent>:range:<fromBytes>-<toBytes>`) back to its
   * packed-table row, for callers that address chunks by key (e.g. a manual
   * `evict()` of one chunk). Returns `null` when the window isn't cached.
   */
  getChunkRow(cacheKey: string): CacheEntry | null {
    const m = /^(.+):range:(\d+)-(\d+)$/.exec(cacheKey);
    if (!m) return null;
    const parent = this.cache.get(m[1]);
    const meta = parent?.chunks?.[`${m[2]}-${m[3]}`];
    if (!parent || !meta) return null;
    return this.synthesizeChunkRow(parent, `${m[2]}-${m[3]}`, meta, 0);
  }

  /** One packed-table chunk as an ephemeral `CacheEntry`-shaped row. */
  private synthesizeChunkRow(
    parent: CacheEntry,
    chunkId: string,
    meta: ChunkMeta,
    index: number,
  ): CacheEntry {
    return {
      cacheKey: `${parent.cacheKey}:range:${chunkId}`,
      url: parent.url,
      filename: `${parent.cacheKey}:range:${chunkId}`,
      size: meta.length,
      contentType: null,
      etag: null,
      lastModified: null,
      createdAt: meta.createdAt,
      lastAccessedAt: meta.lastAccessedAt,
      expiresAt: meta.ttl != null ? meta.createdAt + meta.ttl * 1000 : null,
      ttl: meta.ttl ?? null,
      strategy: parent.strategy,
      tags: [],
      version: null,
      storedHash: null,
      headers: {},
      bytesReceived: meta.length,
      totalBytes: meta.length,
      complete: true,
      stale: false,
      swrExpiresAt: null,
      signedUrlExpiresAt: null,
      score: meta.score ?? 0,
      accessCount: meta.accessCount,
      pinned: parent.pinned,
      parentCacheKey: parent.cacheKey,
      chunkIndex: index,
      chunkStart: meta.offset,
      chunkEnd: meta.offset + meta.length,
    };
  }

  /** Drop a parent's whole packed table (all chunk records with it). */
  removeChunks(parentCacheKey: string): void {
    const parent = this.cache.get(parentCacheKey);
    if (!parent?.chunks) return;
    if (this.chunksGranular) {
      for (const id of Object.keys(parent.chunks)) {
        this.markChunkRemoved(parentCacheKey, id);
      }
    }
    delete parent.chunks;
    if (!this.chunksGranular) this.markDirty(parentCacheKey);
  }

  getAllTopLevel(): CacheEntry[] {
    return this.getAll()
      .filter((e) => !e.parentCacheKey)
      // A streamed parent carries its bytes in the packed chunk table, not on
      // the row - the row's `size` is only ever written by a whole-file store.
      // Reporting it raw made a fully cached video list as 0 B, so anything
      // built on `list()` (a storage UI, a quota estimate) under-reported a
      // cached video by its entire size.
      .map((e) => (e.chunks ? this.aggregateParent(e.cacheKey) ?? e : e));
  }

  getTopLevelCount(): number {
    let count = 0;
    for (const entry of this.cache.values()) {
      if (!entry.parentCacheKey) count++;
    }
    return count;
  }

  /**
   * Upsert a chunk into a composite parent's packed chunk table (design §6).
   * Keyed by byte-window (`"<start>-<end>"`); the native core keys by member id.
   * Preserves the existing access stats on re-write and only refreshes recency.
   * No-op when the parent entry is absent.
   */
  upsertChunkMeta(
    parentCacheKey: string,
    fromBytes: number,
    toBytes: number,
    now: number = Date.now(),
    ttlSec?: number,
  ): void {
    const parent = this.cache.get(parentCacheKey);
    if (!parent) return;
    const table = parent.chunks ?? (parent.chunks = {});
    const id = `${fromBytes}-${toBytes}`;
    const prev = table[id];
    table[id] = {
      offset: fromBytes,
      length: toBytes - fromBytes,
      lastAccessedAt: now,
      accessCount: prev?.accessCount ?? 0,
      ...(prev?.score != null ? { score: prev.score } : {}),
      ...(ttlSec != null ? { ttl: ttlSec } : prev?.ttl != null ? { ttl: prev.ttl } : {}),
      createdAt: prev?.createdAt ?? now,
    };
    // Tier-2: one O(1) chunk record - the parent entry is untouched. Otherwise
    // the table rides the parent record / index blob, so dirty the parent.
    if (this.chunksGranular) this.markChunkDirty(parentCacheKey, id);
    else this.markDirty(parentCacheKey);
  }

  /** Drop a chunk from a composite parent's packed chunk table. */
  removeChunkMeta(parentCacheKey: string, fromBytes: number, toBytes: number): void {
    const parent = this.cache.get(parentCacheKey);
    if (!parent?.chunks) return;
    const id = `${fromBytes}-${toBytes}`;
    if (delete parent.chunks[id]) {
      if (this.chunksGranular) this.markChunkRemoved(parentCacheKey, id);
      else this.markDirty(parentCacheKey);
    }
  }

  aggregateParent(parentCacheKey: string): CacheEntry | null {
    const parent = this.cache.get(parentCacheKey);
    if (!parent) return null;

    // The packed chunk table is the single source of truth (§9) - the native
    // core aggregates the same way.
    let totalCached = 0;
    let maxAccess = parent.lastAccessedAt;
    let totalAccessCount = 0;
    let totalScore = 0;
    for (const c of Object.values(parent.chunks ?? {})) {
      totalCached += c.length;
      if (c.lastAccessedAt > maxAccess) maxAccess = c.lastAccessedAt;
      totalAccessCount += c.accessCount;
      totalScore += c.score ?? 0;
    }
    return {
      ...parent,
      size: totalCached,
      bytesReceived: totalCached,
      lastAccessedAt: maxAccess,
      accessCount: totalAccessCount,
      score: totalScore,
      complete:
        parent.totalBytes != null && parent.totalBytes > 0
          ? totalCached >= parent.totalBytes
          : false,
    };
  }

  getExpired(now: number = Date.now()): CacheEntry[] {
    const expired = this.getAll().filter(
      (e) => e.expiresAt !== null && e.expiresAt <= now
    );
    // Packed-table chunk TTLs (§9): chunk-granularity parents expose their
    // expired chunks as synthesized rows so the TTL sweep reclaims their bytes
    // individually (the job the per-chunk child rows used to do).
    for (const e of this.cache.values()) {
      if (e.videoEvictionMode !== "chunk" || !e.chunks) continue;
      for (const row of this.getChunks(e.cacheKey)) {
        if (row.expiresAt !== null && row.expiresAt <= now) expired.push(row);
      }
    }
    return expired;
  }

  getLruEntries(count: number): CacheEntry[] {
    return this.getEvictionCandidates(count);
  }

  /** True when any top-level entry uses chunk-granularity eviction (cached). */
  private hasChunkGranularityParents(): boolean {
    if (this.chunkParentsStale) {
      this.chunkParentsCached = false;
      for (const e of this.cache.values()) {
        if (!e.parentCacheKey && e.videoEvictionMode === "chunk") {
          this.chunkParentsCached = true;
          break;
        }
      }
      this.chunkParentsStale = false;
    }
    return this.chunkParentsCached;
  }

  /**
   * Tier-3 query pushdown (tier3-query-pushdown-design.md §3): ask the backend
   * to rank eviction candidates with its own query instead of materializing and
   * sorting every entry here. Returns `null` when pushdown is not eligible or
   * yielded nothing usable - callers then take {@link getEvictionCandidates}.
   *
   * Contract highlights:
   * - Freshness: dirty/removed keys are flushed to the backend first, so the
   *   query never ranks on stale rows (free in `through` mode).
   * - The backend returns keys only; each is resolved against the
   *   authoritative in-memory map and re-checked (raced deletes/pins,
   *   `isProtected` in-flight state, which cannot be pushed down).
   * - Chunk-granularity parents force the in-memory path - their candidates
   *   are synthesized from packed chunk tables the backend can't rank.
   * - An adapter throw disables pushdown for this store instance (fail-safe;
   *   the in-memory path is always correct).
   */
  async getEvictionCandidatesViaQuery(
    count: number,
    isProtected?: (cacheKey: string) => boolean,
  ): Promise<CacheEntry[] | null> {
    if (this.queryPushdownDisabled) return null;
    if (!this.granular || this.indexStorage.capabilities.query !== true) return null;
    if (typeof this.indexStorage.evictionCandidates !== "function") return null;
    const descriptor = this.evictionPolicy?.queryDescriptor?.() ?? null;
    if (!descriptor) return null;
    if (this.hasChunkGranularityParents()) return null;

    // Freshness contract (§2.4): the backend must reflect every pending
    // mutation before it ranks. No-op when clean / in through mode.
    await this.persist();

    // Over-fetch to absorb host-side post-filtering (protected / raced keys).
    const fetchCount = Math.min(count * 2 + 8, 256);
    let cacheKeys: string[];
    try {
      cacheKeys = await this.indexStorage.evictionCandidates(
        this.evictionPolicy!,
        descriptor,
        fetchCount,
        { excludePinned: true, notExpired: false },
      );
    } catch (err) {
      this.log.warn("index.pushdown_disabled", {
        reason: "eviction-candidates-threw",
        error: asError(err),
      });
      this.queryPushdownDisabled = true;
      return null;
    }
    if (cacheKeys.length === 0) return null;

    const usable: CacheEntry[] = [];
    for (const cacheKey of cacheKeys) {
      const entry = this.cache.get(cacheKey);
      if (!entry) continue; // raced delete since the flush
      if (entry.parentCacheKey) continue; // backend must only rank top-level rows
      if (entry.pinned) continue; // raced pin
      if (isProtected?.(entry.cacheKey)) continue; // in-flight, not pushable
      if (isFailureOnlyEntry(entry)) continue; // frees nothing - see below
      usable.push(entry);
      if (usable.length >= count) break;
    }
    // A fully-filtered page falls back for this round rather than paginating -
    // correctness never depends on the query (design §2.5).
    return usable.length > 0 ? usable : null;
  }

  /**
   * @param isProtected Optional predicate identifying keys that must not be
   *   evicted right now (e.g. an in-flight download / actively-streamed video).
   *   Checked against the entry key and, for chunks, the parent key - so a
   *   protected parent shields all its chunks.
   */
  getEvictionCandidates(
    count: number,
    isProtected?: (cacheKey: string) => boolean
  ): CacheEntry[] {
    const all: CacheEntry[] = [];
    for (const e of this.cache.values()) {
      // Chunk candidates come ONLY from packed tables (§9) - a stray child row
      // in the map (legacy external set()) must not double-count.
      if (e.parentCacheKey) continue;
      if (e.pinned) continue;
      // In-flight protection: never evict a resource (or a chunk of one)
      // whose bytes are actively being written.
      if (isProtected?.(e.cacheKey)) continue;
      // A failure-only row holds no bytes, so evicting it frees nothing while
      // still costing an eviction event and a `cacheEvicted` log line - and
      // worse, dropping the record hands the dead asset its full request budget
      // back, so a byte-pressure sweep would silently undo the suppression.
      // `NegativeCacheConfig.maxEntries` is what bounds these instead.
      if (isFailureOnlyEntry(e)) continue;

      if (e.videoEvictionMode === "chunk") {
        // Chunk mode: the parent is never a candidate - its cached chunks are,
        // synthesized from the packed table (§9). Pinned/protected parents
        // shield all their chunks (handled by the two guards above).
        all.push(...this.getChunks(e.cacheKey));
      } else {
        all.push(e);
      }
    }

    if (this.evictionPolicy) {
      return this.evictionPolicy.getEvictionCandidates(all).slice(0, count);
    }
    return all
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
      .slice(0, count);
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    // Mark every current key removed first so a granular flush deletes each
    // record; blob tier just rewrites the (now empty) index.
    for (const cacheKey of this.cache.keys()) this.markRemoved(cacheKey);
    this.cache.clear();
  }

  createEntry(
    cacheKey: string,
    url: string,
    filename: string,
    options: {
      strategy?: CacheStrategy;
      ttl?: number | null;
      tags?: string[];
      version?: string | null;
      contentType?: string | null;
      size?: number;
      totalBytes?: number | null;
      headers?: Record<string, string>;
      signedUrlExpiresAt?: number | null;
    } = {}
  ): CacheEntry {
    const now = Date.now();
    return {
      cacheKey,
      url,
      filename,
      size: options.size ?? 0,
      contentType: options.contentType ?? null,
      etag: null,
      lastModified: null,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt: ttlIsSet(options.ttl) ? now + options.ttl * 1000 : null,
      ttl: ttlIsSet(options.ttl) ? options.ttl : null,
      strategy: options.strategy ?? "cache-first",
      tags: options.tags ?? [],
      version: options.version ?? null,
      storedHash: null,
      headers: options.headers ?? {},
      bytesReceived: options.size ?? 0,
      totalBytes: options.totalBytes ?? null,
      complete: true,
      stale: false,
      swrExpiresAt: null,
      signedUrlExpiresAt: options.signedUrlExpiresAt ?? null,
      score: 1.0,
      accessCount: 1,
      pinned: false,
    };
  }
}
