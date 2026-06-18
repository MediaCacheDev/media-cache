import type { VideoSession, VideoSessionPhase } from "../video/mse-session.js";
import type {
  Fetcher,
  MediaCache,
  RetryConfig,
  StreamHandle,
  StreamOptions,
} from "../types.js";
import type { Readable } from "./types.js";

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
  /** External abort signal — cancels in-flight fetches + retry backoff. */
  signal?: AbortSignal;
  autoStart?: boolean;
}

export interface VideoStreamState {
  phase: VideoSessionPhase;
  attached: boolean;
  caching: boolean;
  cachedBytes: number;
  totalSize: number | null;
  cachedPercent: number;
  loading: boolean;
  error: Error | null;
}

export interface VideoStreamStore extends Readable<VideoStreamState> {
  attachTo(el: HTMLVideoElement): void;
  startCaching(): void;
  stopCaching(): void;
  destroy(): void;
  getSession(): VideoSession | null;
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
 * <div>{$stream.phase} — {($stream.cachedPercent * 100).toFixed(0)}%</div>
 * ```
 */
export function createVideoStreamStore(
  cache: MediaCache,
  url: string,
  options: VideoStreamOptions
): VideoStreamStore {
  const subscribers = new Set<(value: VideoStreamState) => void>();
  const autoStart = options.autoStart !== false;

  let state: VideoStreamState = {
    phase: "idle",
    attached: false,
    caching: false,
    cachedBytes: 0,
    totalSize: null,
    cachedPercent: 0,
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
    // Percent normalised to 0–1 (handle reports 0–100 during warm, the
    // VideoSession 0–1 once attached) — derive from bytes for consistency.
    eventUnsubs.push(h.on("cacheProgress", (e) => {
      update({
        cachedBytes: e.cachedBytes,
        totalSize: e.totalSize,
        cachedPercent: e.totalSize > 0 ? e.cachedBytes / e.totalSize : 0,
        caching: vs?.caching ?? state.caching,
      });
    }));
    eventUnsubs.push(h.on("phaseChange", (e) => {
      update({ phase: e.to, loading: e.to === "prefetching" });
    }));
    eventUnsubs.push(h.on("complete", (e) => {
      update({ phase: "complete", cachedBytes: e.totalSize, totalSize: e.totalSize, cachedPercent: 1, caching: false, loading: false });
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
  };
}
