import type {
  CacheRequestOptions,
  CachedMedia,
  Handle,
} from "../types.js";
import type { Readable } from "./types.js";
import { isCancellation } from "../errors.js";
import type { MediaCache } from "../media-cache.js";

export interface CachedVideoState {
  src: string | null;
  loading: boolean;
  error: Error | null;
}

export type CachedVideoStore = Readable<CachedVideoState> & {
  /** Underlying `Handle` for imperative ops / opt-in subscriptions. */
  handle: Handle;
};

/**
 * Svelte readable store for simple cached video playback (download-then-play).
 *
 * Downloads the full file via `cache.get()` and returns a local blob URI.
 * For MSE-based stream-while-caching, use `createVideoStreamStore` instead.
 *
 * ```svelte
 * <script>
 *   import { createCachedVideoStore } from "media-cache/svelte"
 *   const video = createCachedVideoStore(cache, videoUrl)
 * </script>
 * <video src={$video.src} controls />
 * ```
 */
export function createCachedVideoStore(
  cache: MediaCache,
  url: string,
  options?: CacheRequestOptions
): CachedVideoStore {
  const subscribers = new Set<(value: CachedVideoState) => void>();
  let state: CachedVideoState = {
    src: null,
    loading: true,
    error: null,
  };
  let cancelFn: (() => void) | null = null;

  function notify() {
    for (const fn of subscribers) fn(state);
  }

  const handle = cache.get(url, options);
  cancelFn = handle.cancel;

  handle
    .then((result: CachedMedia) => {
      state = { src: result.src, loading: false, error: null };
      notify();
    })
    .catch((err: unknown) => {
      if (isCancellation(err)) return;
      state = {
        src: null,
        loading: false,
        error: err instanceof Error ? err : new Error(String(err)),
      };
      notify();
    });

  return {
    handle,
    subscribe(run: (value: CachedVideoState) => void): () => void {
      subscribers.add(run);
      run(state);
      return () => {
        subscribers.delete(run);
        if (subscribers.size === 0) {
          cancelFn?.();
          // Last subscriber gone - revoke the handle's blob URL (non-SW
          // web mode). No-op when src is not a blob URL.
          handle.release();
        }
      };
    },
  };
}
