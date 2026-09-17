/**
 * Angular binding for MediaCache.
 *
 * Provides a framework-agnostic service wrapper, injection token,
 * and provider factory. Does NOT depend on @angular/core at compile time -
 * uses plain TypeScript with documented Angular patterns.
 *
 * The consumer provides the Angular DI wiring; this module provides
 * the logic and types.
 */

export { CacheObservable } from "./observable.js";
export { MediaCacheService, MEDIA_CACHE_TOKEN } from "./service.js";
export { provideMediaCache } from "./provider.js";
import "./video.js";

export { createMediaCache } from "../media-cache.js";

export type { Observer, Subscription } from "./observable.js";
export type { VideoStreamOptions, VideoStreamState, VideoStreamHandle } from "./video.js";
export type {
  MediaCache,
  MediaCacheConfig,
  CacheRequestOptions,
  CachedMedia,
  CacheEvent,
  CacheEventType,
  CacheStats,
  DownloadHandle,
} from "../types.js";
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeKeyOptions,
} from "../state-store.js";
export type { VideoSessionPhase } from "../video/mse-session.js";
