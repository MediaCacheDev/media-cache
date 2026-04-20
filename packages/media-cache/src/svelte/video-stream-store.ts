import type {
  VideoSession,
  VideoSessionConfig,
  VideoSessionPhase,
} from "../video/mse-session.js";
import { createVideoSession } from "../video/mse-session.js";
import type {
  Fetcher,
  MediaCache,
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
 * Pulls storage and fetcher from the cache instance.
 * Only `mimeType` is required; everything else inherits from the cache.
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
  let videoEl: HTMLVideoElement | null = null;
  const eventUnsubs: (() => void)[] = [];
  let onSeeked: (() => void) | null = null;
  let onPlayHandler: (() => void) | null = null;
  let onPauseHandler: (() => void) | null = null;

  function update(patch: Partial<VideoStreamState>) {
    state = { ...state, ...patch };
    for (const fn of subscribers) fn(state);
  }

  const cfg: VideoSessionConfig = {
    cache,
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
  };

  try {
    vs = createVideoSession(url, cfg);
  } catch (err) {
    update({ error: err instanceof Error ? err : new Error(String(err)) });
  }

  if (vs) {
    const session = vs;
    eventUnsubs.push(session.on("cacheProgress", (e) => {
      update({ cachedBytes: e.cachedBytes, totalSize: e.totalSize, cachedPercent: e.percent, caching: session.caching });
    }));
    eventUnsubs.push(session.on("phaseChange", (e) => {
      update({ phase: e.to, loading: e.to === "prefetching" });
    }));
    eventUnsubs.push(session.on("complete", (e) => {
      update({ phase: "complete", cachedBytes: e.totalSize, totalSize: e.totalSize, cachedPercent: 1, caching: false, loading: false });
    }));
    eventUnsubs.push(session.on("error", (e) => {
      update({ error: e.error, loading: false });
    }));
    eventUnsubs.push(session.on("prefetchReady", () => { update({ loading: false }); }));
  }

  async function doAttach(session: VideoSession, el: HTMLVideoElement) {
    update({ loading: true });
    onSeeked = () => session.onSeek(el.currentTime * 1000);
    onPlayHandler = () => session.onPlay();
    onPauseHandler = () => session.onPause();
    el.addEventListener("seeked", onSeeked);
    el.addEventListener("play", onPlayHandler);
    el.addEventListener("pause", onPauseHandler);

    try {
      await session.attachTo(el);
      update({ attached: true });
      if (autoStart) { session.startCaching(); update({ caching: true }); }
    } catch (err) {
      update({ loading: false, error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  function teardown() {
    if (videoEl && onSeeked) {
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("play", onPlayHandler!);
      videoEl.removeEventListener("pause", onPauseHandler!);
    }
    eventUnsubs.forEach((u) => u());
    vs?.destroy();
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
      videoEl = el;
      if (vs) doAttach(vs, el);
    },
    startCaching() { vs?.startCaching(); update({ caching: true }); },
    stopCaching() { vs?.stopCaching(); update({ caching: false }); },
    destroy: teardown,
    getSession() { return vs; },
  };
}
