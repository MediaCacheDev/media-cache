import type { CacheStore } from "../state-store.js";
import type { MediaCache } from "./backend.js";
import { createBackendCacheStore } from "./backend-store.js";
import {
  chooseMediaCache,
  type MediaCachePlatform,
  type MediaCacheSpec,
} from "./choose-media-cache.js";

/** @deprecated The factory half of {@link MediaCacheSpec}. */
export type BackendFactory = () => MediaCache | Promise<MediaCache>;

/** @deprecated Renamed {@link MediaCacheSpec}. */
export type BackendSpec = MediaCacheSpec;

/**
 * Configuration for createReactNativeCache().
 * @deprecated `MediaCache.create` takes the entries of `backends` directly.
 */
export interface ReactNativeCacheConfig {
  /**
   * Backend to use on each platform.
   *
   * Each value is either a `MediaCache` instance or a factory that returns one
   * (sync or async). Factories are only invoked for the platform that matches
   * the current runtime, so platform-specific imports inside the factory body
   * are never evaluated on the wrong platform.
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

  /**
   * Which entry in `backends` to use, instead of detecting it.
   *
   * Detection handles every normal case; pass `Platform.OS` here when you would
   * rather state it than have it worked out, or to force a particular backend
   * in a test or on a platform this package does not recognise.
   */
  platform?: MediaCachePlatform | "unknown";
}

/**
 * Result of createReactNativeCache when `createStore` is true.
 * @deprecated Call `createBackendCacheStore(cache)` on the cache instead.
 */
export interface ReactNativeCacheEntry {
  backend: MediaCache;
  store: CacheStore;
}

/**
 * Creates a `MediaCache` in React Native with per-platform backend selection.
 *
 * @deprecated Use `MediaCache.create`, which takes the entries of `backends`
 * directly: `MediaCache.create({ ios, android, web })`. For `createStore: true`,
 * call `createBackendCacheStore(cache)` on the result.
 */
export async function createReactNativeCache(
  config: ReactNativeCacheConfig & { createStore: true },
): Promise<ReactNativeCacheEntry>;
/** @deprecated Use `MediaCache.create({ ios, android, web })`. */
export async function createReactNativeCache(
  config: ReactNativeCacheConfig,
): Promise<MediaCache>;
export async function createReactNativeCache(
  config: ReactNativeCacheConfig,
): Promise<MediaCache | ReactNativeCacheEntry> {
  const backend = await chooseMediaCache({ ...config.backends, platform: config.platform });

  if (config.createStore) {
    return { backend, store: createBackendCacheStore(backend, backend._log) };
  }

  return backend;
}
