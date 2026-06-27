import type { CacheEntry, CacheStrategy, StorageAdapter } from "./types.js";
import type { IndexStorageAdapter } from "./index-storage.js";
import type { EvictionPolicy } from "./eviction-policy.js";
import { StorageBackedIndexStorage } from "./index-storage.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("metadata");

const METADATA_PREFIX = "__meta__:";
const DEFAULT_INDEX_KEY = "__meta_index__";

/**
 * Manages cache entry metadata, persisted via an IndexStorageAdapter.
 * By default falls back to the main StorageAdapter (wrapped).
 */
export class MetadataStore {
  private cache = new Map<string, CacheEntry>();
  private dirty = false;
  private indexStorage: IndexStorageAdapter;
  private evictionPolicy: EvictionPolicy | null = null;
  readonly indexKey: string;

  constructor(storage: StorageAdapter, indexStorage?: IndexStorageAdapter) {
    this.indexStorage = indexStorage ?? new StorageBackedIndexStorage(storage);
    // Namespacing is applied by the wrapped storage/index adapter (design §9.2),
    // so the index key is a plain logical key here.
    this.indexKey = DEFAULT_INDEX_KEY;
  }

  /**
   * The resolved index-storage adapter (the explicit `indexStorage`, or the
   * main StorageAdapter wrapped). Exposed so sibling metadata (e.g. per-video
   * signed-URL sidecars) persists to the same place as the index.
   */
  get index(): IndexStorageAdapter {
    return this.indexStorage;
  }

  setEvictionPolicy(policy: EvictionPolicy): void {
    this.evictionPolicy = policy;
  }

  async load(): Promise<void> {
    const json = await this.indexStorage.get(this.indexKey);
    if (!json) return;

    try {
      const entries: CacheEntry[] = JSON.parse(json);
      for (const entry of entries) {
        if (entry.score === undefined) entry.score = 0;
        if (entry.accessCount === undefined) entry.accessCount = 0;
        if (entry.pinned === undefined) entry.pinned = false;
        if (entry.parentKey === undefined) entry.parentKey = undefined;
        if ((entry as any).swrExpiresAt === undefined) entry.swrExpiresAt = null;
        // Persisted request-defaults (added with cross-SDK put). Older
        // on-disk entries lack these fields — leaving them undefined is the
        // correct fallthrough into the cache-config layer of resolveFetchContext.
        // No defaulting needed; these are intentionally nullable.
        this.cache.set(entry.key, entry);
      }
    } catch (err) {
      log.warn("Corrupt metadata index — starting fresh:", String(err));
      this.cache.clear();
    }
  }

  async persist(): Promise<void> {
    if (!this.dirty) return;
    const entries = Array.from(this.cache.values());
    const json = JSON.stringify(entries);
    await this.indexStorage.set(this.indexKey, json);
    this.dirty = false;
  }

  get(key: string): CacheEntry | null {
    return this.cache.get(key) ?? null;
  }

  set(key: string, metadata: CacheEntry): void {
    this.cache.set(key, metadata);
    this.dirty = true;
  }

  delete(key: string): void {
    this.cache.delete(key);
    this.dirty = true;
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
      this.dirty = true;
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
      this.dirty = true;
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
      // Propagate access to parent
      if (entry.parentKey) {
        const parent = this.cache.get(entry.parentKey);
        if (parent) {
          parent.lastAccessedAt = now;
        }
      }
      this.dirty = true;
    }
  }

  markStale(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      entry.stale = true;
      this.dirty = true;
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
      }
    }
    this.dirty = true;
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
    this.dirty = true;
  }

  /** Drop a chunk from a composite parent's packed chunk table. */
  removeChunkMeta(parentKey: string, start: number, end: number): void {
    const parent = this.cache.get(parentKey);
    if (!parent?.chunks) return;
    if (delete parent.chunks[`${start}-${end}`]) this.dirty = true;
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

  getEvictionCandidates(count: number): CacheEntry[] {
    const all = this.getAll().filter((e) => {
      if (e.pinned) return false;
      // Check if parent is pinned (chunk inherits parent pinned status)
      if (e.parentKey) {
        const parent = this.cache.get(e.parentKey);
        if (parent?.pinned) return false;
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
    this.cache.clear();
    this.dirty = true;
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
