/**
 * Higher-order component (HOC) wrappers for Preact class components.
 *
 * Mirrors `media-cache/react`'s `with-media-cache` entrypoint —
 * exposes the same five reactive primitives (cache, store, snapshot,
 * cached media, cached entry, cached download) as configurable HOCs
 * that wrap a class component and inject the resolved value as a
 * prop. Backed by the same underlying Preact hooks; behavioural
 * parity (lazy progress emission, per-key dispatch, throttling) is
 * automatic.
 *
 * This entrypoint imports `preact` and `preact/hooks` directly — it
 * is opt-in (only loaded when explicitly imported), so consumers of
 * the existing hooks-only `media-cache/preact` surface still don't
 * pull preact/hooks in at module load.
 *
 * ```tsx
 * import { Component, h } from "preact";
 * import { withCachedMedia, MediaCacheProvider, StoreProvider }
 *   from "media-cache/preact/with";
 *
 * type Props = { url: string };
 *
 * class Avatar extends Component<Props & {
 *   cachedMedia: UseCachedMediaResult;
 * }> {
 *   render() {
 *     return <img src={this.props.cachedMedia.src ?? undefined} />;
 *   }
 * }
 *
 * export default withCachedMedia<Props>((p) => p.url)(Avatar);
 * ```
 */
import {
  Component,
  createContext,
  h,
  type ComponentType,
  type FunctionComponent,
} from "preact";
import {
  useContext,
  useMemo,
  useState as useStateHook,
  useEffect as useEffectHook,
  useCallback as useCallbackHook,
  useRef as useRefHook,
} from "preact/hooks";
import type { MediaCache, CacheRequestOptions } from "../types.js";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeKeyOptions,
} from "../state-store.js";
import {
  type CacheBindingOptions,
  type CacheName,
  type CacheProviderValue,
  getOrCreateDefaultStore,
  resolveCache,
} from "../cache-registry.js";
import {
  useCachedMedia,
  useCachedSrc,
  type UseCachedMediaResult,
} from "./use-cached-media.js";
import {
  useCacheState,
  useCacheDownload,
  useCachedEntry,
} from "./use-cache-state.js";
import type { PreactHooks } from "./types.js";

// Bind the runtime hooks once for this entrypoint. Existing
// Preact-binding hooks accept a `PreactHooks` blob so they can
// be used in non-hook contexts (SSR, tests); HOCs always run inside
// a function-component shell, so we eagerly bind here.
const HOOKS: PreactHooks = {
  useState: useStateHook,
  useEffect: useEffectHook,
  useRef: useRefHook,
  useCallback: useCallbackHook,
};

// ─── Contexts ────────────────────────────────────────────────

/**
 * Preact context that supplies one or more {@link MediaCache}
 * instances to descendants. Two valid `value` shapes:
 *
 *   - **Single cache** — `<MediaCacheProvider value={cache}>`. The
 *     ambient cache is used by every hook with no extra ceremony.
 *   - **Named registry** — `<MediaCacheProvider value={{ default,
 *     thumbs, videos }}>`. HOCs (and hooks that accept a
 *     `cache: name` binding option) pick by name; an unnamed lookup
 *     falls back to the `"default"` key.
 */
export const MediaCacheContext = createContext<CacheProviderValue | null>(null);
export const MediaCacheProvider = MediaCacheContext.Provider;

/**
 * Optional override for the default per-cache {@link CacheStore}
 * singleton. Most apps never use it — the bare hooks and HOCs fall
 * back to a lazy default store derived from the cache. Wrap a
 * subtree to inject a mock for tests, an SSR-pre-populated
 * snapshot, or a derived projection.
 */
export const CacheStoreContext = createContext<CacheStore | null>(null);
export const StoreProvider = CacheStoreContext.Provider;

/**
 * Returns the {@link MediaCache} from the nearest
 * {@link MediaCacheProvider}. Pass a name (or an explicit
 * `MediaCache` instance) to pick from a registry.
 */
export function useMediaCacheContext(
  selector?: CacheName | string | MediaCache,
): MediaCache {
  const provider = useContext(MediaCacheContext);
  if (!provider) {
    throw new Error(
      "[MediaCache] No MediaCacheProvider found. " +
        "Wrap your component tree with <MediaCacheProvider value={cache}>.",
    );
  }
  return resolveCache(provider, selector);
}

function useResolvedCache(options?: CacheBindingOptions): MediaCache {
  return useMediaCacheContext(options?.cache);
}

/**
 * Resolve the active {@link CacheStore} for a hook call. Lookup
 * priority: explicit `<StoreProvider>` override → lazy per-cache
 * default singleton.
 */
export function useCacheStoreContext(
  options?: CacheBindingOptions,
): CacheStore {
  const explicit = useContext(CacheStoreContext);
  const cache = useResolvedCache(options);
  return useMemo(
    () => explicit ?? getOrCreateDefaultStore(cache),
    [explicit, cache],
  );
}

// ─── Helpers ─────────────────────────────────────────────────

type ValueOrSelector<P, T> = T | ((props: P) => T);

function resolve<P, T>(arg: ValueOrSelector<P, T>, props: P): T {
  return typeof arg === "function" ? (arg as (p: P) => T)(props) : arg;
}

function displayNameOf(C: ComponentType<unknown>): string {
  return C.displayName ?? (C as { name?: string }).name ?? "Component";
}

// ─── withMediaCache ──────────────────────────────────────────

