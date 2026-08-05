import type { CacheStore } from "../state-store.js";
import type { MediaCacheBackend } from "./backend.js";
import { createBackendCacheStore } from "./backend-store.js";
import { detectPlatformAsync } from "./platform-storage.js";

type Platform = "ios" | "android" | "web" | "macos" | "windows" | "unknown";

/**
 * A factory function that returns a `MediaCacheBackend` (sync or async).
 *
 * Factories are only invoked for the platform that matches the current
 * runtime, so platform-specific imports inside the factory body (e.g.
 * `createNativeBackend()` from `media-cache-react-native`) are never
 * evaluated on the wrong platform. This is what makes
 * `createReactNativeCache` safe to call from a single, non-conditional
 * code path on iOS / Android / web.
 */
export type BackendFactory = () =>
  | MediaCacheBackend
  | Promise<MediaCacheBackend>;

/**
 * Per-platform backend specification.
 *
 * Either a pre-built `MediaCacheBackend` instance, or a factory function
 * that returns one. Factories are recommended on RN because they let the
 * web-only and native-only construction paths coexist in the same call to
 * `createReactNativeCache` without `Platform.OS` branching at the call
 * site — only the factory matching the current platform is invoked.
 */
export type BackendSpec = MediaCacheBackend | BackendFactory;

/** Configuration for createReactNativeCache(). */
export interface ReactNativeCacheConfig {
  /**
   * Backend to use on each platform.
   *
   * Each value is either a `MediaCacheBackend` instance or a `BackendFactory`
   * that returns one (sync or async). Factories are only invoked for the
   * platform that matches the current runtime, so platform-specific imports
   * inside the factory body are never evaluated on the wrong platform.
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
  platform?: Platform;
}

/** Result of createReactNativeCache when `createStore` is true. */
export interface ReactNativeCacheEntry {
  backend: MediaCacheBackend;
  store: CacheStore;
}

function pickSpec(
  config: ReactNativeCacheConfig,
  platform: Platform,
): BackendSpec | undefined {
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
 * Always returns a `Promise` because backend factories may be async (e.g.
 * `createNativeBackend()` is async on RN-native). Pass `createStore: true`
 * to also receive a `CacheStore` for state management.
 *
 * @example Factory functions (recommended — no platform branching at call site):
 * ```ts
 * import { createReactNativeCache } from "media-cache/react-native";
 * import { createNativeBackend, createJSBackend } from "media-cache-react-native";
 * import { CacheApiStorageAdapter } from "media-cache/web";
 *
 * const cache = await createReactNativeCache({
 *   backends: {
 *     ios:     () => createNativeBackend({ name: "media", maxSizeBytes: 500_000_000 }),
 *     android: () => createNativeBackend({ name: "media", maxSizeBytes: 500_000_000 }),
 *     web:     () => createJSBackend({
 *       name: "media",
 *       storage: new CacheApiStorageAdapter(),
 *       maxSizeBytes: 500_000_000,
 *     }),
 *   },
 * });
 * ```
 *
 * @example Pre-built instances (when you already have a backend):
 * ```ts
 * const backend = await createNativeBackend({ ... });
 * const cache = await createReactNativeCache({
 *   backends: { ios: backend, android: backend, default: backend },
 * });
 * ```
 *
 * @example With a CacheStore for Redux / Zustand / useSyncExternalStore:
 * ```ts
 * const { backend, store } = await createReactNativeCache({
 *   createStore: true,
 *   backends: {
 *     ios:     () => createNativeBackend({ ... }),
 *     android: () => createNativeBackend({ ... }),
 *     web:     () => createJSBackend({ ... }),
 *   },
 * });
 * ```
 */
export async function createReactNativeCache(
  config: ReactNativeCacheConfig & { createStore: true },
): Promise<ReactNativeCacheEntry>;
export async function createReactNativeCache(
  config: ReactNativeCacheConfig,
): Promise<MediaCacheBackend>;
export async function createReactNativeCache(
  config: ReactNativeCacheConfig,
): Promise<MediaCacheBackend | ReactNativeCacheEntry> {
  const platform = config.platform ?? (await detectPlatformAsync());
  const spec = pickSpec(config, platform);

  if (spec === undefined) {
    const configured = Object.keys(config.backends ?? {});
    throw new Error(
      platform === "unknown"
        ? `[MediaCache] Could not detect the platform, so none of the configured backends ` +
          `(${configured.join(", ") || "none"}) could be chosen. Pass \`platform: Platform.OS\` ` +
          `from "react-native", or a "default" backend.`
        : `[MediaCache] No backend configured for platform "${platform}" and no "default" backend ` +
          `was provided (configured: ${configured.join(", ") || "none"}). Use createJSBackend() or ` +
          `createNativeBackend() to create a backend for this platform.`,
    );
  }

  const backend: MediaCacheBackend =
    typeof spec === "function" ? await spec() : spec;

  if (!backend) {
    throw new Error(
      `[MediaCache] Backend factory for platform "${platform}" returned a falsy value. ` +
        `Factories must return a MediaCacheBackend (or a Promise resolving to one).`,
    );
  }

  if (config.createStore) {
    return { backend, store: createBackendCacheStore(backend, backend._log) };
  }

  return backend;
}
