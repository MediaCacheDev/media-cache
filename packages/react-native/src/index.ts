// Storage adapters
export { RNFSStorageAdapter } from "./storage/rnfs-storage.js";
export { ExpoStorageAdapter } from "./storage/expo-storage.js";

// Hooks
export { useCachedVideo, usePlayerAdapter } from "./hooks.js";
export { useCacheState, useCacheDownload } from "./use-cache-state.js";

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

export type { UseCachedVideoResult } from "./hooks.js";
export type { MemoryPressureHandler } from "./memory-pressure.js";
