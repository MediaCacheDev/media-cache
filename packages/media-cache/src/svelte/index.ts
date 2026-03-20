import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
} from "../types.js";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";

export { createMediaCache } from "../media-cache.js";

interface Readable<T> {
  subscribe(run: (value: T) => void): () => void;
}

export interface CachedMediaState {
  uri: string | null;
  loading: boolean;
  error: Error | null;
  progress: number;
  status: "idle" | "downloading" | "cached" | "error";
}

/**
 * Svelte readable store that resolves a URL through MediaCache.
 *
 * ```svelte
 * <script>
 *   import { createCachedMediaStore } from "media-cache/svelte"
 *   const media = createCachedMediaStore(cache, url)
 * </script>
 * {#if $media.loading}
 *   <div>Loading...</div>
 * {:else}
 *   <img src={$media.uri} alt="" />
 * {/if}
 * ```
 */
export function createCachedMediaStore(
  cache: MediaCache,
  url: string,
  options?: CacheRequestOptions
): Readable<CachedMediaState> {
  const subscribers = new Set<(value: CachedMediaState) => void>();
  let state: CachedMediaState = {
    uri: null,
    loading: true,
    error: null,
    progress: 0,
    status: "downloading",
  };
  let cancelFn: (() => void) | null = null;

  function notify() {
    for (const fn of subscribers) fn(state);
  }

  const handle = cache.get(url, options);
  cancelFn = handle.cancel;

  handle
    .then((result: CacheResult) => {
      state = { ...state, uri: result.uri, loading: false, status: "cached" };
      notify();
    })
    .catch((err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") return;
      state = {
        ...state,
        loading: false,
        status: "error",
        error: err instanceof Error ? err : new Error(String(err)),
      };
      notify();
    });

  return {
    subscribe(run: (value: CachedMediaState) => void): () => void {
      subscribers.add(run);
      run(state);
      return () => {
        subscribers.delete(run);
        if (subscribers.size === 0) cancelFn?.();
      };
    },
  };
}

/**
 * Svelte readable store for CacheSnapshot state.
 */
export function createCacheStateStore(
  store: CacheStore
): Readable<CacheSnapshot> {
  return {
    subscribe(run: (value: CacheSnapshot) => void): () => void {
      run(store.getSnapshot());
      return store.subscribe(() => {
        run(store.getSnapshot());
      });
    },
  };
}

/**
 * Svelte action for cached image src.
 *
 * ```svelte
 * <img use:cachedSrc={url} alt="" />
 * ```
 */
export function cachedSrc(
  node: HTMLImageElement,
  params: { cache: MediaCache; url: string; options?: CacheRequestOptions }
): { destroy: () => void; update?: (params: any) => void } {
  let cancelFn: (() => void) | null = null;

  function load(url: string) {
    cancelFn?.();
    const handle = params.cache.get(url, params.options);
    cancelFn = handle.cancel;
    handle.then((result: CacheResult) => {
      node.src = result.uri;
    }).catch(() => {});
  }

  load(params.url);

  return {
    update(newParams: typeof params) {
      if (newParams.url !== params.url) {
        params = newParams;
        load(newParams.url);
      }
    },
    destroy() {
      cancelFn?.();
    },
  };
}

export type { MediaCache, CacheRequestOptions, CacheSnapshot, DownloadState };
