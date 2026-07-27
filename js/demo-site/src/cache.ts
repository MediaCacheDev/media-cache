import { createMediaCache, createCacheStore } from "media-cache";
import { CacheApiStorageAdapter } from "media-cache/web";

export const CACHE_NAME = "demo-site-cache";

export const storage = new CacheApiStorageAdapter({
  cacheName: CACHE_NAME,
  onQuotaExceeded: async () => {
    console.warn("[MediaCache] Quota exceeded — triggering eviction");
    await cache.sync();
  },
});

export const storageBackend = "Cache API";

export const cache = createMediaCache({
  storage,
  maxSizeBytes: 10 * 1024 * 1024,
  defaultStrategy: "cache-first",
  logLevel: "debug",
});

export const cacheStore = createCacheStore(cache);
