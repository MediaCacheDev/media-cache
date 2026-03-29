import type { MediaCacheConfig } from "../types.js";
import type { CacheStore } from "../state-store.js";
import type { MediaCacheBackend } from "./backend.js";
import { JsBackend } from "./js-backend.js";
import { createBackendCacheStore } from "./backend-store.js";
import { detectPlatform } from "./platform-storage.js";

type Platform = "ios" | "android" | "web" | "macos" | "windows" | "unknown";

/** Per-platform backend specification. */
export type BackendSpec = "js" | MediaCacheBackend;

/** Configuration for createReactNativeCache(). */
export interface ReactNativeCacheConfig {
  /**
   * Backend to use on each platform.
   *
   * - `"js"` — JavaScript engine (works everywhere, no native code required).
   * - `MediaCacheBackend` — a pre-built backend instance (e.g. a NativeBackend
   *   from `media-cache-react-native`).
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
   * JS engine config — required when any platform resolves to `"js"`.
   * Ignored for platforms that use a pre-built native backend.
   */
  jsConfig?: MediaCacheConfig;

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

function resolveBackendSpec(
  config: ReactNativeCacheConfig,
  platform: Platform,
): BackendSpec {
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

  return map.default ?? "js";
}

/**
 * Factory for creating a `MediaCacheBackend` in React Native with per-platform
 * backend selection.
 *
 * Pass `createStore: true` to also receive a `CacheStore` for state management.
 *
 * @example
 * ```ts
 * import { createReactNativeCache, BlobUtilStorageAdapter } from "media-cache/react-native";
 * import { createNativeBackend } from "media-cache-react-native";
 *
 * // Without store:
 * const cache = createReactNativeCache({ ... });
 *
 * // With store (for Redux / Zustand / useSyncExternalStore):
 * const { backend, store } = createReactNativeCache({
 *   createStore: true,
 *   backends: {
 *     web: "js",
 *     ios: createNativeBackend({ maxSize: 500 * 1024 * 1024 }),
 *     android: createNativeBackend({ maxSize: 500 * 1024 * 1024 }),
 *   },
 *   jsConfig: {
 *     storage: new BlobUtilStorageAdapter({ fs: ReactNativeBlobUtil.fs }),
 *     maxCacheSize: 500 * 1024 * 1024,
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
  const spec = resolveBackendSpec(config, platform);

  let backend: MediaCacheBackend;

  if (spec === "js") {
    if (!config.jsConfig) {
      throw new Error(
        `Platform "${platform}" resolved to the JS backend but no jsConfig was provided.`,
      );
    }
    backend = new JsBackend(config.jsConfig);
  } else {
    backend = spec;
  }

  if (config.createStore) {
    return { backend, store: createBackendCacheStore(backend) };
  }

  return backend;
}
