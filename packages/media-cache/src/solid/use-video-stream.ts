import { createSignal, createEffect, onCleanup } from "solid-js";
import type {
  VideoSession,
  VideoSessionConfig,
  VideoSessionPhase,
} from "../video/mse-session.js";
import { createVideoSession } from "../video/mse-session.js";
import type { Fetcher } from "../types.js";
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
 * Pulls storage and fetcher from the nearest CacheProvider context.
 * Only `mimeType` is required; everything else inherits from the cache
 * and can be overridden per-item.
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
  let unsubs: (() => void)[] = [];
  let onSeeked: (() => void) | null = null;
  let onPlayHandler: (() => void) | null = null;
  let onPauseHandler: (() => void) | null = null;

  function teardown() {
    if (videoEl && onSeeked) {
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("play", onPlayHandler!);
      videoEl.removeEventListener("pause", onPauseHandler!);
    }
    unsubs.forEach((u) => u());
    unsubs = [];
    currentSession()?.destroy();
    setCurrentSession(null);
    setState(INITIAL_STATE);
  }

  function wireSession(vs: VideoSession) {
    unsubs.push(
      vs.on("cacheProgress", (e) => {
        setState((prev) => ({
          ...prev,
          cachedBytes: e.cachedBytes,
          totalSize: e.totalSize,
          cachedPercent: e.percent,
          ranges: e.ranges,
          caching: vs.caching,
        }));
      })
    );

    unsubs.push(
      vs.on("phaseChange", (e) => {
        setState((prev) => ({
          ...prev,
          phase: e.to,
          loading: e.to === "prefetching",
        }));
      })
    );

    unsubs.push(
      vs.on("complete", (e) => {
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
      vs.on("error", (e) => {
        setState((prev) => ({ ...prev, error: e.error, loading: false }));
      })
    );

    unsubs.push(
      vs.on("prefetchReady", () => {
        setState((prev) => ({ ...prev, loading: false }));
      })
    );
  }

  function wireVideoEvents(vs: VideoSession, el: HTMLVideoElement) {
    onSeeked = () => vs.onSeek(el.currentTime * 1000);
    onPlayHandler = () => vs.onPlay();
    onPauseHandler = () => vs.onPause();
    el.addEventListener("seeked", onSeeked);
    el.addEventListener("play", onPlayHandler);
    el.addEventListener("pause", onPauseHandler);
  }

  async function doAttach(vs: VideoSession, el: HTMLVideoElement) {
    setState((prev) => ({ ...prev, loading: true }));
    wireVideoEvents(vs, el);
    try {
      await vs.attachTo(el);
      setState((prev) => ({ ...prev, attached: true }));
      if (autoStart) {
        vs.startCaching();
        setState((prev) => ({ ...prev, caching: true }));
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

    const sessionConfig: VideoSessionConfig = {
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
      vs = createVideoSession(currentUrl, sessionConfig);
    } catch (err) {
      setState((prev) => ({
        ...prev,
        error: err instanceof Error ? err : new Error(String(err)),
      }));
      return;
    }

    setCurrentSession(vs);
    wireSession(vs);

    if (videoEl) {
      doAttach(vs, videoEl);
    }
  });

  onCleanup(teardown);

  return {
    state,
    attachTo(el: HTMLVideoElement) {
      videoEl = el;
      const vs = currentSession();
      if (vs) doAttach(vs, el);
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
