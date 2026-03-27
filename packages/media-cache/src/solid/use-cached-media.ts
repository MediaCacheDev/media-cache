import { createSignal, createEffect, onCleanup } from "solid-js";
import { isServer } from "solid-js/web";
import type { CacheRequestOptions, CacheResult } from "../types.js";
import { useMediaCacheContext } from "./context.js";

export type CachedMediaStatus =
  | "idle"
  | "downloading"
  | "cached"
  | "error"
  | "passthrough";

export interface CachedMediaState {
  uri: string | null;
  status: CachedMediaStatus;
  loading: boolean;
  error: Error | null;
  result: CacheResult | null;
}

/**
 * Solid reactive primitive that resolves a remote URL through MediaCache.
 *
 * During SSR, returns the original URL immediately with status "passthrough".
 * Automatically cancels in-flight downloads on cleanup.
 *
 * ```tsx
 * const media = createCachedMedia(() => url());
 * <Show when={!media().loading}>
 *   <img src={media().uri!} />
 * </Show>
 * ```
 */
export function createCachedMedia(
  url: () => string | null | undefined,
  options?: CacheRequestOptions
): () => CachedMediaState {
  const cache = useMediaCacheContext();

  const initial: CachedMediaState = isServer
    ? { uri: url() ?? null, status: "passthrough", loading: false, error: null, result: null }
    : { uri: null, status: "idle", loading: false, error: null, result: null };

  const [state, setState] = createSignal<CachedMediaState>(initial);

  let cancelFn: (() => void) | null = null;

  createEffect(() => {
    const currentUrl = url();

    cancelFn?.();
    cancelFn = null;

    if (!currentUrl || isServer) {
      setState({ uri: currentUrl ?? null, status: isServer ? "passthrough" : "idle", loading: false, error: null, result: null });
      return;
    }

    setState((prev) => ({ ...prev, loading: true, status: "downloading", error: null }));

    const handle = cache.get(currentUrl, options);
    cancelFn = handle.cancel;

    handle
      .then((result) => {
        setState({ uri: result.uri, status: "cached", loading: false, error: null, result });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev) => ({
          ...prev,
          status: "error",
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
          result: null,
        }));
      });
  });

  onCleanup(() => {
    cancelFn?.();
    cancelFn = null;
  });

  return state;
}

/**
 * Convenience primitive — resolves a cached media URL or returns null.
 */
export function createCachedUri(
  url: () => string | null | undefined,
  options?: CacheRequestOptions
): () => string | null {
  const media = createCachedMedia(url, options);
  return () => media().uri;
}
