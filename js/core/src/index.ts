export { createMediaCache } from "./media-cache.js";
export {
  createEvictionPolicy,
  LRUEvictionPolicy,
  LFUEvictionPolicy,
  DecayEvictionPolicy,
} from "./eviction-policy.js";
export type { EvictionPolicy } from "./eviction-policy.js";
export {
  MediaCacheError,
  NetworkError,
  HttpError,
  SignedUrlExpiredError,
  ContentLengthMismatchError,
  NetworkTimeoutError,
  OfflineError,
  AbortedError,
  ConfigError,
  PlatformError,
  StorageError,
} from "./errors.js";
export type { IndexAdapter, IndexCapabilities, IndexQueryDescriptor, IndexEvictionFilters } from "./index-storage.js";
export { MemoryIndexAdapter, StorageBackedIndexAdapter, BLOB_ONLY_CAPABILITIES } from "./index-storage.js";
export { MemoryStorageAdapter } from "./storage/memory-storage.js";
export { CacheEventEmitter } from "./event-emitter.js";
export { resolveCacheKey, normalizeUrl, resolveFilename } from "./cache-key.js";
// Key→physical-path helpers for authoring custom file-backed storage/index
// adapters (the built-in OPFS adapters use these). `StorageLayout` is exported
// alongside so custom adapters can accept the same mirror/flat/hashed option.
export {
  resolvePhysicalPath,
  mirrorPath,
  flatPath,
  flatPathSafe,
  hashedPath,
  sanitizeKeySegment,
  fnv1a64Hex,
} from "./cache-key.js";
export { withRetry, computeDelay, resolveRetryOptions } from "./retry.js";
export type {
  RetryOptions,
  HttpRetryOptions,
  TransportRetryOptions,
  BackoffParams,
  RetryEvent,
  RetryEventKind,
  RetryEventCallback,
  WithRetryExtras,
} from "./retry.js";
export type { StatusCodeRetryConfig as RetryStatusCodeConfig } from "./types.js";
// Logging. An app supplies a sink and a level through `createCache`; everything
// else here exists so it can implement, test and inspect that sink.
// See docs/logging-and-error-handling-design.md.
export type {
  EmittableLevel,
  LogContext,
  LogEventName,
  Logger,
  LogLevel,
} from "./logging/index.js";
// `createLog` and `silentLog` are here for the bindings — the React Native and
// Capacitor bridges log across their own boundary and need the same gated,
// redacting facade the core uses, without a cache to borrow one from. An app
// never constructs a log itself; it passes `logLevel` and `logger` to
// `createCache`.
export { createLog, silentLog } from "./logging/index.js";
export type { CreateLogOptions } from "./logging/index.js";
export {
  consoleLogger,
  createConsoleLogger,
  noopLogger,
  createRecordingLogger,
  ERROR_CODES,
  LOG_EVENT_LEVELS,
  LOG_LEVELS,
  LogEvent,
  LOG_LEVEL_ENV_VAR,
} from "./logging/index.js";
export type { ConsoleLoggerOptions, ErrorCode, RecordedLog, RecordingLogger } from "./logging/index.js";
export {
  parseSignedUrlExpiry,
  isSignedUrlExpired,
  normalizeResolverResult,
} from "./signed-url.js";
export { RangeMap } from "./range-map.js";
export { RangeStore } from "./range-store.js";
export { TeeBuffer, computeTeeCapacity } from "./tee-buffer.js";
export type { TeeBufferConfig } from "./tee-buffer.js";
export { MemoryReadCache, createMemoryReadCacheAdapter } from "./memory-read-cache.js";
export type { MemoryReadCacheConfig } from "./memory-read-cache.js";
export { fetchRange, fetchRanges, probeRangeSupport } from "./range-fetch.js";
export type { RangeFetchResult } from "./range-fetch.js";

export { VideoMemberStore } from "./video/video-member-store.js";
export type {
  VideoMemberStoreConfig,
  MemberKind,
  MemberByteRange,
} from "./video/video-member-store.js";

export { createCacheStore, subscribeKeyThrottled } from "./state-store.js";
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SignedUrlResult,
  SignedUrlResolver,
  SubscribeKeyOptions,
} from "./state-store.js";
export {
  DEFAULT_CACHE_KEY,
  isCacheRegistry,
  resolveCache,
  getOrCreateDefaultStore,
} from "./cache-registry.js";
export type {
  CacheRegistry,
  CacheName,
  CacheProviderValue,
  CacheBindingOptions,
} from "./cache-registry.js";
export {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  REDUX_ACTION_TYPES,
} from "./state-adapters.js";
export type { ReduxAction, ReduxActionLike } from "./state-adapters.js";

export {
  resolvePlatformValue,
  resolveNativePlatformConfig,
  detectNativePlatform,
} from "./platform-config.js";
export type {
  NativePlatform,
  PlatformSpecific,
  PlatformOverrides,
  NativeStorageConfig,
  NativeNetworkingConfig,
  NativePlatformConfig,
} from "./platform-config.js";

export type {
  StorageAdapter,
  StorageLayout,
  StorageWriteOptions,
  DownloadToStorageInit,
  DownloadToStorageResult,
  ChunkMeta,
  IndexPersistenceConfig,
  IndexCoherenceConfig,
  CacheStrategy,
  Priority,
  HttpMethod,
  NamingStrategy,
  InvalidationMode,
  CancelBehaviour,
  Fetcher,
  FetcherInit,
  CacheEntry,
  MediaCacheConfig,
  RetryConfig,
  HttpRetryConfig,
  TransportRetryConfig,
  StatusCodeRetryConfig,
  CacheRequestOptions,
  PrefetchItem,
  CachedMedia,
  DownloadHandle,
  StreamOptions,
  StreamHandle,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
  StreamEventMap,
  StreamCacheProgressEvent,
  StreamCompleteEvent,
  StreamErrorEvent,
  VideoStorageMode,
  HandleStatus,
  HandleState,
  HandleChangeListener,
  HandleSubscribeOptions,
  ByteRange,
  MediaCachePlugin,
  PluginContext,
  CacheEventType,
  CacheEvent,
  CacheDownloadProgressEvent,
  CacheHitEvent,
  CacheMissEvent,
  CacheEvictedEvent,
  CacheInvalidatedEvent,
  CacheEventListener,
  QueueState,
  CacheStats,
  CacheMetrics,
  MediaCache,
  SyncConfig,
  SyncResult,
  EvictionPolicyType,
  DecayPolicyConfig,
  VideoPrefetchConfig,
  VideoChunkingConfig,
  PutData,
  PutFilePath,
} from "./types.js";
export { isPutFilePath } from "./types.js";
