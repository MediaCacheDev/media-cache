import type { MediaCache, CacheRequestOptions, CachedMedia } from "../types.js";
import type { Ref, VueApi } from "./types.js";

export interface UseCachedVideoResult {
  streamUri: Ref<string | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  cancel: () => void;
}

/**
 * Vue 3 composable for simple cached video playback (download-then-play).
 *
 * Downloads the full file via `cache.get()` and returns a local blob URI.
 * For MSE-based stream-while-caching, use `useVideoStream` instead.
 */
export function useCachedVideo(
  cache: MediaCache,
  url: string | Ref<string>,
  options?: CacheRequestOptions,
  vue?: VueApi
): UseCachedVideoResult {
  const resolvedUrl = typeof url === "string" ? url : url.value;
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const streamUri = defaultRef<string | null>(null);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);

  let cancelFn: (() => void) | null = null;

  function doFetch(targetUrl: string) {
    if (!targetUrl) return;
    loading.value = true;
    error.value = null;

    const handle = cache.get(targetUrl, options);
    cancelFn = handle.cancel;

    handle
      .then((result: CachedMedia) => {
        streamUri.value = result.src;
        loading.value = false;
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        error.value = err instanceof Error ? err : new Error(String(err));
        loading.value = false;
      });
  }

  doFetch(resolvedUrl);

  if (vue && typeof url !== "string") {
    vue.watch(url, () => doFetch(url.value));
    vue.onUnmounted(() => cancelFn?.());
  }

  return { streamUri, loading, error, cancel: () => cancelFn?.() };
}
