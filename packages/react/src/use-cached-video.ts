import { useState, useEffect, useRef, useCallback } from "react";
import type { CacheRequestOptions, MediaCache } from "media-cache-core";
import { useMediaCacheContext } from "./context.js";
import { isSSR } from "./ssr.js";

export interface UseCachedVideoResult {
  /** Local URI for the video player to consume. */
  streamUri: string | null;
  /** True while the initial download/cache check is in progress. */
  loading: boolean;
  /** Error if the fetch failed. */
  error: Error | null;
  /** Cancel the download. */
  cancel: () => void;
}

/**
 * React hook for cached video playback.
 *
 * Returns a local streamUri that can be passed directly to a video player.
 * For full player adapter integration (seek, buffer, prefetch), this hook
 * will be extended to return an adapter instance in a future version.
 */
export function useCachedVideo(
  url: string | null | undefined,
  options?: CacheRequestOptions
): UseCachedVideoResult {
  const cache = useMediaCacheContext();
  const [state, setState] = useState<{
    streamUri: string | null;
    loading: boolean;
    error: Error | null;
  }>(() => {
    if (isSSR()) {
      return { streamUri: url ?? null, loading: false, error: null };
    }
    return { streamUri: null, loading: false, error: null };
  });

  const cancelRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!url || isSSR()) return;

    setState({ streamUri: null, loading: true, error: null });

    const handle = cache.get(url, options);
    cancelRef.current = handle.cancel;

    handle
      .then((result) => {
        setState({ streamUri: result.uri, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState({
          streamUri: null,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });

    return () => {
      handle.cancel();
      cancelRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return { ...state, cancel };
}
