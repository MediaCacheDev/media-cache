import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
} from "../types.js";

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
