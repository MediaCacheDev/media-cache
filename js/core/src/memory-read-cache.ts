import { silentLog, type Log } from "./logging/index.js";
import type { StorageAdapter, StorageWriteOptions } from "./types.js";

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MB

export interface MemoryReadCacheConfig {
  /** Maximum in-memory bytes for the LRU read cache. Default: 50 MB. */
  maxBytes?: number;
}

/**
 * In-memory LRU read cache for whole-blob entries.
 *
 * Sits in front of the storage adapter so repeat reads of recently
 * written/read assets skip the IndexedDB / OPFS / Cache API round-trip.
 * Distinct from the streaming `TeeBuffer` (a per-key sliding window near
 * the playback position): this caches *whole* blobs across all reads.
 *
 * Uses `Map` insertion order: on read-hit, the key is deleted and
 * re-inserted to move it to the "most recent" end. On write, if over
 * budget, the oldest entries are evicted from the front of the map.
 */
export class MemoryReadCache {
  private cache = new Map<string, ArrayBuffer>();
  private currentSize = 0;
  private maxSize: number;

  constructor(
    config: MemoryReadCacheConfig = {},
    private readonly log: Log = silentLog,
  ) {
    this.maxSize = config.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  read(cacheKey: string): ArrayBuffer | null {
    const data = this.cache.get(cacheKey);
    if (!data) return null;

    // LRU touch: delete + re-insert to move to end
    this.cache.delete(cacheKey);
    this.cache.set(cacheKey, data);
    return data;
  }

  write(cacheKey: string, data: ArrayBuffer): void {
    const existing = this.cache.get(cacheKey);
    if (existing) {
      this.currentSize -= existing.byteLength;
      this.cache.delete(cacheKey);
    }

    this.evictUntilFits(data.byteLength);

    this.cache.set(cacheKey, data);
    this.currentSize += data.byteLength;
  }

  delete(cacheKey: string): void {
    const data = this.cache.get(cacheKey);
    if (data) {
      this.currentSize -= data.byteLength;
      this.cache.delete(cacheKey);
    }
  }

  clear(): void {
    this.cache.clear();
    this.currentSize = 0;
  }

  get size(): number {
    return this.currentSize;
  }

  get entryCount(): number {
    return this.cache.size;
  }

  private evictUntilFits(incoming: number): void {
    while (this.currentSize + incoming > this.maxSize && this.cache.size > 0) {
      const oldest = this.cache.keys().next().value as string;
      const data = this.cache.get(oldest)!;
      this.cache.delete(oldest);
      this.currentSize -= data.byteLength;
      // `trace`, not `debug`: this happens routinely on a warm cache and the
      // bytes are still on disk, so it is only of interest when working out why
      // reads are reaching storage.
      this.log.trace("cache.memory_evicted", { cacheKey: oldest, bytes: data.byteLength });
    }
  }
}

const RANGE_KEY_PATTERN = /:range:|:rangemap$/;

/**
 * StorageAdapter decorator that wraps any inner adapter with a
 * {@link MemoryReadCache}.
 *
 * Whole-blob keys (those NOT containing `:range:` or ending in `:rangemap`)
 * are cached in-memory for fast re-reads. Range keys pass through to the
 * inner adapter only, since byte-range streaming data is handled by the
 * `TeeBuffer`.
 */
export function createMemoryReadCacheAdapter(
  inner: StorageAdapter,
  memCache: MemoryReadCache,
): StorageAdapter {
  function isRangeKey(cacheKey: string): boolean {
    return RANGE_KEY_PATTERN.test(cacheKey);
  }

  const adapter: StorageAdapter = {
    async read(cacheKey: string): Promise<ArrayBuffer | null> {
      if (!isRangeKey(cacheKey)) {
        const cached = memCache.read(cacheKey);
        if (cached) return cached;
      }
      return inner.read(cacheKey);
    },

    async write(cacheKey: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
      await inner.write(cacheKey, data, options);
      if (!isRangeKey(cacheKey)) {
        memCache.write(cacheKey, data);
      }
    },

    async delete(cacheKey: string): Promise<void> {
      await inner.delete(cacheKey);
      memCache.delete(cacheKey);
    },

    exists(cacheKey: string): Promise<boolean> {
      return inner.exists(cacheKey);
    },

    getSize(cacheKey: string): Promise<number | null> {
      return inner.getSize(cacheKey);
    },

    listCacheKeys(prefix?: string): Promise<string[]> {
      return inner.listCacheKeys(prefix);
    },

    getTotalSize(): Promise<number> {
      return inner.getTotalSize();
    },
  };

  // Forward every optional capability the inner adapter has. Omitting these
  // does not merely lose a fast path - capability detection is how the core
  // decides what a backend can do, so a dropped `writeAt` silently downgrades
  // sparse video storage and a dropped `createIndexAdapter` silently returns
  // the index to the blob tier, rewriting the whole thing on every flush.
  // Turning on a read cache must not change what the storage is capable of.
  if (inner.writeAt) adapter.writeAt = (k, offset, data) => inner.writeAt!(k, offset, data);
  if (inner.readAt) adapter.readAt = (k, offset, length) => inner.readAt!(k, offset, length);
  if (inner.writeFromPath) {
    adapter.writeFromPath = (k, srcPath, options) => inner.writeFromPath!(k, srcPath, options);
  }
  if (inner.downloadToStorage) {
    adapter.downloadToStorage = (k, url, init) => inner.downloadToStorage!(k, url, init);
  }
  if (inner.move) {
    adapter.move = async (srcKey, destKey) => {
      await inner.move!(srcKey, destKey);
      // The bytes now answer to a different key; a stale hit under the old one
      // would outlive the file.
      memCache.delete(srcKey);
      memCache.delete(destKey);
    };
  }
  if (inner.getFilePath) adapter.getFilePath = (k) => inner.getFilePath!(k);
  if (inner.createIndexAdapter) adapter.createIndexAdapter = () => inner.createIndexAdapter!();
  if (inner.readContentType) adapter.readContentType = (k) => inner.readContentType!(k);

  return adapter;
}
