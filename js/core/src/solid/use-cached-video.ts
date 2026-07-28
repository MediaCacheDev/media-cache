import { createSignal, createEffect, onCleanup } from "solid-js";
import { isServer } from "solid-js/web";
import type { CacheRequestOptions, DownloadHandle } from "../types.js";
import { useMediaCacheContext } from "./context.js";
import { isCancellation } from "../errors.js";

export interface CachedVideoState {
  src: string | null;
  loading: boolean;
  error: Error | null;
  /** Underlying `DownloadHandle` for imperative ops / opt-in subscriptions. */
  handle: DownloadHandle | null;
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
 *   <video src={video().src!} controls />
 * </Show>
 * ```
 */
export function createCachedVideo(
  url: () => string | null | undefined,
  options?: CacheRequestOptions
): () => CachedVideoState {
  const cache = useMediaCacheContext();

  const initial: CachedVideoState = isServer
    ? { src: url() ?? null, loading: false, error: null, handle: null }
    : { src: null, loading: false, error: null, handle: null };

  const [state, setState] = createSignal<CachedVideoState>(initial);

  let cancelFn: (() => void) | null = null;
  let releaseFn: (() => void) | null = null;

  createEffect(() => {
    const currentUrl = url();

    cancelFn?.();
    // Revoke the previous handle's blob URL (non-SW web mode) before it is
    // replaced. No-op when src is not a blob URL.
    releaseFn?.();
    cancelFn = null;
    releaseFn = null;

    if (!currentUrl || isServer) {
      setState({ src: currentUrl ?? null, loading: false, error: null, handle: null });
      return;
    }

    setState({ src: null, loading: true, error: null, handle: null });

    const handle = cache.get(currentUrl, options);
    cancelFn = handle.cancel;
    releaseFn = handle.release;
    setState((s) => ({ ...s, handle }));

    handle
      .then((result) => {
        setState({ src: result.src, loading: false, error: null, handle });
      })
      .catch((err: unknown) => {
        if (isCancellation(err)) return;
        setState({
          src: null,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
          handle,
        });
      });
  });

  onCleanup(() => {
    cancelFn?.();
    releaseFn?.();
    cancelFn = null;
    releaseFn = null;
  });

  return state;
}
