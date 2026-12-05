/**
 * Higher-order component (HOC) wrappers for React Native class
 * components.
 *
 * Mirrors `media-cache/react`'s `with-media-cache` entrypoint. The
 * functional `useCachedMedia` / `useCacheDownload` / etc. hooks in
 * `media-cache/react-native` only work inside function components;
 * class components - still common in legacy RN codebases - can't
 * call hooks, so this entrypoint exposes the same five reactive
 * primitives as configurable HOCs that wrap a class component and
 * inject the resolved value as a prop.
 *
 * Each HOC is a thin function-component shell that calls the
 * corresponding RN hook and forwards the result. Behaviour
 * (lazy progress emission, per-key dispatch, throttling) is
 * identical - there's a single source of truth (the hooks).
 *
 * Cache + store are read from React context:
 *   - `<CacheProvider value={backend}>` (already exported from
 *     `media-cache/react-native`) supplies the `MediaCache`
 *   - `<StoreProvider value={store}>` (exported here) supplies the
 *     `CacheStore`
 *
 * ```tsx
 * import { Component } from "react";
 * import { Image, View } from "react-native";
 * import {
 *   CacheProvider,
 *   StoreProvider,
 *   withCachedMedia,
 *   withCacheDownload,
 *   type UseCachedMediaResult,
 *   type DownloadState,
 * } from "media-cache/react-native";
 *
 * type Props = { url: string };
 *
 * class Avatar extends Component<Props & {
 *   cachedMedia: UseCachedMediaResult;
 *   cacheDownload: DownloadState | null;
 * }> {
 *   render() {
 *     const { cachedMedia, cacheDownload } = this.props;
 *     return (
 *       <View>
 *         {cachedMedia.src && <Image source={{ uri: cachedMedia.src }} />}
 *       </View>
 *     );
 *   }
 * }
 *
 * export default withCachedMedia<Props>((p) => p.url)(
 *   withCacheDownload<Props>((p) => p.url, { everyMs: 100 })(Avatar),
 * );
 * ```
 */
import {
  Component,
  forwardRef,
  type ComponentType,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from "react";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
} from "../state-store.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import type { MediaCache } from "./choose-media-cache.js";
import {
  useCacheBackend,
  useCacheStoreContext,
  StoreProvider,
  CacheStoreContext,
} from "./context.js";
import {
  useCachedMedia,
  useCachedSrc,
  type UseCachedMediaResult,
  type UseCachedMediaOptions,
} from "./use-cached-media.js";
import {
  useCacheState,
  useCacheDownload,
  useCachedEntry,
  type UseCachedEntryOptions,
  type UseCacheDownloadOptions,
} from "./use-cache-state.js";

// Re-export so the HOC entrypoint stays a one-stop import.
export { CacheStoreContext, StoreProvider };

// ─── Helpers ─────────────────────────────────────────────────

export type ValueOrSelector<P, T> = T | ((props: P) => T);

function resolve<P, T>(arg: ValueOrSelector<P, T>, props: P): T {
  return typeof arg === "function" ? (arg as (p: P) => T)(props) : arg;
}

function displayNameOf(C: ComponentType<unknown>): string {
  return C.displayName ?? C.name ?? "Component";
}

// ─── withCacheBackend ────────────────────────────────────────

/**
 * Injects `cache: MediaCache` from the nearest
 * {@link CacheProvider}. The injected prop is the unified RN backend
 * (native or JS) - call `cache.get(url)` / `cache.put(...)` /
 * `cache.handle(...)` / `cache.on(...)` from class methods.
 *
 * `options.cache` picks one entry out of a multi-cache registry, exactly as
 * it does on the hooks and on the curried HOCs. Omit it for the `"default"`
 * entry, which is what a single-cache provider always is.
 */
