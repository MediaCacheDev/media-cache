/**
 * Native entry point for `media-cache-react-native` - the C++ engine's package.
 *
 * Every file in this package is the native implementation, under its plain
 * name. The web ones now live in the core and `./index.web.ts` forwards them
 * (§11); what is left here must stay free of platform suffixes, because a
 * consumer's `tsc` has no notion of them - left to resolve `./StreamingVideo`
 * it would happily pick a `.web` sibling and follow it into `media-cache`,
 * which a native-only app does not install.
 */

// ── Platform marker for media-cache/react-native ──────────────────
//
// `media-cache/react-native` is bundled, and a bundled package cannot ask
// `react-native` for the platform on the spot: resolving it by name at
// runtime is fatal under Metro in release builds (see
// `js/core/src/platform-tag.ts` for what Metro does with such a call).
// This package is not bundled and imports it normally, so it publishes
// `Platform.OS` to a global tag at module-init time. Any RN consumer that
// imports `NativeMediaCache` from here (the dominant pattern - you
// can't have a native cache without it) implicitly arms the detection
// path before the first `MediaCache.create` call - the core's or this
// package's, which reads nothing else (./detect-platform.ts).
//
// Web parity: `./index.web.ts` sets this same global to `"web"`
// before exporting, so detection works identically under
// `react-native-web` / Expo Web.
import { Platform } from 'react-native';
(globalThis as { __MEDIA_CACHE_PLATFORM__?: string }).__MEDIA_CACHE_PLATFORM__ =
  Platform.OS;

export * from './types';
export * from './strategies';
import { NativeMediaCache } from './native-media-cache';
export { NativeMediaCache };
export { serializeConfig, mergePrefetchOptions } from './native-media-cache';

// `MediaCache` is the interface both engines implement and, as a value, the
// `create` that picks one per platform - the same call `media-cache/react-native`
// exports, generated from it.
export { MediaCache } from './choose-media-cache';
export type {
  MediaCachePlatform,
  MediaCachePlatforms,
  MediaCacheSpec,
  MediaCacheFrom,
  Built,
  NoExtraKeys,
} from './choose-media-cache';
export type {
  BackendCacheEvent,
  BackendCachedMedia,
  BackendCompositeEntry,
  BackendCompositeMemberInfo,
  BackendEventType,
  BackendGetOptions,
  BackendHandle,
  BackendHandleControls,
  BackendHandleState,
  BackendHandleStatus,
  BackendLog,
  BackendMemberKind,
  BackendPrefetchItem,
  BackendProgressEvent,
  BackendPutOptions,
  BackendStreamHandle,
  BackendStreamOptions,
  BackendSubscribeOptions,
  BackendVideoMemberStore,
  BackendVideoMemberStoreConfig,
  BackendWarmVideoSectionOptions,
} from './backend-contract';
export { LOG_LEVELS } from './log-vocabulary';
export { Handle } from './Handle';
export type { HandleState, HandleStatus, SubscribeOptions } from './Handle';

// The provider the components read. Shipping it here means a native-only app
// can mount one without `media-cache` - and because the context object is
// shared through a global (see ./backend-context.ts), an app that has both
// packages can mount either and both packages' components will see it. The
// hooks that read this same provider are the core's, and stay there.
export { CacheProvider, CacheBackendContext, resolveBackend } from './backend-context';
export type { CacheBackendProviderValue } from './backend-context';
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
export type { TimelineRange, KeyframeEntry } from './buffer-timeline';
// Inert on a device; `./index.web.ts` exports the core's real one under these
// same names so an app mounts the provider unconditionally.
export { AdaptiveLibsProvider, useAdaptiveLibs } from './adaptive-libs.native';
export type { AdaptiveLibs } from './adaptive-libs.native';

// `JsMediaCache` is NOT re-exported here. This package is the C++ core's
// package; the JS engine lives in `media-cache/react-native` and an app that
// wants it imports it from there. Re-exporting it made `media-cache` a hard
// dependency of every native build - including the ones that never run a line
// of it.
//
//   import { MediaCache, NativeMediaCache } from 'media-cache-react-native';
//   import { JsMediaCache } from 'media-cache/react-native';
