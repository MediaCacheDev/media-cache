import { createSignal, createEffect, onCleanup } from "solid-js";
import { isServer } from "solid-js/web";
import type { CacheRequestOptions } from "../types.js";
import { useMediaCacheContext } from "./context.js";

export interface CachedVideoState {
  streamUri: string | null;
  loading: boolean;
  error: Error | null;
}

/**
 * Solid reactive primitive for simple cached video playback (download-then-play).
 *
 * Downloads the full file via `cache.get()` and returns a local blob URI.
 * Good for short clips or pre-cached content.
 *
 * For MSE-based stream-while-caching (progressive playback during download),
 * use `createVideoStream` from `media-cache/solid` instead.
 *
 * ```tsx
 * const video = createCachedVideo(() => videoUrl());
 * <Show when={!video().loading}>
 *   <video src={video().streamUri!} controls />
 * </Show>
 * ```
 */
export function createCachedVideo(
  url: () => string | null | undefined,
  options?: CacheRequestOptions
): () => CachedVideoState {
  const cache = useMediaCacheContext();

  const initial: CachedVideoState = isServer
    ? { streamUri: url() ?? null, loading: false, error: null }
    : { streamUri: null, loading: false, error: null };

  const [state, setState] = createSignal<CachedVideoState>(initial);

  let cancelFn: (() => void) | null = null;

  createEffect(() => {
    const currentUrl = url();

    cancelFn?.();
    cancelFn = null;

    if (!currentUrl || isServer) {
      setState({ streamUri: currentUrl ?? null, loading: false, error: null });
      return;
    }

    setState({ streamUri: null, loading: true, error: null });

    const handle = cache.get(currentUrl, options);
    cancelFn = handle.cancel;

    handle
      .then((result) => {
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
  });

  onCleanup(() => {
    cancelFn?.();
    cancelFn = null;
  });

  return state;
}
