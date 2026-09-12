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
 * import { createNativeBackend } from "media-cache-react-native";
 * import { createReactNativeCache, createJSBackend } from "media-cache/react-native";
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
 *
 * The video components are forwarded from `media-cache/react-native`
 * rather than implemented here — see the note above their export. An
 * app that only ships react-native-web does not need this package at
 * all and can import them from the core directly.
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

// ── Everything web comes from the core ────────────────────────────
//
// The components that run under react-native-web render a `<video>` over the
// JS engine, so they live in that engine's package (see
// docs/react-native-core-peer-dependency.md §11). This entry forwards them so
// an app targeting device *and* web keeps one import path: the same
// `import { CachedVideo } from "media-cache-react-native"` resolves to the
// native player on a device and to the core's DOM player here.
//
// Reaching this file already means a web bundler picked the `"browser"` field,
// where `media-cache` is present by definition — the forward costs the native
// entry nothing.
export { CachedVideo, StreamingVideo } from "media-cache/react-native";
export type {
  CachedVideoProps,
  CachedVideoSource,
  CachedVideoHandle,
  StreamingVideoProps,
  StreamingVideoSource,
  StreamingVideoHandle,
  VideoPlaybackProps,
} from "media-cache/react-native";

export {
  setupWebServiceWorker,
  isWebServiceWorkerActive,
} from "media-cache/react-native";
export type { WebServiceWorkerOptions } from "media-cache/react-native";

// hls.js / dashjs injection for `<StreamingVideo>`. The real provider here;
// `./index.ts` exports an inert one of the same name, so an app mounts it once
// at the root and both builds resolve.
export { AdaptiveLibsProvider, useAdaptiveLibs } from "media-cache/react-native";
export type { AdaptiveLibs } from "media-cache/react-native";

// The provider, kept in step with `./index.ts`. Local rather than forwarded:
// both packages create it through the same global, so this *is* the core's
// provider — see ./backend-context.ts.
export { CacheProvider, CacheBackendContext, resolveBackend } from "./backend-context";
export type { CacheBackendProviderValue } from "./backend-context";

// `createJSBackend` is not re-exported — on web or anywhere else. Keeping the
// surface identical on both entries is the point: a symbol that exists here and
// not in `./index.ts` would compile on web and fail on device. The JS engine is
// imported from its own package:
//
//   import { createReactNativeCache, createJSBackend } from "media-cache/react-native";

// The bar and the byte→timeline mapping have no engine in them, so the local
// copies (generated from the same source as the core's — see
// scripts/gen-rn-shared.mjs) serve both platforms and this entry keeps them.
export { CacheBufferBar } from "./CacheBufferBar";
export type { CacheBufferBarProps } from "./CacheBufferBar";
export {
  mapBytesToTimeline,
  computeBufferedDurationPercent,
} from "./buffer-timeline";
export type { TimelineRange, KeyframeEntry } from "./buffer-timeline";

const NATIVE_ON_WEB =
  "[media-cache-react-native] createNativeBackend / NativeBackend / MediaCache " +
  "are not available on web. Use createJSBackend from 'media-cache/react-native' " +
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
