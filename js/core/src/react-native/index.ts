// The cache: `MediaCache` is the interface both engines implement and, as a
// value, the `create` that picks one per platform.
export { MediaCache } from "./choose-media-cache.js";
export type {
  MediaCachePlatform,
  MediaCachePlatforms,
  MediaCacheSpec,
  MediaCacheFrom,
} from "./choose-media-cache.js";
export type {
  MediaCacheBackend,
  BackendGetOptions,
  BackendPrefetchItem,
  BackendPutOptions,
  BackendProgressEvent,
  BackendCachedMedia,
  BackendCacheStats,
  BackendCacheMetrics,
  BackendCacheEntry,
  BackendCacheEvent,
  BackendEventType,
  BackendVideoSource,
  BackendCompositeEntry,
  BackendCompositeMemberInfo,
  BackendMemberKind,
  BackendByteRange,
  BackendVideoMemberStore,
  BackendVideoMemberStoreConfig,
  BackendSyncResult,
  BackendStreamOptions,
  BackendStreamHandle,
  BackendSubscribeOptions,
  BackendWarmVideoSectionOptions,
  BackendWarmVideoSectionResult,
} from "./backend.js";
export { JsMediaCache, JsBackend, createJSBackend } from "./js-media-cache.js";
export type { JsMediaCacheConfig } from "./js-media-cache.js";
export { createReactNativeCache } from "./factory.js";
export type { ReactNativeCacheConfig, ReactNativeCacheEntry, BackendSpec } from "./factory.js";

// Context - app-wide CacheProvider
export {
  CacheProvider,
  StoreProvider,
  useCacheBackend,
  useCacheStoreContext,
  getOrCreateDefaultBackendStore,
  CacheBackendContext,
  CacheStoreContext,
  AdaptiveLibsProvider,
  AdaptiveLibsContext,
  useAdaptiveLibs,
} from "./context.js";
export type { CacheBackendProviderValue, AdaptiveLibs } from "./context.js";

// Storage adapters (BlobUtil is recommended - uses binary I/O, no base64)
export { BlobUtilStorageAdapter } from "./storage/blob-util-storage.js";
export { RNFSStorageAdapter } from "./storage/rnfs-storage.js";
export { ExpoStorageAdapter } from "./storage/expo-storage.js";

// Backend store (event-driven CacheStore for NativeBackend)
export { createBackendCacheStore } from "./backend-store.js";

// JSI zero-copy index fast path (Tier 3). Exposed so apps can verify the
// fast path is active (`isJSIIndexInstalled()`) or read the native index
// directly (`getBoundIndex(cacheInstanceId)`).
export { getBoundIndex, isJSIIndexInstalled } from "./jsi-index.js";
export type { BoundIndex, IndexHostObject } from "./jsi-index.js";

// State adapters - Redux / Zustand / MobX bindings for the CacheStore
// returned by createBackendCacheStore. These are identical to the web
// adapters (they operate on the generic CacheStore interface) and are
// re-exported here so RN developers can import from a single entry point.
export {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  REDUX_ACTION_TYPES,
} from "../state-adapters.js";
export type { ReduxAction, ReduxActionLike } from "../state-adapters.js";

// Shared state-store types (used by store consumers and state adapters)
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SignedUrlResult,
  SignedUrlResolver,
  SubscribeKeyOptions,
} from "../state-store.js";

// Hooks. `usePlayerAdapter` comes from its own module because it is the only
// one bound to the JS engine - see ./use-player-adapter.ts.
export { useCachedVideo, useBackendEvents } from "./hooks.js";
export { usePlayerAdapter } from "./use-player-adapter.js";
export { useCacheState, useCacheDownload, useCachedEntry } from "./use-cache-state.js";
export type {
  UseCachedEntryOptions,
  UseCacheDownloadOptions,
} from "./use-cache-state.js";
export { useCachedMedia, useCachedSrc } from "./use-cached-media.js";
export type {
  UseCachedMediaResult,
  UseCachedMediaOptions,
} from "./use-cached-media.js";
export type {
  CacheRegistry,
  CacheName,
  CacheBindingOptions,
} from "../cache-registry.js";

// Higher-order components - class-component wrappers around the
// hook surface for legacy RN codebases that aren't migrating to FCs.
export {
  withCacheBackend,
  withCacheStore,
  withCacheState,
  withCachedMedia,
  withCachedSrc,
  withCachedEntry,
  withCacheDownload,
} from "./with-media-cache.js";

// Video components for react-native-web. These render a `<video>` element over
// the JS engine, which is why they ship here rather than in the binding -
// `media-cache-react-native` exports same-named components that render the
// native player over the C++ engine, with props declared to match. See
// docs/react-native-core-peer-dependency.md §11.
export { CachedVideo } from "./CachedVideo.js";
export type {
  CachedVideoProps,
  CachedVideoSource,
  CachedVideoHandle,
} from "./CachedVideo.js";
export { StreamingVideo } from "./StreamingVideo.js";
export type {
  StreamingVideoProps,
  StreamingVideoSource,
  StreamingVideoHandle,
} from "./StreamingVideo.js";
export type { VideoPlaybackProps, VideoCacheProgressEvent } from "./video-playback.js";

// Cached-range bar + byte→timeline mapping. Engine-free, so the binding ships
// a generated copy of both (scripts/gen-rn-shared.mjs) and an app on either
// engine draws the same bar.
export { CacheBufferBar } from "./CacheBufferBar.js";
export type { CacheBufferBarProps } from "./CacheBufferBar.js";
export {
  mapBytesToTimeline,
  computeBufferedDurationPercent,
} from "./buffer-timeline.js";
export type { TimelineRange, KeyframeEntry } from "./buffer-timeline.js";

// Service Worker registration for react-native-web.
export { setupWebServiceWorker, isWebServiceWorkerActive } from "./web-helpers.js";
export type { WebServiceWorkerOptions } from "./web-helpers.js";

// Platform-aware storage
export {
  resolvePlatformStorage,
  detectPlatform,
  detectPlatformAsync,
} from "./platform-storage.js";
export type { PlatformStorageConfig } from "./platform-storage.js";

// Memory pressure
export { createMemoryPressureHandler } from "./memory-pressure.js";

// Types
export type {
  BlobUtil,
  BlobUtilStorageConfig,
  BlobUtilStorageLocation,
} from "./storage/blob-util-storage.js";
export type {
  RNFS,
  ExpoFS,
  RNStorageLocation,
  RNStorageConfig,
  ExpoStorageConfig,
  PlayerAdapter,
  PlayerAdapterConfig,
  MemoryPressureLevel,
} from "./types.js";

export type { UseCachedVideoResult } from "./hooks.js";
export type { MemoryPressureHandler } from "./memory-pressure.js";
