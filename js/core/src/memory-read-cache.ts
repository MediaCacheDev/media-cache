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

  read(key: string): ArrayBuffer | null {
    const data = this.cache.get(key);
    if (!data) return null;

    // LRU touch: delete + re-insert to move to end
    this.cache.delete(key);
    this.cache.set(key, data);
    return data;
  }

  write(key: string, data: ArrayBuffer): void {
    const existing = this.cache.get(key);
    if (existing) {
      this.currentSize -= existing.byteLength;
      this.cache.delete(key);
    }

    this.evictUntilFits(data.byteLength);

    this.cache.set(key, data);
    this.currentSize += data.byteLength;
  }

  delete(key: string): void {
    const data = this.cache.get(key);
    if (data) {
      this.currentSize -= data.byteLength;
      this.cache.delete(key);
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
  function isRangeKey(key: string): boolean {
    return RANGE_KEY_PATTERN.test(key);
  }

  return {
    async read(key: string): Promise<ArrayBuffer | null> {
      if (!isRangeKey(key)) {
        const cached = memCache.read(key);
        if (cached) return cached;
      }
      return inner.read(key);
    },

    async write(key: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
      await inner.write(key, data, options);
      if (!isRangeKey(key)) {
        memCache.write(key, data);
      }
    },

    async delete(key: string): Promise<void> {
      await inner.delete(key);
      memCache.delete(key);
    },

    exists(key: string): Promise<boolean> {
      return inner.exists(key);
    },

    getSize(key: string): Promise<number | null> {
      return inner.getSize(key);
    },

    listKeys(prefix?: string): Promise<string[]> {
      return inner.listKeys(prefix);
    },

    getTotalSize(): Promise<number> {
      return inner.getTotalSize();
    },
  };
}
