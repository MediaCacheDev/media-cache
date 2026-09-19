import type {
  CacheRequestOptions,
  CachedMedia,
  Handle,
} from "../types.js";
import type { Ref, VueApi } from "./types.js";
import { isCancellation } from "../errors.js";
import type { MediaCache } from "../media-cache.js";

export interface UseCachedVideoResult {
  src: Ref<string | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  cancel: () => void;
  /** Underlying `Handle` for imperative ops / opt-in subscriptions. */
  handle: Ref<Handle | null>;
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

  const src = defaultRef<string | null>(null);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);
  const handle = defaultRef<Handle | null>(null);

  let cancelFn: (() => void) | null = null;
  let releaseFn: (() => void) | null = null;

  function doFetch(targetUrl: string) {
    if (!targetUrl) return;
    loading.value = true;
    error.value = null;

    // Revoke the previous handle's blob URL (non-SW web mode) before it is
    // replaced. No-op when src is not a blob URL.
    releaseFn?.();

    const h = cache.get(targetUrl, options);
    cancelFn = h.cancel;
    releaseFn = h.release;
    handle.value = h;

    h.then((result: CachedMedia) => {
      src.value = result.src;
      loading.value = false;
    }).catch((err: unknown) => {
      if (isCancellation(err)) return;
      error.value = err instanceof Error ? err : new Error(String(err));
      loading.value = false;
    });
  }

  doFetch(resolvedUrl);

  if (vue) {
    if (typeof url !== "string") {
      vue.watch(url, () => doFetch(url.value));
    }
    vue.onUnmounted(() => { cancelFn?.(); releaseFn?.(); });
  }

  return { src, loading, error, cancel: () => cancelFn?.(), handle };
}
