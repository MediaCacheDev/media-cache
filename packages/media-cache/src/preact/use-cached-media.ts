import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
  DownloadHandle,
  HandleStatus,
} from "../types.js";
import type { PreactHooks } from "./types.js";

export type CachedMediaStatus = HandleStatus | "passthrough";

export interface UseCachedMediaResult {
  uri: string | null;
  status: CachedMediaStatus;
  loading: boolean;
  error: Error | null;
  cancel: () => void;
  result: CacheResult | null;
}

/**
 * Preact hook that resolves a remote URL through MediaCache.
 *
 * With SW active, `uri` is set to the original URL immediately.
 * Automatically cancels in-flight downloads on unmount.
 */
export function useCachedMedia(
  cache: MediaCache,
  url: string | null | undefined,
  options?: CacheRequestOptions,
  hooks?: PreactHooks
): UseCachedMediaResult {
  if (!hooks) {
    return {
      uri: url ?? null,
      status: "passthrough",
      loading: false,
      error: null,
      cancel: () => {},
      result: null,
    };
  }

  const { useState, useEffect, useCallback } = hooks;

  const [state, setState] = useState<{
    uri: string | null;
    status: CachedMediaStatus;
    loading: boolean;
    error: Error | null;
    result: CacheResult | null;
  }>({
    uri: null,
    status: "idle",
    loading: false,
    error: null,
    result: null,
  });

  const [handle, setHandle] = useState<DownloadHandle | null>(null);

  const cancel = useCallback(() => {
    handle?.cancel();
  }, [handle]);

  useEffect(() => {
    if (!url) return;

    const h = cache.get(url, options);
    setHandle(h);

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
  }, [url, cache]);

  return { ...state, cancel };
}
