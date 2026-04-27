import type {
  MediaCache,
  CacheRequestOptions,
  CachedMedia,
} from "../types.js";
import type { PreactHooks } from "./types.js";

export interface UseCachedVideoResult {
  streamUri: string | null;
  loading: boolean;
  error: Error | null;
  cancel: () => void;
}

/**
 * Preact hook for simple cached video playback (download-then-play).
 *
 * Downloads the full file via `cache.get()` and returns a local blob URI.
 * For MSE-based stream-while-caching, use `useVideoStream` instead.
 */
export function useCachedVideo(
  cache: MediaCache,
  url: string | null | undefined,
  options?: CacheRequestOptions,
  hooks?: PreactHooks
): UseCachedVideoResult {
  if (!hooks) {
    return { streamUri: url ?? null, loading: false, error: null, cancel: () => {} };
  }

  const { useState, useEffect, useRef, useCallback } = hooks;

  const [state, setState] = useState<{
    streamUri: string | null;
    loading: boolean;
    error: Error | null;
  }>({ streamUri: null, loading: false, error: null });

  const cancelRef = useRef<(() => void) | null>(null);
  const cancel = useCallback(() => { cancelRef.current?.(); cancelRef.current = null; }, []);

  useEffect(() => {
    if (!url) return;
    setState({ streamUri: null, loading: true, error: null });

    const handle = cache.get(url, options);
    cancelRef.current = handle.cancel;

    handle
      .then((result: CachedMedia) => {
        setState({ streamUri: result.src, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState({
          streamUri: null,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });

    return () => { handle.cancel(); cancelRef.current = null; };
  }, [url, cache]);

  return { ...state, cancel };
}
