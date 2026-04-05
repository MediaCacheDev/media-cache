import type { MediaCache, CacheRequestOptions, CacheResult, HandleStatus } from "../types.js";
import type { Ref, VueApi } from "./types.js";

export interface UseCachedMediaResult {
  uri: Ref<string | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  progress: Ref<number>;
  status: Ref<HandleStatus | "idle">;
  cancel: () => void;
}

/**
 * Vue 3 composable that resolves a URL through MediaCache.
 *
 * With SW active, `uri` is set to the original URL immediately.
 * Without SW, `uri` is set once the data is cached.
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
  const status = defaultRef<HandleStatus | "idle">("idle");

  let cancelFn: (() => void) | null = null;
  let unsubFn: (() => void) | null = null;

  function doFetch(targetUrl: string) {
    if (!targetUrl) return;

    unsubFn?.();
    cancelFn?.();

    const handle = cache.get(targetUrl, options);
    cancelFn = () => handle.cancel();

    uri.value = handle.uri;
    loading.value = handle.loading;
    status.value = handle.status;

    unsubFn = handle.onChange((s) => {
      uri.value = s.uri;
      loading.value = s.loading;
      status.value = s.status;
      error.value = s.error;
    });
  }

  doFetch(resolvedUrl);

  if (vue && typeof url !== "string") {
    vue.watch(url, () => doFetch(url.value));
    vue.onUnmounted(() => { unsubFn?.(); cancelFn?.(); });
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