/** Injects `cache: MediaCache` from the nearest {@link MediaCacheProvider}. */
export function withMediaCache<P extends object>(
  Wrapped: ComponentType<P & { cache: MediaCache }>,
): FunctionComponent<P> {
  const C: FunctionComponent<P> = (props) => {
    const cache = useMediaCacheContext();
    return h(
      Wrapped as ComponentType<unknown>,
      { ...props, cache } as unknown as P & { cache: MediaCache },
    );
  };
  C.displayName = `withMediaCache(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCacheStore ──────────────────────────────────────────

/**
 * Injects `store: CacheStore` resolved from the ambient cache.
 * Picks up an explicit `<StoreProvider>` override if mounted;
 * otherwise falls back to the lazy default store for the cache
 * provided by `<MediaCacheProvider>`.
 */
export function withCacheStore<P extends object>(
  Wrapped: ComponentType<P & { store: CacheStore }>,
): FunctionComponent<P> {
  const C: FunctionComponent<P> = (props) => {
    const store = useCacheStoreContext();
    return h(
      Wrapped as ComponentType<unknown>,
      { ...props, store } as unknown as P & { store: CacheStore },
    );
  };
  C.displayName = `withCacheStore(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCacheState ──────────────────────────────────────────

/** Injects `cacheState: CacheSnapshot` and re-renders on changes. */
export function withCacheState<P extends object>(
  Wrapped: ComponentType<P & { cacheState: CacheSnapshot }>,
): FunctionComponent<P> {
  const C: FunctionComponent<P> = (props) => {
    const cache = useMediaCacheContext();
    const cacheState = useCacheState(cache, HOOKS);
    return h(
      Wrapped as ComponentType<unknown>,
      { ...props, cacheState } as unknown as P & {
        cacheState: CacheSnapshot;
      },
    );
  };
  C.displayName = `withCacheState(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
  return C;
}

// ─── withCachedMedia (curried) ───────────────────────────────

/**
 * HOC factory that injects `cachedMedia: UseCachedMediaResult` for
 * the URL produced by the selector. Backed by {@link useCachedMedia}.
 */
export function withCachedMedia<P extends object>(
  url: ValueOrSelector<P, string | null | undefined>,
  options?: ValueOrSelector<P, CacheRequestOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cachedMedia: UseCachedMediaResult }>,
  ): FunctionComponent<P> {
    const C: FunctionComponent<P> = (props) => {
      const cache = useMediaCacheContext();
      const u = resolve(url, props);
      const opts = options !== undefined ? resolve(options, props) : undefined;
      const cachedMedia = useCachedMedia(cache, u, opts, HOOKS);
      return h(
        Wrapped as ComponentType<unknown>,
        { ...props, cachedMedia } as unknown as P & {
          cachedMedia: UseCachedMediaResult;
        },
      );
    };
    C.displayName = `withCachedMedia(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── withCachedSrc (curried) ─────────────────────────────────

/** Injects just the resolved URL as `cachedSrc: string | null`. */
export function withCachedSrc<P extends object>(
  url: ValueOrSelector<P, string | null | undefined>,
  options?: ValueOrSelector<P, CacheRequestOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cachedSrc: string | null }>,
  ): FunctionComponent<P> {
    const C: FunctionComponent<P> = (props) => {
      const cache = useMediaCacheContext();
      const u = resolve(url, props);
      const opts = options !== undefined ? resolve(options, props) : undefined;
      const cachedSrc = useCachedSrc(cache, u, opts, HOOKS);
      return h(
        Wrapped as ComponentType<unknown>,
        { ...props, cachedSrc } as unknown as P & {
          cachedSrc: string | null;
        },
      );
    };
    C.displayName = `withCachedSrc(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── withCachedEntry (curried) ───────────────────────────────

/** Injects `cachedEntry: StoreEntry | null` for the resolved key. */
export function withCachedEntry<P extends object>(
  urlOrKey: ValueOrSelector<P, string | null | undefined>,
  options?: ValueOrSelector<P, ResolveOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cachedEntry: StoreEntry | null }>,
  ): FunctionComponent<P> {
    const C: FunctionComponent<P> = (props) => {
      const cache = useMediaCacheContext();
      const key = resolve(urlOrKey, props);
      const opts = options !== undefined ? resolve(options, props) : undefined;
      const cachedEntry = useCachedEntry(cache, key, opts, HOOKS);
      return h(
        Wrapped as ComponentType<unknown>,
        { ...props, cachedEntry } as unknown as P & {
          cachedEntry: StoreEntry | null;
        },
      );
    };
    C.displayName = `withCachedEntry(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── withCacheDownload (curried) ─────────────────────────────

/**
 * Injects `cacheDownload: DownloadState | null`. Accepts the same
 * {@link SubscribeKeyOptions} as {@link useCacheDownload} for
 * re-render coalescing.
 */
export function withCacheDownload<P extends object>(
  key: ValueOrSelector<P, string>,
  opts?: ValueOrSelector<P, SubscribeKeyOptions | undefined>,
) {
  return function wrap(
    Wrapped: ComponentType<P & { cacheDownload: DownloadState | null }>,
  ): FunctionComponent<P> {
    const C: FunctionComponent<P> = (props) => {
      const cache = useMediaCacheContext();
      const k = resolve(key, props);
      const o = opts !== undefined ? resolve(opts, props) : undefined;
      const cacheDownload = useCacheDownload(cache, k, o, HOOKS);
      return h(
        Wrapped as ComponentType<unknown>,
        { ...props, cacheDownload } as unknown as P & {
          cacheDownload: DownloadState | null;
        },
      );
    };
    C.displayName = `withCacheDownload(${displayNameOf(Wrapped as ComponentType<unknown>)})`;
    return C;
  };
}

// ─── Re-exports ──────────────────────────────────────────────

export { Component };
export type { UseCachedMediaResult };
export type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
  SubscribeKeyOptions,
};
