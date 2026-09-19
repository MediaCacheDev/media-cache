import type { VideoSession, VideoSessionPhase } from "../video/mse-session.js";
import type {
  Fetcher,
  RetryConfig,
  StreamHandle,
  StreamOptions,
  StreamCacheProgressEvent,
} from "../types.js";
import type { Readable } from "./types.js";
import type { MediaCache } from "../media-cache.js";

export interface VideoStreamOptions {
  mimeType: string;
  fetcher?: Fetcher;
  cacheKey?: string;
  chunkSize?: number;
  feedInterval?: number;
  cacheInterval?: number;
  /** Bytes to prefetch before playback starts (fast-start). */
  prefetchBytes?: number;
  /** Seconds of video to prefetch before playback starts. Ignored when prefetchBytes is set. */
  prefetchSeconds?: number;
  /** Download mode: 'progressive' streams sequentially, 'full' downloads entire file. */
  downloadMode?: "progressive" | "full";
  pauseOnPause?: boolean;
  /** Per-request retry policy for range/probe fetches (merged over the cache default). */
  retry?: RetryConfig;
  /** External abort signal - cancels in-flight fetches + retry backoff. */
  signal?: AbortSignal;
  autoStart?: boolean;
  /**
   * Opt-in cache-progress callback. Subscribed **only** when provided - progress
   * is otherwise never computed/returned (avoids per-tick store churn). For
   * reactive progress, subscribe via the store's `getHandle()`.
   */
  onProgress?: (e: StreamCacheProgressEvent) => void;
}

export interface VideoStreamState {
  phase: VideoSessionPhase;
  attached: boolean;
  caching: boolean;
  loading: boolean;
  error: Error | null;
}

export interface VideoStreamStore extends Readable<VideoStreamState> {
  attachTo(el: HTMLVideoElement): void;
  startCaching(): void;
  stopCaching(): void;
  destroy(): void;
  getSession(): VideoSession | null;
  /** Underlying `StreamHandle` for imperative ops / opt-in subscriptions. */
  getHandle(): StreamHandle | null;
}

/**
 * Svelte readable store for MSE-based stream-while-caching video playback.
 *
 * Backed by `cache.stream()`: registers the video as a first-class cache entry,
 * warms the head, then `handle.attach()`es the MSE feed (with the shared
 * stall/seek robustness layer). Pulls storage and fetcher from the cache
 * instance. Only `mimeType` is required; everything else inherits from the cache.
 *
 * ```svelte
 * <script>
 *   import { createVideoStreamStore } from "media-cache/svelte"
 *   let videoEl;
 *   const stream = createVideoStreamStore(cache, videoUrl, { mimeType: 'video/webm; codecs="vp9"' })
 *   onMount(() => stream.attachTo(videoEl))
 * </script>
 * <video bind:this={videoEl} controls />
 * <div>{$stream.phase}</div>
 * ```
 *
 * Progress is **opt-in** via `onProgress` (or subscribe through `getHandle()`).
 */
export function createVideoStreamStore(
  cache: MediaCache,
  url: string,
  options: VideoStreamOptions
): VideoStreamStore {
  const subscribers = new Set<(value: VideoStreamState) => void>();
  const autoStart = options.autoStart !== false;
  const onProgress = options.onProgress;

  let state: VideoStreamState = {
    phase: "idle",
    attached: false,
    caching: false,
    loading: false,
    error: null,
  };

  let vs: VideoSession | null = null;
  let handle: StreamHandle | null = null;
  const eventUnsubs: (() => void)[] = [];

  function update(patch: Partial<VideoStreamState>) {
    state = { ...state, ...patch };
    for (const fn of subscribers) fn(state);
  }

  const streamOptions: StreamOptions = {
    mimeType: options.mimeType,
    fetcher: options.fetcher,
    cacheKey: options.cacheKey,
    chunkSize: options.chunkSize,
    feedInterval: options.feedInterval,
    cacheInterval: options.cacheInterval,
    prefetchBytes: options.prefetchBytes,
    prefetchSeconds: options.prefetchSeconds,
    downloadMode: options.downloadMode,
    pauseOnPause: options.pauseOnPause,
    retry: options.retry,
    signal: options.signal,
  };

  try {
    handle = cache.stream(url, streamOptions);
  } catch (err) {
    update({ error: err instanceof Error ? err : new Error(String(err)) });
  }

  if (handle) {
    const h = handle;
    // Opt-in only: subscribe to cacheProgress solely when onProgress is given.
    if (onProgress) {
      eventUnsubs.push(h.on("cacheProgress", (e) => onProgress(e)));
    }
    eventUnsubs.push(h.on("phaseChange", (e) => {
      update({ phase: e.to, loading: e.to === "prefetching" });
    }));
    eventUnsubs.push(h.on("complete", () => {
      update({ phase: "complete", caching: false, loading: false });
    }));
    eventUnsubs.push(h.on("error", (e) => {
      update({ error: e.error, loading: false });
    }));
    eventUnsubs.push(h.on("prefetchReady", () => { update({ loading: false }); }));
  }

  async function doAttach(h: StreamHandle, el: HTMLVideoElement) {
    update({ loading: true });
    try {
      // attach() wires the playback robustness layer (seek/play/pause +
      // stall recovery) itself, and auto-starts caching.
      vs = await h.attach(el);
      update({ attached: true });
      if (autoStart) {
        update({ caching: true });
      } else {
        vs?.stopCaching();
        update({ caching: false });
      }
    } catch (err) {
      update({ loading: false, error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  function teardown() {
    eventUnsubs.forEach((u) => u());
    handle?.cancel();
    handle = null;
    vs = null;
  }

  return {
    subscribe(run: (value: VideoStreamState) => void): () => void {
      subscribers.add(run);
      run(state);
      return () => {
        subscribers.delete(run);
        if (subscribers.size === 0) teardown();
      };
    },
    attachTo(el: HTMLVideoElement) {
      if (handle) doAttach(handle, el);
    },
    startCaching() { vs?.startCaching(); update({ caching: true }); },
    stopCaching() { vs?.stopCaching(); update({ caching: false }); },
    destroy: teardown,
    getSession() { return vs; },
    getHandle() { return handle; },
  };
}
