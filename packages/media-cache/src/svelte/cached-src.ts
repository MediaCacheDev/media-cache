import type {
  MediaCache,
  CacheRequestOptions,
} from "../types.js";

/**
 * Svelte action for cached image src.
 *
 * With SW active, sets src to the original URL immediately (SW serves it).
 * Without SW, sets src once the data is cached.
 *
 * ```svelte
 * <img use:cachedSrc={url} alt="" />
 * ```
 */
export function cachedSrc(
  node: HTMLImageElement,
  params: { cache: MediaCache; url: string; options?: CacheRequestOptions }
): { destroy: () => void; update?: (params: any) => void } {
  let unsubFn: (() => void) | null = null;
  let cancelFn: (() => void) | null = null;

  function load(url: string) {
    unsubFn?.();
    cancelFn?.();

    const handle = params.cache.get(url, params.options);
    cancelFn = () => handle.cancel();

    if (handle.uri) {
      node.src = handle.uri;
    }

    unsubFn = handle.onChange((s) => {
      if (s.uri) node.src = s.uri;
    });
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
      unsubFn?.();
      cancelFn?.();
    },
  };
}
