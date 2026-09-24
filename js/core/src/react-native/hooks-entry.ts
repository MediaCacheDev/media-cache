/**
 * `media-cache/react-native/hooks` - the reactive layer, without an engine.
 *
 * Everything here works against the `MediaCache` interface, which both
 * engines implement, so an app running the C++ engine through
 * `media-cache-react-native` can mount a provider, subscribe to cache state and
 * draw a buffer bar without also bundling the JavaScript engine it will never
 * call.
 *
 * That distinction has to be enforced by the entry rather than by intent:
 * Metro does not tree-shake, so importing one name from `media-cache/react-native`
 * brings the whole graph, and `createJSBackend` puts the core `MediaCache` class in it
 * (§15.5 - 226 KB against the 18 KB an app in this position uses). Nothing here
 * may import `./js-media-cache.js`, `./factory.js`, `./storage/*`,
 * `./use-player-adapter.js` or the video components; `dist-graph.test.ts`
 * checks the built bundle rather than trusting this comment.
 *
 * Every name below is also exported from `media-cache/react-native`, and both
 * entries share one chunk per module, so the store and the context are the same
 * objects whichever path an app imports them by. See
 * docs/react-native-core-peer-dependency.md §15.7.
 */

// App setup. `MediaCache.create` picks a cache per platform and is engine-free
// itself - it imports the interface, not an implementation - so an app can do
// its whole startup from here and reach for `NativeMediaCache` from
// `media-cache-react-native`. A `web:` factory calls `JsMediaCache.create`,
// which comes from `media-cache/react-native` and brings the engine, as it
// should: on web the engine is what runs. `createReactNativeCache` is the
// deprecated spelling of the same thing.
export { MediaCache } from "./choose-media-cache.js";
export type {
  MediaCachePlatform,
  MediaCachePlatforms,
  MediaCacheSpec,
  MediaCacheFrom,
} from "./choose-media-cache.js";
export { createReactNativeCache } from "./factory.js";
export type {
  ReactNativeCacheConfig,
  ReactNativeCacheEntry,
  BackendSpec,
} from "./factory.js";
export { detectPlatform, detectPlatformAsync } from "./platform-storage.js";

// Provider, store lookup and the shared context.
export {
  CacheProvider,
  StoreProvider,
  useCacheBackend,
  useCacheStoreContext,
  getOrCreateDefaultBackendStore,
  CacheBackendContext,
  CacheStoreContext,
} from "./context.js";
export type { CacheBackendProviderValue } from "./context.js";
export { createBackendCacheStore } from "./backend-store.js";

// Hooks. `usePlayerAdapter` is absent by design - it takes the JS engine's cache,
// so it is that engine's, and importing it here would drag the engine in.
export { useCachedVideo, useBackendEvents } from "./hooks.js";
export type { UseCachedVideoResult, BackendGetHandle } from "./hooks.js";
export { useCacheState, useCacheDownload, useCachedEntry } from "./use-cache-state.js";
export type {
  UseCacheDownloadOptions,
  UseCachedEntryOptions,
} from "./use-cache-state.js";
export { useCachedMedia, useCachedSrc } from "./use-cached-media.js";
export type {
  UseCachedMediaResult,
  UseCachedMediaOptions,
} from "./use-cached-media.js";

// Class-component wrappers over the same surface.
export {
  withCacheBackend,
  withCacheStore,
  withCacheState,
  withCachedMedia,
  withCachedSrc,
  withCachedEntry,
  withCacheDownload,
} from "./with-media-cache.js";

// Redux / Zustand / MobX bindings. They operate on the generic `CacheStore`
// and import nothing but types, so they belong to neither engine.
export {
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  mediaCacheReducer,
  REDUX_ACTION_TYPES,
} from "../state-adapters.js";
export type { ReduxAction, ReduxActionLike } from "../state-adapters.js";

// Cached-range bar and the byte→timeline mapping.
export { CacheBufferBar } from "./CacheBufferBar.js";
export type { CacheBufferBarProps } from "./CacheBufferBar.js";
export {
  mapBytesToTimeline,
  computeBufferedDurationPercent,
} from "./buffer-timeline.js";
export type { TimelineRange, KeyframeEntry } from "./buffer-timeline.js";

// The JSI fast path is the C++ engine's, and free to a native app.
export { getBoundIndex, isJSIIndexInstalled } from "./jsi-index.js";
export type { BoundIndex, IndexHostObject } from "./jsi-index.js";

export { createMemoryPressureHandler } from "./memory-pressure.js";
export type { MemoryPressureHandler } from "./memory-pressure.js";

// Types only - no runtime weight, and the hooks' signatures need them.
export type {
  BackendGetOptions,
  BackendPrefetchItem,
  BackendPutOptions,
  BackendProgressEvent,
  BackendCachedMedia,
  BackendCacheStats,
  BackendCacheMetrics,
  BackendCacheEntry,
  BackendCacheEvent,
  BackendEventType,
  BackendVideoSource,
  BackendByteRange,
} from "./backend.js";
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SignedUrlResult,
  SignedUrlResolver,
  SubscribeKeyOptions,
} from "../state-store.js";
export type {
  CacheRegistry,
  CacheName,
  CacheBindingOptions,
} from "../cache-registry.js";
export type { MemoryPressureLevel } from "./types.js";
