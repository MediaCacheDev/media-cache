/**
 * Web entry point for `media-cache-react-native`.
 *
 * Webpack / Vite resolve this file via the `"browser"` field in
 * `package.json` when bundling for the browser (e.g. `react-native-web`
 * under Expo Web, or any web build that consumes this package). On
 * native, Metro picks `src/index.ts` instead.
 *
 * On web there is no native module, so `createNativeBackend` /
 * `NativeBackend` / `MediaCache` are stubs that throw with a clear
 * message — they should only be reached if user code calls them
 * directly. The intended pattern is to pass factory functions to
 * `createReactNativeCache` so each platform only resolves its own
 * backend:
 *
 * ```ts
 * import {
 *   createNativeBackend,
 *   createJSBackend,
 * } from "media-cache-react-native";
 * import { createReactNativeCache } from "media-cache/react-native";
 *
 * const cache = await createReactNativeCache({
 *   backends: {
 *     ios:     () => createNativeBackend({ name: "media" }),
 *     android: () => createNativeBackend({ name: "media" }),
 *     web:     () => createJSBackend({ name: "media", storage: ... }),
 *   },
 * });
 * ```
 *
 * The `ios` / `android` factories above are never invoked on web, so
 * `createNativeBackend` is never called — and these stubs never throw.
 * That's the contract: imports succeed everywhere; the runtime guard
 * only fires if the native backend is invoked from a web execution
 * context.
 */

// ── Platform marker for media-cache/react-native ──────────────────
//
// Mirrors `./index.ts` — see that file for the full rationale. tsup
// ships `media-cache/react-native` with a wrapped `__require` for
// `react-native`, which Metro can't statically analyse, so
// `detectPlatform()` reads this global tag instead. On web there's
// no `Platform` module to query; we hardcode `"web"` because the
// `"browser"` package.json field is *only* picked by web bundlers
// (Webpack/Vite/Metro-web), so reaching this file already implies
// a web execution context.
(globalThis as { __MEDIA_CACHE_PLATFORM__?: string }).__MEDIA_CACHE_PLATFORM__ = "web";

export * from "./types";

// Re-export web-safe helpers (these dynamic-import `media-cache/sw-register`
// internally so they're safe to import on every platform — they tree-shake
// out of native bundles automatically).
export {
  setupWebServiceWorker,
  isWebServiceWorkerActive,
} from "./web-helpers";
export type { WebServiceWorkerOptions } from "./web-helpers";

// One-import convenience: re-export the JS backend from `media-cache` so
// consumers can `import { createNativeBackend, createJSBackend } from
// "media-cache-react-native"` and have both available cross-platform.
// Native users get the same re-export from `./index.ts`.
export { createJSBackend, JsBackend } from "media-cache/react-native";

// CachedVideo on web is shipped from `./CachedVideo.tsx` (Metro picks
// `.native.tsx` on native, the bare `.tsx` on web). The web component
// drives a `<video>` element via `cache.stream()` and works under
// `react-native-web` with no native module dependency.
export { CachedVideo } from "./CachedVideo";
export type {
  CachedVideoProps,
  CachedVideoSource,
  CachedVideoHandle,
} from "./CachedVideo";

// StreamingVideo: the streaming tier (stream-while-cache). Web drives a
// `<video>` via `cache.stream()`; native (Metro picks `.native.tsx`) uses the
// native CachedVideoView's range/progressive path.
export { StreamingVideo } from "./StreamingVideo";
export type {
  StreamingVideoProps,
  StreamingVideoSource,
  StreamingVideoHandle,
} from "./StreamingVideo";

export type { VideoPlaybackProps } from "./video-playback";

// Cached-range bar + byte→timeline mapping. The bar renders react-native-web
// `<View>`s (→ `<div>`s) and the mapping helper is pure JS, so both work
// identically under react-native-web.
export { CacheBufferBar } from "./CacheBufferBar";
export type { CacheBufferBarProps } from "./CacheBufferBar";
export {
  mapBytesToTimeline,
  computeBufferedDurationPercent,
} from "./buffer-timeline";
export type { TimeRange, KeyframeEntry } from "./buffer-timeline";

const NATIVE_ON_WEB =
  "[media-cache-react-native] createNativeBackend / NativeBackend / MediaCache " +
  "are not available on web. Use createJSBackend (re-exported from this package) " +
  "for the web backend, and pass factory functions to createReactNativeCache so " +
  "each platform only resolves its own backend:\n\n" +
  "  await createReactNativeCache({\n" +
  "    backends: {\n" +
  "      ios:     () => createNativeBackend(...),\n" +
  "      android: () => createNativeBackend(...),\n" +
  "      web:     () => createJSBackend(...),\n" +
  "    },\n" +
  "  })\n";

/**
 * Stub class for the web build. Importing the symbol succeeds; calling
 * `NativeBackend.create()` (or `new NativeBackend()`) on web throws with
 * a clear migration message.
 */
export class NativeBackend {
  static async create(): Promise<never> {
    throw new Error(NATIVE_ON_WEB);
  }
  constructor() {
    throw new Error(NATIVE_ON_WEB);
  }
}

/**
 * Stub factory for the web build. Importing the symbol succeeds; calling
 * `createNativeBackend(...)` on web throws with a clear migration message.
 */
export async function createNativeBackend(): Promise<never> {
  throw new Error(NATIVE_ON_WEB);
}

/**
 * Stub class for the low-level `MediaCache` wrapper on web. Same throw
 * behaviour as `NativeBackend` — kept exported for type compatibility
 * with the native entry.
 */
export class MediaCache {
  static async create(): Promise<never> {
    throw new Error(NATIVE_ON_WEB);
  }
}

/**
 * Stub for `serializeConfig` on web. Native-only utility; throws if
 * invoked from a web execution context.
 */
export function serializeConfig(): never {
  throw new Error(NATIVE_ON_WEB);
}
