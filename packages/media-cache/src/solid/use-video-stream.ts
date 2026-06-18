import { createSignal, createEffect, onCleanup } from "solid-js";
import type { VideoSession, VideoSessionPhase } from "../video/mse-session.js";
import type { Fetcher, RetryConfig, StreamHandle, StreamOptions } from "../types.js";
import { useMediaCacheContext } from "./context.js";

export interface VideoStreamOptions {
  /** MIME type with codec string, e.g. 'video/webm; codecs="vp9"'. Required for MSE. */
  mimeType: string;
  /** Override the cache's fetcher for this session. */
  fetcher?: Fetcher;
  /** Cache key override. Defaults to the URL. */
  cacheKey?: string;
  /** Bytes per range request chunk. */
  chunkSize?: number;
  /** How often to feed MSE SourceBuffer (ms). */
  feedInterval?: number;
  /** How often to issue range requests (ms). */
  cacheInterval?: number;
  /** Bytes to prefetch before playback starts (fast-start). */
  prefetchBytes?: number;
  /** Seconds of video to prefetch before playback starts. Ignored when prefetchBytes is set. */
  prefetchSeconds?: number;
  /** Download mode: 'progressive' streams sequentially, 'full' downloads entire file. */
  downloadMode?: "progressive" | "full";
  /** Stop downloading when the user pauses. */
  pauseOnPause?: boolean;
  /** Per-request retry policy for range/probe fetches (merged over the cache default). */
  retry?: RetryConfig;
  /** External abort signal — cancels in-flight fetches + retry backoff. */
  signal?: AbortSignal;
  /** Automatically start caching + attach when the URL changes. Defaults to true. */
  autoStart?: boolean;
}

export interface ByteRange {
  start: number;
  end: number;
}

export interface VideoStreamState {
  phase: VideoSessionPhase;
  attached: boolean;
  caching: boolean;
  cachedBytes: number;
  totalSize: number | null;
  cachedPercent: number;
  ranges: ByteRange[];
  loading: boolean;
  error: Error | null;
}

export interface VideoStreamResult {
  state: () => VideoStreamState;
  /** Bind to a <video> element. Call in onMount or pass to ref. */
  attachTo: (el: HTMLVideoElement) => void;
  startCaching: () => void;
  stopCaching: () => void;
  destroy: () => void;
  session: () => VideoSession | null;
}

const INITIAL_STATE: VideoStreamState = {
  phase: "idle",
  attached: false,
  caching: false,
  cachedBytes: 0,
  totalSize: null,
  cachedPercent: 0,
  ranges: [],
  loading: false,
  error: null,
};

/**
 * Solid reactive primitive for MSE-based stream-while-caching video playback.
 *
 * Backed by `cache.stream()`: registers the video as a first-class cache entry,
 * warms the head, then `handle.attach()`es the MSE feed (with the shared
 * stall/seek robustness layer). Pulls storage and fetcher from the nearest
 * CacheProvider context. Only `mimeType` is required; everything else inherits
 * from the cache and can be overridden per-item.
 *
 * ```tsx
 * function Player(props: { url: string }) {
 *   let videoEl!: HTMLVideoElement;
 *   const stream = createVideoStream(() => props.url, {
 *     mimeType: 'video/webm; codecs="vp9"',
 *   });
 *
 *   onMount(() => stream.attachTo(videoEl));
 *
 *   return (
 *     <>
 *       <video ref={videoEl} controls />
 *       <div>{stream.state().phase} — {(stream.state().cachedPercent * 100).toFixed(0)}%</div>
 *     </>
 *   );
 * }
 * ```
 */
export function createVideoStream(
  url: () => string | null | undefined,
  options: VideoStreamOptions
): VideoStreamResult {
  const cache = useMediaCacheContext();
  const [state, setState] = createSignal<VideoStreamState>(INITIAL_STATE);
  const [currentSession, setCurrentSession] = createSignal<VideoSession | null>(null);
  const autoStart = options.autoStart !== false;

  let videoEl: HTMLVideoElement | null = null;
  let currentHandle: StreamHandle | null = null;
  let unsubs: (() => void)[] = [];

  function teardown() {
    unsubs.forEach((u) => u());
    unsubs = [];
    currentHandle?.cancel();
    currentHandle = null;
    setCurrentSession(null);
    setState(INITIAL_STATE);
  }

  function wireHandle(handle: StreamHandle) {
    // Percent normalised to 0–1 (handle reports 0–100 during warm, the
    // VideoSession 0–1 once attached) — derive from bytes for consistency.
    unsubs.push(
      handle.on("cacheProgress", (e) => {
        setState((prev) => ({
          ...prev,
          cachedBytes: e.cachedBytes,
          totalSize: e.totalSize,
          cachedPercent: e.totalSize > 0 ? e.cachedBytes / e.totalSize : 0,
          ranges: e.ranges,
          caching: currentSession()?.caching ?? prev.caching,
        }));
      })
    );

    unsubs.push(
      handle.on("phaseChange", (e) => {
        setState((prev) => ({
          ...prev,
          phase: e.to,
          loading: e.to === "prefetching",
        }));
      })
    );

    unsubs.push(
      handle.on("complete", (e) => {
        setState((prev) => ({
          ...prev,
          phase: "complete",
          cachedBytes: e.totalSize,
          totalSize: e.totalSize,
          cachedPercent: 1,
          caching: false,
          loading: false,
        }));
      })
    );

    unsubs.push(
      handle.on("error", (e) => {
        setState((prev) => ({ ...prev, error: e.error, loading: false }));
      })
    );

    unsubs.push(
      handle.on("prefetchReady", () => {
        setState((prev) => ({ ...prev, loading: false }));
      })
    );
  }

  async function doAttach(handle: StreamHandle, el: HTMLVideoElement) {
    setState((prev) => ({ ...prev, loading: true }));
    try {
      // attach() wires the playback robustness layer (seek/play/pause +
      // stall recovery) itself, and auto-starts caching.
      const vs = await handle.attach(el);
      setCurrentSession(vs);
      setState((prev) => ({ ...prev, attached: true }));
      if (autoStart) {
        setState((prev) => ({ ...prev, caching: true }));
      } else {
        vs?.stopCaching();
        setState((prev) => ({ ...prev, caching: false }));
      }
    } catch (err) {
      setState((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err : new Error(String(err)),
      }));
    }
  }

  createEffect(() => {
    const currentUrl = url();
    teardown();

    if (!currentUrl) return;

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

    let handle: StreamHandle;
    try {
      handle = cache.stream(currentUrl, streamOptions);
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err : new Error(String(err)),
      }));
      return;
    }

    currentHandle = handle;
    wireHandle(handle);

    if (videoEl) {
      doAttach(handle, videoEl);
    }
  });

  onCleanup(teardown);

  return {
    state,
    attachTo(el: HTMLVideoElement) {
      videoEl = el;
      if (currentHandle) doAttach(currentHandle, el);
    },
    startCaching() {
      currentSession()?.startCaching();
      setState((prev) => ({ ...prev, caching: true }));
    },
    stopCaching() {
      currentSession()?.stopCaching();
      setState((prev) => ({ ...prev, caching: false }));
    },
    destroy: teardown,
    session: currentSession,
  };
}
