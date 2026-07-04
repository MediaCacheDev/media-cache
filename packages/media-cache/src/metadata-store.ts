import type {
  CacheEntry,
  CacheStrategy,
  StorageAdapter,
  IndexPersistenceConfig,
} from "./types.js";
import type { IndexAdapter } from "./index-storage.js";
import type { EvictionPolicy } from "./eviction-policy.js";
import { StorageBackedIndexAdapter } from "./index-storage.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("metadata");

const METADATA_PREFIX = "__meta__:";
const DEFAULT_INDEX_KEY = "__meta_index__";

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
  private dirtyKeys = new Set<string>();
  /** Keys removed since the last flush (delete/clear/chunk removal). */
  private removedKeys = new Set<string>();
  private indexStorage: IndexAdapter;
  private evictionPolicy: EvictionPolicy | null = null;
  readonly indexKey: string;

  /** Whether the index adapter supports per-record writes (tier 1). */
  private readonly granular: boolean;
  private readonly persistence: ResolvedPersistence;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private firstDirtyAt = 0;
  private disposed = false;

  constructor(
    storage: StorageAdapter,
    indexStorage?: IndexAdapter,
    persistence?: IndexPersistenceConfig,
  ) {
    this.indexStorage = indexStorage ?? new StorageBackedIndexAdapter(storage);
    // Namespacing is applied by the wrapped storage/index adapter (design §9.2),
    // so the index key is a plain logical key here.
    this.indexKey = DEFAULT_INDEX_KEY;

    this.granular =
      this.indexStorage.capabilities.granularEntries === true &&
      typeof this.indexStorage.putEntry === "function" &&
      typeof this.indexStorage.iterate === "function";

    let mode = persistence?.mode ?? DEFAULT_PERSISTENCE.mode;
    // `through` is only honoured on granular backends — on a blob store it would
    // rewrite (and clobber) the whole blob per mutation (design §9.6). Fall back.
    if (mode === "through" && !this.granular) {
      log.warn(
        "indexPersistence.mode='through' requires a granular index adapter; falling back to coalesced.",
      );
      mode = "coalesced";
    }
    this.persistence = {
      mode,
      debounceMs: persistence?.debounceMs ?? DEFAULT_PERSISTENCE.debounceMs,
      maxDelayMs: persistence?.maxDelayMs ?? DEFAULT_PERSISTENCE.maxDelayMs,
      maxBatch: persistence?.maxBatch ?? DEFAULT_PERSISTENCE.maxBatch,
      flushOnHidden: persistence?.flushOnHidden ?? DEFAULT_PERSISTENCE.flushOnHidden,
    };
  }

  private markDirty(key: string): void {
    this.dirtyKeys.add(key);
    this.removedKeys.delete(key);
  }

  private markRemoved(key: string): void {
    this.removedKeys.add(key);
    this.dirtyKeys.delete(key);
  }

  /** Anything pending a write-back. */
  private get hasPending(): boolean {
    return this.dirtyKeys.size > 0 || this.removedKeys.size > 0;
  }

  private get pendingCount(): number {
    return this.dirtyKeys.size + this.removedKeys.size;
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
    if (entry.parentKey === undefined) entry.parentKey = undefined;
    if ((entry as any).swrExpiresAt === undefined) entry.swrExpiresAt = null;
    // Persisted request-defaults (added with cross-SDK put). Older on-disk
    // entries lack these fields — leaving them undefined is the correct
    // fallthrough into the cache-config layer of resolveFetchContext.
    return entry;
  }

  async load(): Promise<void> {
    // Granular backend: stream records straight into the Map (no whole-blob
    // read+parse). The blob path remains the LCD for tier-0 adapters.
    if (this.granular && this.indexStorage.iterate) {
      try {
        for await (const entry of this.indexStorage.iterate()) {
          this.cache.set(entry.key, this.hydrate(entry));
        }
      } catch (err) {
        log.warn("Failed to load granular index — starting fresh:", String(err));
        this.cache.clear();
      }
      return;
    }

    const json = await this.indexStorage.getBlob(this.indexKey);
    if (!json) return;

    try {
      const entries: CacheEntry[] = JSON.parse(json);
      for (const entry of entries) {
        this.cache.set(entry.key, this.hydrate(entry));
      }
    } catch (err) {
      log.warn("Corrupt metadata index — starting fresh:", String(err));
      this.cache.clear();
    }
  }

  /**
   * Flush all pending changes **now** (the durability point). Cancels any armed
   * coalesce timer. Blob tier rewrites the whole index; granular tier writes
   * only the changed entries and deletes the removed ones (design §9.6).
   */
  async persist(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.firstDirtyAt = 0;
    if (!this.hasPending) return;

    if (this.granular) {
      const dirty = [...this.dirtyKeys];
      const removed = [...this.removedKeys];
      this.dirtyKeys.clear();
      this.removedKeys.clear();
      for (const key of removed) {
        await this.indexStorage.deleteEntry?.(key);
      }
      for (const key of dirty) {
        const entry = this.cache.get(key);
        if (entry) await this.indexStorage.putEntry?.(entry);
        else await this.indexStorage.deleteEntry?.(key); // upserted then gone
      }
      return;
    }

    // Blob tier: the in-memory Map is authoritative; write it whole.
    const entries = Array.from(this.cache.values());
    await this.indexStorage.setBlob(this.indexKey, JSON.stringify(entries));
    this.dirtyKeys.clear();
    this.removedKeys.clear();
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
        log.warn("Coalesced index flush failed:", String(err)),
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
    await this.persist();
  }

  get(key: string): CacheEntry | null {
    return this.cache.get(key) ?? null;
  }

  set(key: string, metadata: CacheEntry): void {
    this.cache.set(key, metadata);
    this.markDirty(key);
  }

  delete(key: string): void {
    this.cache.delete(key);
    this.markRemoved(key);
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  getAll(): CacheEntry[] {
    return Array.from(this.cache.values());
  }

  upsertStreamingEntry(
    key: string,
    url: string,
    totalSize: number | null,
    opts?: { evictionGranularity?: string; chunkType?: string }
  ): void {
    const existing = this.cache.get(key);
    if (existing) {
      if (totalSize != null && totalSize > 0) {
        existing.totalBytes = totalSize;
      }
      if (opts?.evictionGranularity && !existing.evictionGranularity) {
        existing.evictionGranularity = opts.evictionGranularity;
      }
      if (opts?.chunkType && !existing.chunkType) {
        existing.chunkType = opts.chunkType;
      }
      existing.lastAccessedAt = Date.now();
      this.markDirty(key);
    } else {
      const entry = this.createEntry(key, url, key, {
        totalBytes: totalSize,
        size: 0,
      });
      if (opts?.evictionGranularity) {
        entry.evictionGranularity = opts.evictionGranularity;
      }
      if (opts?.chunkType) {
        entry.chunkType = opts.chunkType;
      }
      this.cache.set(key, entry);
      this.markDirty(key);
    }
  }

  updateLastAccess(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      const now = Date.now();
      if (this.evictionPolicy) {
        this.evictionPolicy.onAccess(entry, now);
      } else {
        entry.lastAccessedAt = now;
        entry.accessCount++;
      }
      this.markDirty(key);
      // Propagate access to parent
      if (entry.parentKey) {
        const parent = this.cache.get(entry.parentKey);
        if (parent) {
          parent.lastAccessedAt = now;
          this.markDirty(entry.parentKey);
        }
      }
    }
  }

  markStale(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      entry.stale = true;
      this.markDirty(key);
    }
  }

  getByTag(tag: string): CacheEntry[] {
    return this.getAll().filter((e) => e.tags.includes(tag));
  }

  getByPattern(pattern: string | RegExp): CacheEntry[] {
    const regex =
      pattern instanceof RegExp
        ? pattern
        : new RegExp("^" + pattern.replace(/\*/g, ".*") + "$");
    return this.getAll().filter((e) => regex.test(e.key) || regex.test(e.url));
  }

  getChunks(parentKey: string): CacheEntry[] {
    return this.getAll()
      .filter((e) => e.parentKey === parentKey)
      .sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
  }

  removeChunks(parentKey: string): void {
    for (const [key, entry] of this.cache) {
      if (entry.parentKey === parentKey) {
        this.cache.delete(key);
        this.markRemoved(key);
      }
    }
  }

  getAllTopLevel(): CacheEntry[] {
    return this.getAll().filter((e) => !e.parentKey);
  }

  getTopLevelCount(): number {
    let count = 0;
    for (const entry of this.cache.values()) {
      if (!entry.parentKey) count++;
    }
    return count;
  }

  isChunkEntry(key: string): boolean {
    const entry = this.cache.get(key);
    return !!entry?.parentKey;
  }

  /**
   * Upsert a chunk into a composite parent's packed chunk table (design §6).
   * Keyed by byte-window (`"<start>-<end>"`); the native core keys by member id.
   * Preserves the existing access stats on re-write and only refreshes recency.
   * No-op when the parent entry is absent.
   */
  upsertChunkMeta(
    parentKey: string,
    start: number,
    end: number,
    now: number = Date.now(),
    ttlSec?: number,
  ): void {
    const parent = this.cache.get(parentKey);
    if (!parent) return;
    const table = parent.chunks ?? (parent.chunks = {});
    const id = `${start}-${end}`;
    const prev = table[id];
    table[id] = {
      offset: start,
      length: end - start,
      lastAccessedAt: now,
      accessCount: prev?.accessCount ?? 0,
      ...(prev?.score != null ? { score: prev.score } : {}),
      ...(ttlSec != null ? { ttl: ttlSec } : prev?.ttl != null ? { ttl: prev.ttl } : {}),
      createdAt: prev?.createdAt ?? now,
    };
    this.markDirty(parentKey);
  }

  /** Drop a chunk from a composite parent's packed chunk table. */
  removeChunkMeta(parentKey: string, start: number, end: number): void {
    const parent = this.cache.get(parentKey);
    if (!parent?.chunks) return;
    if (delete parent.chunks[`${start}-${end}`]) this.markDirty(parentKey);
  }

  aggregateParent(parentKey: string): CacheEntry | null {
    const parent = this.cache.get(parentKey);
    if (!parent) return null;

    // Prefer the packed chunk table when present (design §6) — the native core
    // does the same. Falls through to the legacy child-row scan for entries that
    // predate the packed table or that still materialise child rows.
    const packed = parent.chunks;
    if (packed && Object.keys(packed).length > 0) {
      let totalCached = 0;
      let maxAccess = parent.lastAccessedAt;
      let totalAccessCount = 0;
      let totalScore = 0;
      for (const c of Object.values(packed)) {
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

    const chunks = this.getChunks(parentKey);
    let totalCached = 0;
    let maxAccess = parent.lastAccessedAt;
    let totalAccessCount = 0;
    let totalScore = 0;

    for (const chunk of chunks) {
      totalCached += chunk.size;
      if (chunk.lastAccessedAt > maxAccess) maxAccess = chunk.lastAccessedAt;
      totalAccessCount += chunk.accessCount;
      totalScore += chunk.score;
    }

    return {
      ...parent,
      size: totalCached,
      bytesReceived: totalCached,
      lastAccessedAt: maxAccess,
      accessCount: totalAccessCount,
      score: totalScore,
      complete: parent.totalBytes != null && parent.totalBytes > 0
        ? totalCached >= parent.totalBytes
        : false,
    };
  }

  getExpired(now: number = Date.now()): CacheEntry[] {
    return this.getAll().filter(
      (e) => e.expiresAt !== null && e.expiresAt <= now
    );
  }

  getLruEntries(count: number): CacheEntry[] {
    return this.getEvictionCandidates(count);
  }

  /**
   * @param isProtected Optional predicate identifying keys that must not be
   *   evicted right now (e.g. an in-flight download / actively-streamed video).
   *   Checked against the entry key and, for chunks, the parent key — so a
   *   protected parent shields all its chunks.
   */
  getEvictionCandidates(
    count: number,
    isProtected?: (key: string) => boolean
  ): CacheEntry[] {
    const all = this.getAll().filter((e) => {
      if (e.pinned) return false;
      // Check if parent is pinned (chunk inherits parent pinned status)
      if (e.parentKey) {
        const parent = this.cache.get(e.parentKey);
        if (parent?.pinned) return false;
      }

      // In-flight protection: never evict a resource (or a chunk of one)
      // whose bytes are actively being written.
      if (isProtected) {
        if (isProtected(e.key)) return false;
        if (e.parentKey && isProtected(e.parentKey)) return false;
      }

      if (!e.parentKey) {
        // Top-level entry
        if (e.evictionGranularity === "chunk") {
          // In chunk mode, skip the parent; chunks are eviction candidates
          return false;
        }
        return true;
      } else {
        // Chunk entry — only include if parent uses chunk-level eviction
        const parent = this.cache.get(e.parentKey);
        return parent?.evictionGranularity === "chunk";
      }
    });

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
    for (const key of this.cache.keys()) this.markRemoved(key);
    this.cache.clear();
  }

  createEntry(
    key: string,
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
      key,
      url,
      filename,
      size: options.size ?? 0,
      contentType: options.contentType ?? null,
      etag: null,
      lastModified: null,
      createdAt: now,
      lastAccessedAt: now,
      expiresAt:
        options.ttl !== undefined && options.ttl !== null
          ? now + options.ttl * 1000
          : null,
      ttl: options.ttl ?? null,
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