export function withCacheBackend<P extends object>(
  Wrapped: ComponentType<P & { cache: MediaCache }>,
  options?: CacheBindingOptions,
): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
  const C = forwardRef<unknown, P>((props, ref) => {
    const p = props as P;
    const cache = useCacheBackend(
      options?.cache as string | MediaCache | undefined,
    );
    return <Wrapped {...p} cache={cache} ref={ref} />;
  });
  C.displayName = `withCacheBackend(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCacheStore ──────────────────────────────────────────

/**
 * Injects `store: CacheStore` from the nearest {@link StoreProvider}.
 * `options.cache` selects which backend's store to read in a multi-cache
 * registry.
 */
export function withCacheStore<P extends object>(
  Wrapped: ComponentType<P & { store: CacheStore }>,
  options?: CacheBindingOptions,
): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
  const C = forwardRef<unknown, P>((props, ref) => {
    const p = props as P;
    const store = useCacheStoreContext(options);
    return <Wrapped {...p} store={store} ref={ref} />;
  });
  C.displayName = `withCacheStore(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCacheState ──────────────────────────────────────────

/**
 * Injects `cacheState: CacheSnapshot` and re-renders when the
 * snapshot changes. Backed by {@link useCacheState} - store
 * resolved automatically from the ambient `<CacheProvider>`, or from
 * `options.cache` when the provider carries a registry.
 */
export function withCacheState<P extends object>(
  Wrapped: ComponentType<P & { cacheState: CacheSnapshot }>,
  options?: CacheBindingOptions,
): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
  const C = forwardRef<unknown, P>((props, ref) => {
    const p = props as P;
    const cacheState = useCacheState(options);
    return (
      <Wrapped {...p} cacheState={cacheState} ref={ref} />
    );
  });
  C.displayName = `withCacheState(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCachedMedia (curried) ───────────────────────────────

/**
 * HOC factory that injects `cachedMedia: UseCachedMediaResult` for
 * the URL produced by the selector. Backed by {@link useCachedMedia}
 * - the RN flavour resolves through the backend store and exposes
 * the same `{ src, version, status, error, entry, refresh, cancel }`
 * shape as the web hook.
 *
 * ```tsx
 * const Wrapped = withCachedMedia<Props>((p) => p.imageUrl)(MyImage);
 * ```
 */
export function withCachedMedia<P extends object>(
  url: ValueOrSelector<P, string | null | undefined>,
  options?: ValueOrSelector<P, UseCachedMediaOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cachedMedia: UseCachedMediaResult }>,
  ): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
    const C = forwardRef<unknown, P>((props, ref) => {
      const p = props as P;
      const u = resolve(url, p);
      const opts = options !== undefined ? resolve(options, p) : undefined;
      const cachedMedia = useCachedMedia(u, opts);
      return (
        <Wrapped {...p} cachedMedia={cachedMedia} ref={ref} />
      );
    });
    C.displayName = `withCachedMedia(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── withCachedSrc (curried) ─────────────────────────────────

/** Injects just the resolved URL as `cachedSrc: string | null`. */
export function withCachedSrc<P extends object>(
  url: ValueOrSelector<P, string | null | undefined>,
  options?: ValueOrSelector<P, UseCachedMediaOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cachedSrc: string | null }>,
  ): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
    const C = forwardRef<unknown, P>((props, ref) => {
      const p = props as P;
      const u = resolve(url, p);
      const opts = options !== undefined ? resolve(options, p) : undefined;
      const cachedSrc = useCachedSrc(u, opts);
      return (
        <Wrapped {...p} cachedSrc={cachedSrc} ref={ref} />
      );
    });
    C.displayName = `withCachedSrc(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── withCachedEntry (curried) ───────────────────────────────

/**
 * Injects `cachedEntry: StoreEntry | null` for the resolved key.
 * Auto-triggers `store.resolve()` on mount if the entry isn't
 * cached yet - same contract as {@link useCachedEntry}.
 */
export function withCachedEntry<P extends object>(
  urlOrCacheKey: ValueOrSelector<P, string | null | undefined>,
  options?: ValueOrSelector<P, UseCachedEntryOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cachedEntry: StoreEntry | null }>,
  ): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
    const C = forwardRef<unknown, P>((props, ref) => {
      const p = props as P;
      const cacheKey = resolve(urlOrCacheKey, p);
      const opts = options !== undefined ? resolve(options, p) : undefined;
      const cachedEntry = useCachedEntry(cacheKey, opts);
      return (
        <Wrapped {...p} cachedEntry={cachedEntry} ref={ref} />
      );
    });
    C.displayName = `withCachedEntry(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── withCacheDownload (curried) ─────────────────────────────

/**
 * Injects `cacheDownload: DownloadState | null` for the key
 * produced by the selector. Accepts the same throttle options as
 * {@link useCacheDownload}.
 *
 * ```tsx
 * const Wrapped = withCacheDownload<Props>(
 *   (p) => p.url,
 *   { everyMs: 100, deltaPercent: 5 },
 * )(ProgressBar);
 * ```
 */
export function withCacheDownload<P extends object>(
  cacheKey: ValueOrSelector<P, string>,
  opts?: ValueOrSelector<P, UseCacheDownloadOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cacheDownload: DownloadState | null }>,
  ): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
    const C = forwardRef<unknown, P>((props, ref) => {
      const p = props as P;
      const k = resolve(cacheKey, p);
      const o = opts !== undefined ? resolve(opts, p) : undefined;
      const cacheDownload = useCacheDownload(k, o);
      return (
        <Wrapped {...p} cacheDownload={cacheDownload} ref={ref} />
      );
    });
    C.displayName = `withCacheDownload(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── Re-exports ──────────────────────────────────────────────

export { Component };
export type { UseCachedMediaResult, UseCachedMediaOptions };
export type {
  UseCachedEntryOptions,
  UseCacheDownloadOptions,
} from "./use-cache-state.js";
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
} from "../state-store.js";
export type {
  ResolveOptions,
  SubscribeCacheKeyOptions,
} from "../state-store.js";
