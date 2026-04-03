/**
 * Global (IIFE) entry point — bundles core + web storage + video + state store
 * into a single `MediaCache` namespace for <script> tag usage.
 *
 * Does NOT include framework bindings (React, Vue, etc.) or Node.js adapters.
 */

// Core
export { createMediaCache } from "./media-cache.js";
export {
  MediaCacheError,
  NetworkError,
  HttpError,
  SignedUrlExpiredError,
  ContentLengthMismatchError,
  NetworkTimeoutError,
  OfflineError,
  AbortedError,
  CacheOnlyMissError,
  ConfigError,
  PlatformError,
  StorageError,
} from "./errors.js";
export { MemoryIndexStorage, StorageBackedIndexStorage } from "./index-storage.js";
export { MemoryStorageAdapter } from "./storage/memory-storage.js";
export { CacheEventEmitter } from "./event-emitter.js";
export { resolveCacheKey, normalizeUrl, resolveFilename } from "./cache-key.js";
export { withRetry, computeDelay, resolveRetryOptions } from "./retry.js";
export { createLogger } from "./logger.js";
export {
  createNamespacedLogger,
  setLogger,
  resetLogger,
  getLogger,
  isDebugEnabled,
  setDebugNamespaces,
  resetDebugNamespaces,
  formatBytes,
  shortKey,
} from "./log.js";
export {
  parseSignedUrlExpiry,
  isSignedUrlExpired,
  normalizeResolverResult,
} from "./signed-url.js";
export { RangeMap } from "./range-map.js";
export { RangeStore } from "./range-store.js";
export { fetchRange, fetchRanges, probeRangeSupport } from "./range-fetch.js";

// State
export { createCacheStore } from "./state-store.js";
export {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  REDUX_ACTION_TYPES,
} from "./state-adapters.js";

// Web storage adapters
export { IndexedDBStorageAdapter } from "./web/storage/indexeddb-storage.js";
export { CacheApiStorageAdapter } from "./web/storage/cache-api-storage.js";
export { OPFSStorageAdapter } from "./web/storage/opfs-storage.js";

// Service Worker registration & helpers (main-thread side)
export {
  registerMediaCacheSW,
  isServiceWorkerControlling,
  resolveImageSrc,
  requestPersistentStorage,
  getStorageEstimate,
} from "./sw-register.js";

// Video streaming
export {
  scanTopLevelBoxes,
  detectLayout,
  isFastStart,
  parseMoov,
  findNearestKeyframe,
  computeSeekRange,
} from "./video/mp4-parser.js";
export { createStreamingSession } from "./video/streaming-cache.js";
export { createStreamingAdapter } from "./video/streaming-adapter.js";
export {
  mapBytesToTimeline,
  getTrackDurationMs,
  computeBufferedDurationPercent,
} from "./video/buffer-timeline.js";
export { AdapterEventEmitter } from "./video/adapter-events.js";
export { createVideoSession } from "./video/mse-session.js";
export { createMsePlayer } from "./video/mse-player.js";
