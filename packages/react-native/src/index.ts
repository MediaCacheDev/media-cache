// Storage adapters
export { RNFSStorageAdapter } from "./storage/rnfs-storage.js";
export { ExpoStorageAdapter } from "./storage/expo-storage.js";
export { BlobUtilStorageAdapter } from "./storage/blob-util-storage.js";

// Hooks
export { useCachedVideo, usePlayerAdapter } from "./hooks.js";
export { useCacheState, useCacheDownload } from "./use-cache-state.js";

// Platform-aware storage
export { resolvePlatformStorage, detectPlatform } from "./platform-storage.js";
export type { PlatformStorageConfig } from "./platform-storage.js";

// Memory pressure
export { createMemoryPressureHandler } from "./memory-pressure.js";

// Types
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
export type {
  BlobUtil,
  BlobUtilStorageConfig,
  BlobUtilStorageLocation,
} from "./storage/blob-util-storage.js";

export type { UseCachedVideoResult } from "./hooks.js";
export type { MemoryPressureHandler } from "./memory-pressure.js";
