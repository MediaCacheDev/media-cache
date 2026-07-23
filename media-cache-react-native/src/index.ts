// ── Platform marker for media-cache/react-native ──────────────────
//
// `media-cache/react-native` ships through tsup and its bundle wraps
// `require("react-native")` into a runtime `__require()` helper that
// Metro's static-analysis bundler can't resolve (see
// `packages/media-cache/src/react-native/platform-storage.ts` for the
// full rationale). To bypass that, we publish `Platform.OS` to a
// global tag at module-init time. Any RN consumer that imports
// `createNativeBackend` from this package (the dominant pattern —
// you can't have a native cache without it) implicitly arms the
// detection path before the first `createReactNativeCache` call.
//
// Web parity: `./index.web.ts` sets this same global to `"web"`
// before exporting, so detection works identically under
// `react-native-web` / Expo Web.
import { Platform } from 'react-native';
(globalThis as { __MEDIA_CACHE_PLATFORM__?: string }).__MEDIA_CACHE_PLATFORM__ =
  Platform.OS;

export * from './types';
export { MediaCache, serializeConfig, mergePrefetchOptions } from './MediaCache';
export { Handle } from './Handle';
export type { HandleState, HandleStatus, SubscribeOptions } from './Handle';
export { NativeBackend, createNativeBackend } from './native-backend';
export { CachedVideo } from './CachedVideo';
export type { CachedVideoProps, CachedVideoSource, CachedVideoHandle } from './CachedVideo';
export { StreamingVideo } from './StreamingVideo';
export type { StreamingVideoProps, StreamingVideoSource, StreamingVideoHandle } from './StreamingVideo';
export type { VideoPlaybackProps } from './video-playback';
export { CacheBufferBar } from './CacheBufferBar';
export type { CacheBufferBarProps } from './CacheBufferBar';
export {
  mapBytesToTimeline,
  computeBufferedDurationPercent,
} from './buffer-timeline';
export type { TimeRange, KeyframeEntry } from './buffer-timeline';
export { setupWebServiceWorker, isWebServiceWorkerActive } from './web-helpers';
export type { WebServiceWorkerOptions } from './web-helpers';

// Re-export `createJSBackend` from `media-cache/react-native` for cross-platform
// symmetry — this lets users import both backend factories from a single
// package and pass them to `createReactNativeCache` as factory functions per
// platform. The same re-export exists in `./index.web.ts` so the import
// `{ createNativeBackend, createJSBackend }` works on every platform.
export { createJSBackend, JsBackend } from 'media-cache/react-native';
