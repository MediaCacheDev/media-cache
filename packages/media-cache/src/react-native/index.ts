// Backend interface & factory
export type {
  MediaCacheBackend,
  BackendGetOptions,
  BackendProgressEvent,
  BackendCacheResult,
  BackendCacheStats,
  BackendCacheEntry,
  BackendCacheEvent,
  BackendEventType,
  BackendVideoSource,
} from "./backend.js";
export { JsBackend } from "./js-backend.js";
export { createReactNativeCache } from "./factory.js";
export type { ReactNativeCacheConfig, BackendSpec } from "./factory.js";

// Context — app-wide CacheProvider
export { CacheProvider, useCacheBackend, CacheBackendContext } from "./context.js";

// Storage adapters (BlobUtil is recommended — uses binary I/O, no base64)
export { BlobUtilStorageAdapter } from "./storage/blob-util-storage.js";
export { RNFSStorageAdapter } from "./storage/rnfs-storage.js";
export { ExpoStorageAdapter } from "./storage/expo-storage.js";

// Hooks
export { useCachedVideo, usePlayerAdapter, useBackendEvents } from "./hooks.js";
export { useCacheState, useCacheDownload } from "./use-cache-state.js";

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
