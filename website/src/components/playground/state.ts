/**
 * Playground state that is ours to own.
 *
 * Deliberately small: everything about what the *cache* is doing comes from
 * `useCacheState()` in media-cache/react, and everything the *origin* did comes
 * from the origin's own log. What is left is the two kinds of configuration,
 * and the split between them is the point of §5 of the design:
 *
 *   - `RequestConfig` has a per-request equivalent, so it applies to the next
 *     click with no rebuild.
 *   - `BuildConfig` is construction-time. Changing it needs a new cache, which
 *     is why the UI makes you press Apply — and why Apply keeps your data,
 *     since the storage adapter underneath is untouched.
 */

import type { CacheStrategy } from "media-cache";

export type StageId = "video" | "images" | "data";

export type StorageId = "cacheapi" | "idb" | "opfs" | "memory";

export interface BuildConfig {
  storage: StorageId;
  maxSizeMB: number;
  evictionPolicy: "decay" | "lru" | "lfu";
  maxConcurrentDownloads: number;
}

export interface RequestConfig {
  strategy: CacheStrategy;
  /** Seconds; null means "whatever Cache-Control says". */
  ttlSeconds: number | null;
}

export const DEFAULT_BUILD: BuildConfig = {
  storage: "cacheapi",
  maxSizeMB: 64,
  evictionPolicy: "decay",
  maxConcurrentDownloads: 4,
};

export const DEFAULT_REQUEST: RequestConfig = {
  strategy: "cache-first",
  ttlSeconds: null,
};

export const STORAGE_LABELS: Record<StorageId, string> = {
  cacheapi: "Cache API",
  idb: "IndexedDB",
  opfs: "OPFS",
  memory: "Memory",
};

export const STRATEGIES: CacheStrategy[] = [
  "cache-first",
  "network-first",
  "stale-while-revalidate",
  "cache-only",
  "network-only",
];

/** Every event the cache can emit, in the order the docs list them. */
export const EVENT_TYPES = [
  "mediaRequested",
  "downloadStarted",
  "downloadProgress",
  "downloadCompleted",
  "downloadFailed",
  "downloadCancelled",
  "cacheHit",
  "cacheMiss",
  "cacheStored",
  "cacheEvicted",
  "cacheExpired",
  "cacheInvalidated",
  "cacheCleared",
  "cacheSyncOrphaned",
  "cacheSyncCompleted",
  "entryRevalidated",
  "error",
] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${Math.round(value * 100)}%`;
}
