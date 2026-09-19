import type { CacheRequestOptions, CachedMedia, HandleStatus } from "../types.js";
import type { Ref, VueApi } from "./types.js";
import type { MediaCache } from "../media-cache.js";

export interface UseCachedMediaResult {
  /**
   * Usable URL ref. With SW: the original URL immediately. Without SW: a
   * `blob:` URL once the cache resolves. `null` until ready.
   *
   * Renamed from `uri` → `src` (April 2026) for cross-platform parity with
   * the React Native and Capacitor `useCachedMedia` hooks.
   */
  src: Ref<string | null>;
  /**
   * Change-detecting version stamp ref (`etag` → `version` → `size:lastAccessedAt`).
   * `null` until resolved. Cross-platform parity with RN / Capacitor / Flutter.
   */
  version: Ref<string | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  status: Ref<HandleStatus | "idle">;
  /**
   * Resolved cache entry - same shape as the JS-core {@link CachedMedia}
   * (with `data()` / `text()` / `json()` body-reader methods). `null` while
   * loading, after an error, or when the request was cancelled.
   *
   * Added April 2026 to mirror the React / Solid / Preact / Angular hooks
   * and the React Native / Capacitor / Flutter `entry` field.
   */
  entry: Ref<CachedMedia | null>;
  cancel: () => void;
  /** Re-issue `cache.get(url, options)` - for pull-to-refresh / retry. */
  refresh: () => void;
}

/**
 * Vue 3 composable that resolves a URL through MediaCache.
 *
 * With SW active, `src` is set to the original URL immediately.
 * Without SW, `src` is set once the data is cached.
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

  const src = defaultRef<string | null>(null);
  const version = defaultRef<string | null>(null);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);
  const status = defaultRef<HandleStatus | "idle">("idle");
  const entry = defaultRef<CachedMedia | null>(null);

  let cancelFn: (() => void) | null = null;
  let releaseFn: (() => void) | null = null;
  let unsubFn: (() => void) | null = null;
  let lastUrl = resolvedUrl;

  function doFetch(targetUrl: string) {
    if (!targetUrl) return;
    lastUrl = targetUrl;

    unsubFn?.();
    cancelFn?.();
    // Revoke the previous handle's blob URL (non-SW web mode) before it is
    // replaced. No-op when src is not a blob URL.
    releaseFn?.();

    const handle = cache.get(targetUrl, options);
    cancelFn = () => handle.cancel();
    releaseFn = () => handle.release();

    src.value = handle.src;
    version.value = handle.version;
    loading.value = handle.loading;
    status.value = handle.status;
    entry.value = handle.entry;

    unsubFn = handle.onChange((s) => {
      src.value = s.src;
      version.value = s.version;
      loading.value = s.loading;
      status.value = s.status;
      error.value = s.error;
      entry.value = s.entry;
    });
  }

  doFetch(resolvedUrl);

  if (vue) {
    if (typeof url !== "string") {
      vue.watch(url, () => doFetch(url.value));
    }
    vue.onUnmounted(() => { unsubFn?.(); cancelFn?.(); releaseFn?.(); });
  }

  return {
    src,
    version,
    loading,
    error,
    status,
    entry,
    cancel: () => cancelFn?.(),
    refresh: () => { if (lastUrl) doFetch(lastUrl); },
  };
}

/**
 * Convenience composable - same flow as {@link useCachedMedia} but
 * returns just the resolved-URL ref (`null` while resolving). Drop
 * straight into a template binding:
 *
 * ```vue
 * <img :src="cachedSrc" />
 * ```
 *
 * Cross-framework parity with `useCachedSrc` (React, Preact, RN),
 * `createCachedSrc` (Solid), and `cachedSrc` (Svelte action).
 */
export function useCachedSrc(
  cache: MediaCache,
  url: string | Ref<string>,
  options?: CacheRequestOptions,
  vue?: VueApi,
): Ref<string | null> {
  return useCachedMedia(cache, url, options, vue).src;
}
