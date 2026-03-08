import { useState, useEffect, useRef, useCallback } from "react";
import type { CacheRequestOptions, CacheResult, MediaCache } from "media-cache-core";
import { useMediaCacheContext } from "./context.js";
import { isSSR } from "./ssr.js";

export type CachedMediaStatus =
  | "idle"
  | "downloading"
  | "cached"
  | "error"
  | "passthrough";

export interface UseCachedMediaResult {
  /** Local URI to the cached file, or the original URL during SSR / before download. */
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
 * During SSR, returns the original URL immediately with status "passthrough".
 * On the client, fetches through the cache and returns a local URI.
 *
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

  const cancelRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!url || isSSR()) return;

    setState((prev) => ({
      ...prev,
      loading: true,
      status: "downloading",
      error: null,
    }));

    const handle = cache.get(url, options);
    cancelRef.current = handle.cancel;

    handle
      .then((result) => {
        setState({
          uri: result.uri,
          status: "cached",
          loading: false,
          error: null,
          result,
        });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev) => ({
          ...prev,
          status: "error",
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      });

    return () => {
      handle.cancel();
      cancelRef.current = null;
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
