/**
 * One cache for images, audio, video and arbitrary files, on every JavaScript
 * runtime - browsers, service workers, Node, and React Native.
 *
 * Video is the reason this exists: {@link MediaCache.stream} fills the cache
 * over HTTP range requests *while the video plays*, so a stream is never
 * downloaded twice, and playback can start before the file is complete.
 *
 * ```ts
 * import { MediaCache } from "media-cache";
 *
 * const cache = new MediaCache({ maxSizeBytes: 512 * 1024 * 1024 });
 * const media = await cache.get("https://cdn.example.com/image.jpg");
 * ```
 *
 * This entry point is the engine and the pieces every runtime shares. The
 * runtime- and framework-specific halves live behind their own subpaths so a
 * bundler only ever sees the one being used:
 *
 * - `media-cache/web`, `media-cache/node`, `media-cache/react-native` -
 *   storage and index adapters for a runtime
 * - `media-cache/react`, `/vue`, `/svelte`, `/solid`, `/preact`, `/angular` -
 *   framework bindings
 * - `media-cache/video`, `/hls`, `/dash`, `/shaka` - video and adaptive streaming
 * - `media-cache/sw`, `/sw-register` - the service worker half
 * - `media-cache/testing` - fakes and helpers for testing against the cache
 *
 * @packageDocumentation
 */

export { MediaCache } from "./media-cache.js";
export { DEFAULT_CACHE_NAME } from "./namespaced-storage.js";
export {
  createEvictionPolicy,
  LRUEvictionPolicy,
  LFUEvictionPolicy,
  DecayEvictionPolicy,
} from "./eviction-policy.js";
export type { EvictionPolicy } from "./eviction-policy.js";
export {
  Strategy,
  CacheFirst,
  NetworkFirst,
  StaleWhileRevalidate,
  CacheOnly,
  NetworkOnly,
  DeadlineExceededError,
  streamingFlags,
} from "./strategy.js";
export type {
  BuiltInStrategyName,
  CacheMatchOptions,
  FetchAndCachePutOptions,
  Freshness,
  NetworkFirstOptions,
  StrategyDescriptor,
  StrategyHandler,
  StrategyOption,
  StreamingBehaviour,
  StreamingFlags,
} from "./strategy.js";
export {
  MediaCacheError,
  NetworkError,
  HttpError,
  SignedUrlExpiredError,
  ContentLengthMismatchError,
  NetworkTimeoutError,
  OfflineError,
  AbortedError,
  SuppressedRequestError,
  CacheOnlyMissError,
  BodyTooLargeError,
  ConfigError,
  PlatformError,
  StorageError,
} from "./errors.js";
export type {
  BlobBackingStore,
  IndexAdapter,
  IndexCapabilities,
  IndexQueryDescriptor,
  IndexEvictionFilters,
} from "./index-storage.js";
export {
  MemoryIndexAdapter,
  GranularMemoryIndexAdapter,
  StorageBackedIndexAdapter,
  BLOB_ONLY_CAPABILITIES,
} from "./index-storage.js";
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
  BackoffKind,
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
export type {
  EmittableLevel,
  Log,
  LogContext,
  LogEventName,
  Logger,
  LogLevel,
} from "./logging/index.js";
// `createLog` and `silentLog` are here for the bindings - the React Native and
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
// The core → facade entry translation, shared by the React Native and
// Capacitor bindings so the two cannot drift apart again. Exported for the
// bindings rather than for apps; an app consuming the core directly gets the
// core's own `CacheEntry`.
export { toFacadeEntry, toRequestDefaults, entryCachedBytes } from "./facade-entry.js";
export type { FacadeCacheEntry } from "./facade-entry.js";
// The rest of that vocabulary, and the counters mapper both JS-engine
// facades share. See facade-types.ts.
export { toFacadeRevalidateResult, toFacadeStats, toFacadeSyncResult } from "./facade-types.js";
export type {
  FacadeCacheStats,
  FacadeRevalidateResult,
  FacadeSyncResult,
  FacadeVideoSource,
} from "./facade-types.js";
export type { RequestDefaults } from "./types.js";
export { RangeMap } from "./range-map.js";
export { RangeStore } from "./range-store.js";
export type { RangeManifest, RangeManifestMeta, RangeStoreConfig } from "./range-store.js";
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

export { createCacheStore, subscribeCacheKeyThrottled } from "./state-store.js";
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  StoreResolveResult,
  InMemoryBody,
  SubscribeCacheKeyOptions,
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
  RevalidateOptions,
  RevalidateResult,
  RevalidateUnsupportedReason,
  Fetcher,
  FetcherInit,
  CacheEntry,
  MediaCacheConfig,
  RetryConfig,
  HttpRetryConfig,
  TransportRetryConfig,
  StatusCodeRetryConfig,
  TransportTimeouts,
  NegativeCacheConfig,
  StatusNegativeCacheConfig,
  FailureRecord,
  CacheRequestOptions,
  SignedUrlResult,
  SignedUrlResolver,
  ProactiveSweepConfig,
  IdleCacheDecayConfig,
  CompositeOptions,
  CompositeRequestOptions,
  CompositeEntry,
  CompositeMembers,
  MemberWriteOptions,
  CompositeMemberInfo,
  DownloadMode,
  VideoStorageMode,
  // The `range` option's own type, and its two arms. Public on
  // `CacheRequestOptions` and `StreamOptions` but unexported until now, so a
  // caller could pass a range and not name one.
  RangeRequest,
  ByteRangeRequest,
  TimeRange,
  PrefetchItem,
  CachedMedia,
  Handle,
  StreamOptions,
  StreamHandle,
  AwaitableStreamHandle,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
  StreamEventMap,
  StreamSubscribeOptions,
  StreamCacheProgressEvent,
  StreamCompleteEvent,
  StreamErrorEvent,
  StreamPlaybackEvent,
  StreamSeekEvent,
  StreamPhaseChangeEvent,
  StreamPrefetchReadyEvent,
  VideoShape,
  HandleStatus,
  HandleState,
  HandleChangeListener,
  HandleSubscribeOptions,
  ByteRange,
  MediaCachePlugin,
  PluginContext,
  CacheEventType,
  CacheEvent,
  CacheEventMap,
  CacheDownloadProgressEvent,
  CacheDownloadCompletedEvent,
  CacheDownloadFailedEvent,
  CacheHitEvent,
  CacheMissEvent,
  CacheEvictedEvent,
  CacheInvalidatedEvent,
  CacheFetchSuppressedEvent,
  CacheFailureRememberedEvent,
  CacheFailureClearedEvent,
  CacheEventListener,
  QueueState,
  CacheStats,
  CacheMetrics,
  SyncConfig,
  SyncResult,
  EvictionPolicyType,
  DecayPolicyConfig,
  VideoPrefetchConfig,
  PutData,
  PutFilePath,
} from "./types.js";
export { isPutFilePath } from "./types.js";
