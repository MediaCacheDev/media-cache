import { useState, useEffect, useRef, useCallback } from "react";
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
  /** Bytes to prefetch before playback starts (fast-start). Falls back to cache.videoPrefetch.prefetchBytes. */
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

export interface UseVideoStreamResult extends VideoStreamState {
  /** Ref callback — pass to your <video> element. */
  videoRef: (el: HTMLVideoElement | null) => void;
  startCaching: () => void;
  stopCaching: () => void;
  destroy: () => void;
  /** The underlying VideoSession for advanced use. */
  session: VideoSession | null;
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
 * React hook for MSE-based stream-while-caching video playback.
 *
 * Backed by the unified `cache.stream()` verb: it registers the video as a
 * first-class cache entry (TTL / tags / pinned / eviction parity with
 * `cache.get`), warms the head, then `handle.attach()`es the MSE feed to your
 * `<video>` element — gaining the shared playback robustness layer (stall
 * detection + seek recovery). Pulls storage and fetcher from the nearest
 * CacheProvider context. Only `mimeType` is required; everything else inherits
 * from the cache and can be overridden per-item.
 *
 * ```tsx
 * function Player({ url }) {
 *   const stream = useVideoStream(url, {
 *     mimeType: 'video/webm; codecs="vp9"',
 *   });
 *
 *   return (
 *     <>
 *       <video ref={stream.videoRef} controls />
 *       <div>{stream.phase} — {(stream.cachedPercent * 100).toFixed(0)}%</div>
 *     </>
 *   );
 * }
 * ```
 */
export function useVideoStream(
  url: string | null | undefined,
  options: VideoStreamOptions
): UseVideoStreamResult {
  const cache = useMediaCacheContext();
  const [state, setState] = useState<VideoStreamState>(INITIAL_STATE);
  const sessionRef = useRef<VideoSession | null>(null);
  const handleRef = useRef<StreamHandle | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const autoStart = options.autoStart !== false;

  const videoRef = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el;
  }, []);

  useEffect(() => {
    if (!url) {
      setState(INITIAL_STATE);
      return;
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

    let handle: StreamHandle;
    try {
      handle = cache.stream(url, streamOptions);
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err : new Error(String(err)),
      }));
      return;
    }

    handleRef.current = handle;
    const unsubs: (() => void)[] = [];

    // Percent is normalised to 0–1 here (the handle reports 0–100 during the
    // head warm but the VideoSession reports 0–1 once attached); deriving it
    // from bytes keeps the field consistent across both phases.
    unsubs.push(
      handle.on("cacheProgress", (e) => {
        setState((prev) => ({
          ...prev,
          cachedBytes: e.cachedBytes,
          totalSize: e.totalSize,
          cachedPercent: e.totalSize > 0 ? e.cachedBytes / e.totalSize : 0,
          ranges: e.ranges,
          caching: sessionRef.current?.caching ?? prev.caching,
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

    async function attach() {
      const video = videoElRef.current;
      if (!video) return;

      setState((prev) => ({ ...prev, loading: true }));

      try {
        // attach() wires the playback robustness layer (seek/play/pause +
        // stall recovery) itself, and auto-starts caching.
        const vs = await handle.attach(video);
        sessionRef.current = vs;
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

    cleanupRef.current = () => {
      unsubs.forEach((u) => u());
      handle.cancel();
      handleRef.current = null;
      sessionRef.current = null;
    };

    const raf = requestAnimationFrame(() => attach());

    return () => {
      cancelAnimationFrame(raf);
      cleanupRef.current?.();
      cleanupRef.current = null;
      setState(INITIAL_STATE);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const startCaching = useCallback(() => {
    sessionRef.current?.startCaching();
    setState((prev) => ({ ...prev, caching: true }));
  }, []);

  const stopCaching = useCallback(() => {
    sessionRef.current?.stopCaching();
    setState((prev) => ({ ...prev, caching: false }));
  }, []);

  const destroy = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    setState(INITIAL_STATE);
  }, []);

  return {
    ...state,
    videoRef,
    startCaching,
    stopCaching,
    destroy,
    session: sessionRef.current,
  };
}
