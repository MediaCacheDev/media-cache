import { createMediaCache, createCacheStore, MemoryStorageAdapter } from "media-cache";

export const storage = new MemoryStorageAdapter();

export const cache = createMediaCache({
  storage,
  maxCacheSize: 10 * 1024 * 1024,
  defaultStrategy: "cache-first",
  debug: true,
});

export const cacheStore = createCacheStore(cache);
