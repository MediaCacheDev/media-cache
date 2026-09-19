import type {
  CacheRequestOptions,
  CachedMedia,
  Handle,
} from "../types.js";
import type { PreactHooks } from "./types.js";
import { isCancellation } from "../errors.js";
import type { MediaCache } from "../media-cache.js";

export interface UseCachedVideoResult {
  src: string | null;
  loading: boolean;
  error: Error | null;
  cancel: () => void;
  /** Underlying `Handle` for imperative ops / opt-in subscriptions. */
  handle: Handle | null;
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
    return { src: url ?? null, loading: false, error: null, cancel: () => {}, handle: null };
  }

  const { useState, useEffect, useRef, useCallback } = hooks;

  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: Error | null;
  }>({ src: null, loading: false, error: null });
  const [handle, setHandle] = useState<Handle | null>(null);

  const cancelRef = useRef<(() => void) | null>(null);
  const cancel = useCallback(() => { cancelRef.current?.(); cancelRef.current = null; }, []);

  useEffect(() => {
    if (!url) return;
    setState({ src: null, loading: true, error: null });

    const h = cache.get(url, options);
    cancelRef.current = h.cancel;
    setHandle(h);

    h.then((result: CachedMedia) => {
      setState({ src: result.src, loading: false, error: null });
    }).catch((err: unknown) => {
      if (isCancellation(err)) return;
      setState({
        src: null,
        loading: false,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    });

    // release(): revoke the handle's blob URL (non-SW web mode) - the
    // consuming element unmounts with the hook. No-op otherwise.
    return () => { h.cancel(); h.release(); cancelRef.current = null; };
  }, [url, cache]);

  return { ...state, cancel, handle };
}
