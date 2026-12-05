/**
 * Higher-order component (HOC) wrappers for class components.
 *
 * The functional `useCachedMedia` / `useCacheDownload` / etc. hooks
 * in `media-cache/react` only work inside function components. Class
 * components - still common in legacy codebases - can't call hooks,
 * so this entrypoint exposes the same five reactive primitives as
 * configurable HOCs that wrap a class component and inject the
 * resolved value as a prop.
 *
 * Each HOC is implemented as a thin function-component shell that
 * calls the corresponding hook and forwards the result. Behaviour
 * (lazy progress emission, per-key dispatch, throttling) is identical
 * - there's a single source of truth (the hooks).
 *
 * ```tsx
 * import { withCachedMedia, withCacheDownload } from "media-cache/react";
 *
 * type Props = { url: string };
 *
 * class Avatar extends React.Component<Props & {
 *   cachedMedia: UseCachedMediaResult;
 *   cacheDownload: DownloadState | null;
 * }> {
 *   render() {
 *     const { cachedMedia, cacheDownload } = this.props;
 *     return (
 *       <>
 *         <img src={cachedMedia.src ?? undefined} />
 *         {cacheDownload?.status === "downloading" && <Spinner />}
 *       </>
 *     );
 *   }
 * }
 *
 * export default withCachedMedia<Props>((p) => p.url)(
 *   withCacheDownload<Props>((p) => p.url)(Avatar),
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
import type { CacheBindingOptions } from "../cache-registry.js";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeCacheKeyOptions,
} from "../state-store.js";
import {
  useMediaCacheContext,
  useCacheStoreContext,
  CacheStoreContext,
  StoreProvider,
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
import type { MediaCache } from "../media-cache.js";

// Re-export so the HOC entrypoint stays a one-stop import.
export { CacheStoreContext, StoreProvider };

// ─── Helpers ─────────────────────────────────────────────────

/**
 * Argument shape used by the per-item HOCs - accept a static value or
 * a selector function `(props) => value`. Keeps the call site terse
 * for the static case while still letting class-component props flow
 * into key / URL resolution.
 */
export type ValueOrSelector<P, T> = T | ((props: P) => T);

function resolve<P, T>(arg: ValueOrSelector<P, T>, props: P): T {
  return typeof arg === "function" ? (arg as (p: P) => T)(props) : arg;
}

function displayNameOf(C: ComponentType<unknown>): string {
  return C.displayName ?? C.name ?? "Component";
}

// ─── withMediaCache ──────────────────────────────────────────

/**
 * Injects `cache: MediaCache` from the nearest {@link CacheProvider}.
 *
 * ```tsx
 * class Avatar extends React.Component<Props & { cache: MediaCache }> {
 *   componentDidMount() { this.props.cache.get(this.props.url); }
 *   render() { ... }
 * }
 * export default withMediaCache(Avatar);
 * ```
 *
 * `options.cache` picks one entry out of a multi-cache registry, exactly as
 * it does on the hooks and on the curried HOCs. Omit it for the `"default"`
 * entry, which is what a single-cache provider always is.
 */
export function withMediaCache<P extends object>(
  Wrapped: ComponentType<P & { cache: MediaCache }>,
  options?: CacheBindingOptions,
): ForwardRefExoticComponent<PropsWithoutRef<P> & RefAttributes<unknown>> {
  const C = forwardRef<unknown, P>((props, ref) => {
    const p = props as P;
    const cache = useMediaCacheContext(options?.cache);
    return <Wrapped {...p} cache={cache} ref={ref} />;
  });
  C.displayName = `withMediaCache(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCacheStore ──────────────────────────────────────────

/**
 * Injects `store: CacheStore` from the nearest {@link StoreProvider}.
 * `options.cache` selects which cache's store to read in a multi-cache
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
 * Injects `cacheState: CacheSnapshot` and re-renders when it
 * changes. Backed by {@link useCacheState} - resolves the store
 * automatically from the ambient {@link CacheProvider}, or from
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
 * HOC factory that returns a wrapper which injects
 * `cachedMedia: UseCachedMediaResult` for the URL produced by the
 * selector. Backed by {@link useCachedMedia}.
 *
 * ```tsx
 * const Wrapped = withCachedMedia<Props>((p) => p.imageUrl)(MyComponent);
 * ```
 *
 * The selector (or static URL) and options are evaluated on every
 * render so they can react to prop changes - same lifecycle as
 * `useCachedMedia(url, options)`.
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

/**
 * Convenience HOC factory that injects just the resolved URL as
 * `cachedSrc: string | null`. Saves a destructure when you only
 * need the URL.
 */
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
 * HOC factory that injects `cachedEntry: StoreEntry | null` for the
 * key produced by the selector. Auto-triggers `store.resolve()` if
 * the entry isn't cached yet - same contract as
 * {@link useCachedEntry}.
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
 * HOC factory that injects `cacheDownload: DownloadState | null` for
 * the key produced by the selector. Backed by
 * {@link useCacheDownload} - accepts the same throttle options
 * as the underlying hook.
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

// Make the HOC entrypoint a one-stop import for class-component
// users - they don't need to also reach into `media-cache/react` for
// the underlying hook return types they'll annotate their props with.
export { Component };
export type { UseCachedMediaResult };
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeCacheKeyOptions,
};
