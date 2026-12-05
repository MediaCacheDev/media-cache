/**
 * Preact bindings for MediaCache.
 *
 * Uses Preact's hooks API (same shape as React hooks).
 * The implementation mirrors media-cache/react but imports from "preact/hooks".
 *
 * Since Preact hooks are API-compatible with React hooks, this module
 * re-implements the bindings using the same patterns.
 */

export { useCachedMedia, useCachedSrc } from "./use-cached-media.js";
export { useCacheState, useCacheDownload, useCachedEntry } from "./use-cache-state.js";
export { useCachedVideo } from "./use-cached-video.js";
export { useVideoStream } from "./use-video-stream.js";
export {
  CachedImage,
  CachedVideo,
  StreamingVideo,
  CacheBufferBar,
} from "./components.js";
export { MediaCache } from "../media-cache.js";
export {
  MediaCacheContext,
  MediaCacheProvider,
  CacheStoreContext,
  StoreProvider,
  withMediaCache,
  withCacheStore,
  withCacheState,
  withCachedMedia,
  withCachedSrc,
  withCachedEntry,
  withCacheDownload,
} from "./with-media-cache.js";
export type { ValueOrSelector } from "./with-media-cache.js";

export type { PreactHooks } from "./types.js";
export type { CachedMediaStatus, UseCachedMediaResult } from "./use-cached-media.js";
export type {
  CacheRegistry,
  CacheName,
  CacheProviderValue,
  CacheBindingOptions,
} from "../cache-registry.js";
export type { UseCachedVideoResult } from "./use-cached-video.js";
export type { VideoStreamOptions, VideoStreamState, UseVideoStreamResult } from "./use-video-stream.js";
export type {
  CachedImageProps,
  CachedVideoProps,
  StreamingVideoProps,
  CacheBufferBarProps,
  TimelineRange,
} from "./components.js";
export type { CacheRequestOptions, CachedMedia } from "../types.js";
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeCacheKeyOptions,
} from "../state-store.js";
