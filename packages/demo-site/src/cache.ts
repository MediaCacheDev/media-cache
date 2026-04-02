import { createMediaCache, createCacheStore } from "media-cache";
import { OPFSStorageAdapter, IndexedDBStorageAdapter } from "media-cache/web";

const supportsOPFS = typeof navigator?.storage?.getDirectory === "function";

export const storage = supportsOPFS
  ? new OPFSStorageAdapter({ directoryName: "demo-site-cache" })
  : new IndexedDBStorageAdapter({ dbName: "demo-site-cache" });

export const storageBackend = supportsOPFS ? "OPFS" : "IndexedDB";

export const cache = createMediaCache({
  storage,
  maxCacheSize: 10 * 1024 * 1024,
  defaultStrategy: "cache-first",
  debug: true,
});

export const cacheStore = createCacheStore(cache);
