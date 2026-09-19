import type { VideoSession, VideoSessionPhase } from "../video/mse-session.js";
import type {
  Fetcher,
  RetryConfig,
  StreamHandle,
  StreamOptions,
  StreamCacheProgressEvent,
} from "../types.js";
import type { PreactHooks } from "./types.js";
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
  /** Seconds of video to keep buffered ahead of the playhead (sliding fetch-ahead window). Falls back to cache.videoPrefetch.fetchAheadSeconds. */
  fetchAheadSeconds?: number;
  /** Download mode: 'progressive' streams sequentially, 'full' downloads entire file. */
  downloadMode?: "progressive" | "full";
  pauseOnPause?: boolean;
  /** Per-request retry policy for range/probe fetches (merged over the cache default). */
  retry?: RetryConfig;
  /** External abort signal - cancels in-flight fetches + retry backoff. */
  signal?: AbortSignal;
  autoStart?: boolean;
  /**
   * Opt-in **cache**-progress callback (cached bytes / percent / byte `ranges`).
   * Subscribed **only** when this (or the `onProgress` alias) is provided -
   * progress is otherwise never computed/returned (avoids per-tick re-renders).
   * Prefer `onCacheProgress` for cross-platform clarity (RN's component
   * `onProgress` reports playback, not cache).
   */
  onCacheProgress?: (e: StreamCacheProgressEvent) => void;
  /** Alias of {@link onCacheProgress}. */
  onProgress?: (e: StreamCacheProgressEvent) => void;
}

export interface VideoStreamState {
  phase: VideoSessionPhase;
  attached: boolean;
  caching: boolean;
  loading: boolean;
  error: Error | null;
}

export interface UseVideoStreamResult extends VideoStreamState {
  videoRef: (el: HTMLVideoElement | null) => void;
  /** Imperative attach - alias of `videoRef`, for cross-framework symmetry. */
  attachTo: (el: HTMLVideoElement | null) => void;
  startCaching: () => void;
  stopCaching: () => void;
  destroy: () => void;
  session: VideoSession | null;
  /** Underlying `StreamHandle` for imperative ops / opt-in subscriptions. */
  handle: StreamHandle | null;
}

const VS_INITIAL: VideoStreamState = {
  phase: "idle",
  attached: false,
  caching: false,
  loading: false,
  error: null,
};

/**
 * Preact hook for MSE-based stream-while-caching video playback.
 *
 * Backed by `cache.stream()`: registers the video as a first-class cache entry,
 * warms the head, then `handle.attach()`es the MSE feed (with the shared
 * stall/seek robustness layer). Pulls storage and fetcher from the cache
 * instance. Only `mimeType` is required; everything else inherits from the cache.
 */
export function useVideoStream(
  cache: MediaCache,
  url: string | null | undefined,
  options: VideoStreamOptions,
  hooks?: PreactHooks
): UseVideoStreamResult {
  if (!hooks) {
    return {
      ...VS_INITIAL,
      videoRef: () => {},
      attachTo: () => {},
      startCaching: () => {},
      stopCaching: () => {},
      destroy: () => {},
      session: null,
      handle: null,
    };
  }

  const { useState, useEffect, useRef, useCallback } = hooks;
  const [state, setState] = useState<VideoStreamState>(VS_INITIAL);
  const [handle, setHandle] = useState<StreamHandle | null>(null);
  const sessionRef = useRef<VideoSession | null>(null);
  const handleRef = useRef<StreamHandle | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const autoStart = options.autoStart !== false;
  const onProgress = options.onCacheProgress ?? options.onProgress;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;

  const videoRef = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el;
  }, []);

  useEffect(() => {
    if (!url) { setState(VS_INITIAL); return; }

    const streamOptions: StreamOptions = {
      mimeType: options.mimeType,
      fetcher: options.fetcher,
      cacheKey: options.cacheKey,
      chunkSize: options.chunkSize,
      feedInterval: options.feedInterval,
      cacheInterval: options.cacheInterval,
      prefetchBytes: options.prefetchBytes,
      prefetchSeconds: options.prefetchSeconds,
      fetchAheadSeconds: options.fetchAheadSeconds,
      downloadMode: options.downloadMode,
      pauseOnPause: options.pauseOnPause,
      retry: options.retry,
      signal: options.signal,
    };

    let handle: StreamHandle;
    try {
      handle = cache.stream(url, streamOptions);
    } catch (err) {
      setState((prev: VideoStreamState) => ({
        ...prev,
        error: err instanceof Error ? err : new Error(String(err)),
      }));
      return;
    }

    handleRef.current = handle;
    setHandle(handle);
    const unsubs: (() => void)[] = [];

    // Opt-in only: subscribe to cacheProgress solely when onProgress is given.
    if (onProgress) {
      unsubs.push(handle.on("cacheProgress", (e) => onProgressRef.current?.(e)));
    }
    unsubs.push(handle.on("phaseChange", (e) => {
      setState((prev: VideoStreamState) => ({ ...prev, phase: e.to, loading: e.to === "prefetching" }));
    }));
    unsubs.push(handle.on("complete", () => {
      setState((prev: VideoStreamState) => ({
        ...prev, phase: "complete" as VideoSessionPhase,
        caching: false, loading: false,
      }));
    }));
    unsubs.push(handle.on("error", (e) => {
      setState((prev: VideoStreamState) => ({ ...prev, error: e.error, loading: false }));
    }));
    unsubs.push(handle.on("prefetchReady", () => {
      setState((prev: VideoStreamState) => ({ ...prev, loading: false }));
    }));

    async function attach() {
      const video = videoElRef.current;
      if (!video) return;
      setState((prev: VideoStreamState) => ({ ...prev, loading: true }));
      try {
        const vs = await handle.attach(video);
        sessionRef.current = vs;
        setState((prev: VideoStreamState) => ({ ...prev, attached: true }));
        if (autoStart) {
          setState((prev: VideoStreamState) => ({ ...prev, caching: true }));
        } else {
          vs?.stopCaching();
          setState((prev: VideoStreamState) => ({ ...prev, caching: false }));
        }
      } catch (err) {
        setState((prev: VideoStreamState) => ({
          ...prev, loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      }
    }

    cleanupRef.current = () => {
      unsubs.forEach((u) => u());
      handle.cancel();
      handleRef.current = null;
      sessionRef.current = null;
      setHandle(null);
    };

    const raf = requestAnimationFrame(() => attach());
    return () => {
      cancelAnimationFrame(raf);
      cleanupRef.current?.();
      cleanupRef.current = null;
      setState(VS_INITIAL);
    };
  }, [url, cache]);

  const startCaching = useCallback(() => {
    sessionRef.current?.startCaching();
    setState((prev: VideoStreamState) => ({ ...prev, caching: true }));
  }, []);

  const stopCaching = useCallback(() => {
    sessionRef.current?.stopCaching();
    setState((prev: VideoStreamState) => ({ ...prev, caching: false }));
  }, []);

  const destroy = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    setState(VS_INITIAL);
  }, []);

  return {
    ...state,
    videoRef,
    attachTo: videoRef,
    startCaching,
    stopCaching,
    destroy,
    session: sessionRef.current,
    handle,
  };
}
