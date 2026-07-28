import { useState, useEffect, useRef, useCallback } from "react";
import type {
  CacheRequestOptions,
  MediaCache,
  DownloadHandle,
} from "../types.js";
import { useMediaCacheContext } from "./context.js";
import { isSSR } from "./ssr.js";
import { isCancellation } from "../errors.js";

export interface UseCachedVideoResult {
  /** Local URI for the video player to consume. */
  src: string | null;
  /** True while the initial download/cache check is in progress. */
  loading: boolean;
  /** Error if the fetch failed. */
  error: Error | null;
  /** Cancel the download. */
  cancel: () => void;
  /**
   * Underlying `DownloadHandle` for imperative ops and opt-in subscriptions
   * (e.g. `handle.onChange(...)`, `handle.setPriority(...)`, or
   * `cache.events.onForKey(handle.key, 'downloadProgress', …)`). `null` until a
   * download is started. Render with `src`/`loading`/`error`; use `handle` only
   * for actions/subscriptions.
   */
  handle: DownloadHandle | null;
}

/**
 * React hook for simple cached video playback (download-then-play).
 *
 * Downloads the full file via `cache.get()` and returns a local blob URI
 * to set as the `<video>` src. Good for short clips or pre-cached content.
 *
 * For MSE-based stream-while-caching (progressive playback during download),
 * use `useVideoStream` from `media-cache/react` instead.
 */
export function useCachedVideo(
  url: string | null | undefined,
  options?: CacheRequestOptions
): UseCachedVideoResult {
  const cache = useMediaCacheContext();
  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: Error | null;
  }>(() => {
    if (isSSR()) {
      return { src: url ?? null, loading: false, error: null };
    }
    return { src: null, loading: false, error: null };
  });
  const [handle, setHandle] = useState<DownloadHandle | null>(null);

  const cancelRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!url || isSSR()) return;

    setState({ src: null, loading: true, error: null });

    const h = cache.get(url, options);
    cancelRef.current = h.cancel;
    setHandle(h);

    h.then((result) => {
      setState({ src: result.src, loading: false, error: null });
    }).catch((err: unknown) => {
      if (isCancellation(err)) return;
      setState({
        src: null,
        loading: false,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    });

    return () => {
      h.cancel();
      // Safe to revoke here: the <video> consuming this src unmounts with
      // the hook (revoking while an element is still attached would break
      // subsequent seeks). No-op when src is not a blob URL.
      h.release();
      cancelRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return { ...state, cancel, handle };
}
