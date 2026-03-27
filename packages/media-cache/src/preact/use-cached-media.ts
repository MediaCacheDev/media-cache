import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
} from "../types.js";
import type { PreactHooks } from "./types.js";

export type CachedMediaStatus =
  | "idle"
  | "downloading"
  | "cached"
  | "error"
  | "passthrough";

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
 * Automatically cancels in-flight downloads on unmount.
 *
 * ```tsx
 * import { useCachedMedia } from "media-cache/preact"
 * function Hero({ cache }) {
 *   const { uri, loading } = useCachedMedia(cache, "https://cdn.example.com/hero.jpg")
 *   return loading ? <div>Loading...</div> : <img src={uri} />
 * }
 * ```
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

  const { useState, useEffect, useRef, useCallback } = hooks;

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

  const cancelRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!url) return;

    setState((prev: typeof state) => ({
      ...prev,
      loading: true,
      status: "downloading" as CachedMediaStatus,
      error: null,
    }));

    const handle = cache.get(url, options);
    cancelRef.current = handle.cancel;

    handle
      .then((result: CacheResult) => {
        setState({
          uri: result.uri,
          status: "cached" as CachedMediaStatus,
          loading: false,
          error: null,
          result,
        });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev: typeof state) => ({
          ...prev,
          status: "error" as CachedMediaStatus,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      });

    return () => {
      handle.cancel();
      cancelRef.current = null;
    };
  }, [url, cache]);

  return { ...state, cancel };
}
