import { useState, useEffect, useCallback } from "react";
import type { CacheRequestOptions, CacheResult, DownloadHandle, HandleStatus } from "../types.js";
import { useMediaCacheContext } from "./context.js";
import { isSSR } from "./ssr.js";

export type CachedMediaStatus = HandleStatus | "passthrough";

export interface UseCachedMediaResult {
  /** Usable URI. With SW: original URL immediately. Without SW: null until resolved. */
  uri: string | null;
  /** Current status of the cache operation. */
  status: CachedMediaStatus;
  /** True while downloading. */
  loading: boolean;
  /** Error if the fetch failed. */
  error: Error | null;
  /** Cancel the in-flight download. */
  cancel: () => void;
  /** Full cache result metadata (available after resolution). */
  result: CacheResult | null;
}

/**
 * React hook that resolves a remote URL through MediaCache.
 *
 * **With SW**: returns `uri = url` immediately (SW serves transparently).
 * The hook tracks background cache status without blocking render.
 *
 * **Without SW**: waits for `cache.get()` to resolve and returns
 * the cache key / blob URL.
 *
 * During SSR, returns the original URL immediately with status "passthrough".
 * Automatically cancels in-flight downloads on unmount.
 */
export function useCachedMedia(
  url: string | null | undefined,
  options?: CacheRequestOptions
): UseCachedMediaResult {
  const cache = useMediaCacheContext();
  const [state, setState] = useState<{
    uri: string | null;
    status: CachedMediaStatus;
    loading: boolean;
    error: Error | null;
    result: CacheResult | null;
  }>(() => {
    if (isSSR()) {
      return {
        uri: url ?? null,
        status: "passthrough",
        loading: false,
        error: null,
        result: null,
      };
    }
    return {
      uri: null,
      status: "idle",
      loading: false,
      error: null,
      result: null,
    };
  });

  const [handle, setHandle] = useState<DownloadHandle | null>(null);

  const cancel = useCallback(() => {
    handle?.cancel();
  }, [handle]);

  useEffect(() => {
    if (!url || isSSR()) return;

    const h = cache.get(url, options);
    setHandle(h);

    // Sync initial state from the handle (uri is set immediately in SW mode)
    setState({
      uri: h.uri,
      status: h.status,
      loading: h.loading,
      error: h.error,
      result: h.result,
    });

    const unsub = h.onChange((s) => {
      setState({
        uri: s.uri,
        status: s.status,
        loading: s.loading,
        error: s.error,
        result: s.result,
      });
    });

    return () => {
      unsub();
      h.cancel();
      setHandle(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return { ...state, cancel };
}

/**
 * Convenience hook — resolves a cached media URL or returns null.
 * Simpler API for cases where you just need the URI.
 */
export function useCachedUri(
  url: string | null | undefined,
  options?: CacheRequestOptions
): string | null {
  const { uri } = useCachedMedia(url, options);
  return uri;
}
