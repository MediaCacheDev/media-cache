import type { MediaCache, CacheRequestOptions, CacheResult } from "../types.js";
import type { Ref, VueApi } from "./types.js";

export interface UseCachedMediaResult {
  uri: Ref<string | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  progress: Ref<number>;
  status: Ref<"idle" | "downloading" | "cached" | "error">;
  cancel: () => void;
}

/**
 * Vue 3 composable that resolves a URL through MediaCache.
 *
 * ```vue
 * <script setup>
 * import { useCachedMedia } from "media-cache/vue"
 * const { uri, loading } = useCachedMedia(cache, "https://cdn.example.com/hero.jpg")
 * </script>
 * ```
 */
export function useCachedMedia(
  cache: MediaCache,
  url: string | Ref<string>,
  options?: CacheRequestOptions,
  vue?: VueApi
): UseCachedMediaResult {
  const resolvedUrl = typeof url === "string" ? url : url.value;
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const uri = defaultRef<string | null>(null);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);
  const progress = defaultRef(0);
  const status = defaultRef<"idle" | "downloading" | "cached" | "error">("idle");

  let cancelFn: (() => void) | null = null;

  function doFetch(targetUrl: string) {
    if (!targetUrl) return;

    loading.value = true;
    status.value = "downloading";
    error.value = null;

    const handle = cache.get(targetUrl, options);
    cancelFn = handle.cancel;

    handle
      .then((result: CacheResult) => {
        uri.value = result.uri;
        status.value = "cached";
        loading.value = false;
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        error.value = err instanceof Error ? err : new Error(String(err));
        status.value = "error";
        loading.value = false;
      });
  }

  doFetch(resolvedUrl);

  if (vue && typeof url !== "string") {
    vue.watch(url, () => doFetch(url.value));
    vue.onUnmounted(() => cancelFn?.());
  }

  return {
    uri,
    loading,
    error,
    progress,
    status,
    cancel: () => cancelFn?.(),
  };
}
