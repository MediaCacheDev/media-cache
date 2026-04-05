import { createSignal, createEffect, onCleanup } from "solid-js";
import { isServer } from "solid-js/web";
import type { CacheRequestOptions, CacheResult, HandleStatus } from "../types.js";
import { useMediaCacheContext } from "./context.js";

export type CachedMediaStatus = HandleStatus | "passthrough";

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
 * With SW active, `uri` is set to the original URL immediately.
 * During SSR, returns the original URL with status "passthrough".
 * Automatically cancels in-flight downloads on cleanup.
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

  let unsubFn: (() => void) | null = null;
  let cancelFn: (() => void) | null = null;

  createEffect(() => {
    const currentUrl = url();

    unsubFn?.();
    cancelFn?.();
    unsubFn = null;
    cancelFn = null;

    if (!currentUrl || isServer) {
      setState({ uri: currentUrl ?? null, status: isServer ? "passthrough" : "idle", loading: false, error: null, result: null });
      return;
    }

    const handle = cache.get(currentUrl, options);
    cancelFn = () => handle.cancel();

    setState({
      uri: handle.uri,
      status: handle.status,
      loading: handle.loading,
      error: handle.error,
      result: handle.result,
    });

    unsubFn = handle.onChange((s) => {
      setState({
        uri: s.uri,
        status: s.status,
        loading: s.loading,
        error: s.error,
        result: s.result,
      });
    });
  });

  onCleanup(() => {
    unsubFn?.();
    cancelFn?.();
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
