import type { CacheStore } from "../state-store.js";
import type { MediaCacheBackend } from "./backend.js";
import { createBackendCacheStore } from "./backend-store.js";
import { detectPlatform } from "./platform-storage.js";

type Platform = "ios" | "android" | "web" | "macos" | "windows" | "unknown";

/**
 * Per-platform backend specification.
 *
 * Always a pre-built `MediaCacheBackend` — created via `createJSBackend()`,
 * `createNativeBackend()`, or any custom implementation.
 */
export type BackendSpec = MediaCacheBackend;

/** Configuration for createReactNativeCache(). */
export interface ReactNativeCacheConfig {
  /**
   * Backend to use on each platform.
   *
   * Each value is a `MediaCacheBackend` instance — typically created via
   * `createJSBackend()` (from `media-cache/react-native`) or
   * `createNativeBackend()` (from `media-cache-react-native`).
   *
   * If a platform is not specified it falls through to `default`.
   */
  backends?: {
    ios?: BackendSpec;
    android?: BackendSpec;
    web?: BackendSpec;
    macos?: BackendSpec;
    windows?: BackendSpec;
    default?: BackendSpec;
  };

  /**
   * If true, also create a `CacheStore` for the resolved backend.
   * The store subscribes to backend events and provides a `CacheSnapshot`
   * compatible with `useSyncExternalStore`, Redux, Zustand, and MobX.
   */
  createStore?: boolean;
}

/** Result of createReactNativeCache when `createStore` is true. */
export interface ReactNativeCacheResult {
  backend: MediaCacheBackend;
  store: CacheStore;
}

function resolveBackend(
  config: ReactNativeCacheConfig,
  platform: Platform,
): MediaCacheBackend | undefined {
  const map = config.backends ?? {};

  switch (platform) {
    case "ios":
      if (map.ios !== undefined) return map.ios;
      break;
    case "android":
      if (map.android !== undefined) return map.android;
      break;
    case "web":
      if (map.web !== undefined) return map.web;
      break;
    case "macos":
      if (map.macos !== undefined) return map.macos;
      break;
    case "windows":
      if (map.windows !== undefined) return map.windows;
      break;
  }

  return map.default;
}

/**
 * Factory for creating a `MediaCacheBackend` in React Native with per-platform
 * backend selection.
 *
 * Pass `createStore: true` to also receive a `CacheStore` for state management.
 *
 * @example
 * ```ts
 * import { createReactNativeCache, createJSBackend } from "media-cache/react-native";
 * import { createNativeBackend } from "media-cache-react-native";
 *
 * // Without store:
 * const cache = createReactNativeCache({
 *   backends: {
 *     web: createJSBackend({ storage, maxCacheSize: 500 * 1024 * 1024 }),
 *     default: createNativeBackend({ maxSizeBytes: 500 * 1024 * 1024 }),
 *   },
 * });
 *
 * // With store (for Redux / Zustand / useSyncExternalStore):
 * const { backend, store } = createReactNativeCache({
 *   createStore: true,
 *   backends: {
 *     web: createJSBackend({ storage, maxCacheSize: 500 * 1024 * 1024 }),
 *     ios: createNativeBackend({ maxSizeBytes: 500 * 1024 * 1024 }),
 *     android: createNativeBackend({ maxSizeBytes: 500 * 1024 * 1024 }),
 *   },
 * });
 * ```
 */
export function createReactNativeCache(
  config: ReactNativeCacheConfig & { createStore: true },
): ReactNativeCacheResult;
export function createReactNativeCache(
  config: ReactNativeCacheConfig,
): MediaCacheBackend;
export function createReactNativeCache(
  config: ReactNativeCacheConfig,
): MediaCacheBackend | ReactNativeCacheResult {
  const platform = detectPlatform();
  const backend = resolveBackend(config, platform);

  if (!backend) {
    throw new Error(
      `[MediaCache] No backend configured for platform "${platform}" and no "default" backend was provided. ` +
        `Use createJSBackend() or createNativeBackend() to create a backend for this platform.`,
    );
  }

  if (config.createStore) {
    return { backend, store: createBackendCacheStore(backend) };
  }

  return backend;
}
