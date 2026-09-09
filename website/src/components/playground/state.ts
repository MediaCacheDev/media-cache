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
 *   - `VideoConfig` is session-time: `cache.stream()` reads these once when it
 *     opens a session and the feed loop closes over them, so changing one
 *     restarts the stream rather than steering one in flight. The cached bytes
 *     survive that, which is why it is cheap enough to do on a click.
 */

import type { CacheStrategy } from "media-cache";

export type StageId = "video" | "images" | "data";

export type StorageId = "cacheapi" | "idb" | "opfs" | "memory";

export interface BuildConfig {
  storage: StorageId;
  maxSizeMB: number;
  evictionPolicy: "decay" | "lru" | "lfu";
  maxConcurrentDownloads: number;
  /** `negativeCache.enabled` — off, exactly as the library ships it. */
  negativeCache: boolean;
  /**
   * `negativeCache.consult`. Off is the rollout mode: every failure is still
   * recorded and counted, nothing is suppressed. Worth its own switch here
   * because the difference between the two is invisible in the stage and
   * obvious in the instruments — `suppressedRequests` climbs either way, the
   * request log only goes quiet in one of them.
   */
  negativeCacheConsult: boolean;
}

export interface RequestConfig {
  strategy: CacheStrategy;
  /** Seconds; null means "whatever Cache-Control says". */
  ttlSeconds: number | null;
}

/**
 * The three streaming knobs, straight off `StreamOptions` — same names, same
 * units, so what the reader changes here is what they would write.
 */
export interface VideoConfig {
  /** Head warmed before playback starts. 0 means "just probe and go". */
  prefetchSeconds: number;
  /** Sliding window kept ahead of the playhead. The library default is 10. */
  fetchAheadSeconds: number;
  /** Fetch to the window (`progressive`) or straight to the end (`full`). */
  downloadMode: "progressive" | "full";
}

export const DEFAULT_BUILD: BuildConfig = {
  storage: "cacheapi",
  maxSizeMB: 64,
  evictionPolicy: "decay",
  maxConcurrentDownloads: 4,
  negativeCache: false,
  negativeCacheConsult: true,
};

export const DEFAULT_REQUEST: RequestConfig = {
  strategy: "cache-first",
  ttlSeconds: null,
};

/**
 * The library's own defaults, spelled out rather than left blank: the reader
 * is here to see what the knobs do, and a control that starts at "unset" can
 * only be moved away from a number it never showed.
 */
export const DEFAULT_VIDEO: VideoConfig = {
  prefetchSeconds: 0,
  fetchAheadSeconds: 10,
  downloadMode: "progressive",
};

/**
 * Offered values rather than a slider. Each change reopens the session, so a
 * dragged range input would open and cancel one per pixel.
 */
export const PREFETCH_CHOICES = [0, 1, 3, 5, 10];

/**
 * What the breakable asset can answer. Chosen to span the three shapes of the
 * recommended policy: 404 is deterministic and remembered on the first
 * failure, 503 is transient and takes three, 200 is the recovery that clears
 * the record.
 */
export const BROKEN_STATUS_CHOICES = [404, 503, 200];
export const FETCH_AHEAD_CHOICES = [2, 5, 10, 20, 30];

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
  "fetchSuppressed",
  "failureRemembered",
  "failureCleared",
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
