import type {
  VideoSession,
  VideoSessionConfig,
  VideoSessionPhase,
} from "../video/mse-session.js";
import { createVideoSession } from "../video/mse-session.js";
import type { Fetcher, MediaCache } from "../types.js";
import type { PreactHooks } from "./types.js";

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

export interface UseVideoStreamResult extends VideoStreamState {
  videoRef: (el: HTMLVideoElement | null) => void;
  startCaching: () => void;
  stopCaching: () => void;
  destroy: () => void;
  session: VideoSession | null;
}

const VS_INITIAL: VideoStreamState = {
  phase: "idle",
  attached: false,
  caching: false,
  cachedBytes: 0,
  totalSize: null,
  cachedPercent: 0,
  loading: false,
  error: null,
};

/**
 * Preact hook for MSE-based stream-while-caching video playback.
 *
 * Pulls storage and fetcher from the cache instance.
 * Only `mimeType` is required; everything else inherits from the cache.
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
      startCaching: () => {},
      stopCaching: () => {},
      destroy: () => {},
      session: null,
    };
  }

  const { useState, useEffect, useRef, useCallback } = hooks;
  const [state, setState] = useState<VideoStreamState>(VS_INITIAL);
  const sessionRef = useRef<VideoSession | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const autoStart = options.autoStart !== false;

  const videoRef = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el;
  }, []);

  useEffect(() => {
    if (!url) { setState(VS_INITIAL); return; }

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

    let vs: VideoSession;
    try {
      vs = createVideoSession(url, cfg);
    } catch (err) {
      setState((prev: VideoStreamState) => ({
        ...prev,
        error: err instanceof Error ? err : new Error(String(err)),
      }));
      return;
    }

    sessionRef.current = vs;
    const unsubs: (() => void)[] = [];

    unsubs.push(vs.on("cacheProgress", (e) => {
      setState((prev: VideoStreamState) => ({
        ...prev,
        cachedBytes: e.cachedBytes, totalSize: e.totalSize,
        cachedPercent: e.percent, caching: vs.caching,
      }));
    }));
    unsubs.push(vs.on("phaseChange", (e) => {
      setState((prev: VideoStreamState) => ({ ...prev, phase: e.to, loading: e.to === "prefetching" }));
    }));
    unsubs.push(vs.on("complete", (e) => {
      setState((prev: VideoStreamState) => ({
        ...prev, phase: "complete" as VideoSessionPhase,
        cachedBytes: e.totalSize, totalSize: e.totalSize,
        cachedPercent: 1, caching: false, loading: false,
      }));
    }));
    unsubs.push(vs.on("error", (e) => {
      setState((prev: VideoStreamState) => ({ ...prev, error: e.error, loading: false }));
    }));
    unsubs.push(vs.on("prefetchReady", () => {
      setState((prev: VideoStreamState) => ({ ...prev, loading: false }));
    }));

    function onSeeked() {
      if (!videoElRef.current) return;
      vs.onSeek(videoElRef.current.currentTime * 1000);
    }
    function onPlay() { vs.onPlay(); }
    function onPause() { vs.onPause(); }

    async function attach() {
      const video = videoElRef.current;
      if (!video) return;
      setState((prev: VideoStreamState) => ({ ...prev, loading: true }));
      video.addEventListener("seeked", onSeeked);
      video.addEventListener("play", onPlay);
      video.addEventListener("pause", onPause);
      try {
        await vs.attachTo(video);
        setState((prev: VideoStreamState) => ({ ...prev, attached: true }));
        if (autoStart) { vs.startCaching(); setState((prev: VideoStreamState) => ({ ...prev, caching: true })); }
      } catch (err) {
        setState((prev: VideoStreamState) => ({
          ...prev, loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      }
    }

    cleanupRef.current = () => {
      const video = videoElRef.current;
      if (video) {
        video.removeEventListener("seeked", onSeeked);
        video.removeEventListener("play", onPlay);
        video.removeEventListener("pause", onPause);
      }
      unsubs.forEach((u) => u());
      vs.destroy();
      sessionRef.current = null;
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
    startCaching,
    stopCaching,
    destroy,
    session: sessionRef.current,
  };
}
