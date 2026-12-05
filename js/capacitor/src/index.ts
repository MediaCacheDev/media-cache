/**
 * Entry point for the Capacitor binding.
 *
 * ```ts
 * import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';
 *
 * const cache = await MediaCache.create({
 *   ios:     () => NativeMediaCache.create({ maxSizeBytes: 512 * 1024 * 1024 }),
 *   android: () => NativeMediaCache.create({ maxSizeBytes: 512 * 1024 * 1024 }),
 *   web:     () => JsMediaCache.create({ maxSizeBytes: 512 * 1024 * 1024 }),
 * });
 * const media = await cache.get('https://cdn.example.com/clip.mp4');
 * const off = cache.on('downloadCompleted', (event) => console.log(event.key));
 * await cache.destroy();
 * ```
 *
 * Either engine runs on any device: the native one through the plugin, the JS
 * one inside the WebView. Only the web entry is fixed, to `JsMediaCache`.
 */
import './media-cache-player';

export * from './definitions';
export * from './strategies';
export {
  MediaCache,
  chooseMediaCache,
  type MediaCachePlatform,
  type MediaCachePlatforms,
  type MediaCacheSpec,
  type MediaCacheFrom,
  type Built,
  type NoExtraKeys,
} from './media-cache';
export type {
  CompositeEntry,
  StreamHandle,
  VideoMemberStore,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
} from './contract';
export { NativeMediaCache, type NativeStreamHandle, type NativeMediaCacheInit } from './native-media-cache';
export { JsMediaCache, type JsMediaCacheConfig } from './js-media-cache';
export { Handle } from './Handle';
export { mergePrefetchOptions } from './prefetch';
export { attachBodyMethods } from './attach-body-methods';
export { MediaCachePlayerElement } from './media-cache-player';
export {
  watchMedia,
  stampUri,
  deriveVersion,
  type CachedMediaState,
  type CachedMediaStatus,
  type MediaWatcher,
} from './use-cached-media';
export { setAdaptiveLibs, type AdaptiveLibs } from './adaptive-libs';
export type { PlayerHost } from './player-session';
export { LOG_LEVELS } from './log-vocabulary';
