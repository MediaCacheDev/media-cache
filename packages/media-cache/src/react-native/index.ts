// Backend interface & factory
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
} from "./backend.js";
export { JsBackend, createJSBackend } from "./js-backend.js";
export { createReactNativeCache } from "./factory.js";
export type { ReactNativeCacheConfig, ReactNativeCacheEntry, BackendSpec } from "./factory.js";

// Context — app-wide CacheProvider
export {
  CacheProvider,
  StoreProvider,
  useCacheBackend,
  useCacheStoreContext,
  getOrCreateDefaultBackendStore,
  CacheBackendContext,
  CacheStoreContext,
} from "./context.js";
export type { CacheBackendProviderValue } from "./context.js";

// Storage adapters (BlobUtil is recommended — uses binary I/O, no base64)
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

// State adapters — Redux / Zustand / MobX bindings for the CacheStore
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

// Hooks
export { useCachedVideo, usePlayerAdapter, useBackendEvents } from "./hooks.js";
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

// Higher-order components — class-component wrappers around the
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

// Platform-aware storage
export { resolvePlatformStorage, detectPlatform } from "./platform-storage.js";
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
