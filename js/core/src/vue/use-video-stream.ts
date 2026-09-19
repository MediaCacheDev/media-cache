import type { VideoSession, VideoSessionPhase } from "../video/mse-session.js";
import type {
  Fetcher,
  RetryConfig,
  StreamHandle,
  StreamOptions,
  StreamCacheProgressEvent,
} from "../types.js";
import type { Ref, VueApi } from "./types.js";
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
   * progress is otherwise never computed/returned (avoids per-tick reactivity).
   * Prefer `onCacheProgress` for cross-platform clarity (RN's component
   * `onProgress` reports playback, not cache).
   */
  onCacheProgress?: (e: StreamCacheProgressEvent) => void;
  /** Alias of {@link onCacheProgress}. */
  onProgress?: (e: StreamCacheProgressEvent) => void;
}

export interface UseVideoStreamResult {
  phase: Ref<VideoSessionPhase>;
  attached: Ref<boolean>;
  caching: Ref<boolean>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  session: Ref<VideoSession | null>;
  /** Underlying `StreamHandle` for imperative ops / opt-in subscriptions. */
  handle: Ref<StreamHandle | null>;
  attachTo: (el: HTMLVideoElement) => void;
  startCaching: () => void;
  stopCaching: () => void;
  destroy: () => void;
}

/**
 * Vue 3 composable for MSE-based stream-while-caching video playback.
 *
 * Backed by `cache.stream()`: registers the video as a first-class cache entry,
 * warms the head, then `handle.attach()`es the MSE feed (with the shared
 * stall/seek robustness layer). Pulls storage and fetcher from the cache
 * instance. Only `mimeType` is required; everything else inherits from the cache
 * and can be overridden per-item.
 *
 * ```vue
 * <script setup>
 * import { useVideoStream } from "media-cache/vue"
 * const stream = useVideoStream(cache, videoUrl, { mimeType: 'video/webm; codecs="vp9"' }, vue)
 * onMounted(() => stream.attachTo(videoRef.value))
 * </script>
 * ```
 */
export function useVideoStream(
  cache: MediaCache,
  url: string | Ref<string>,
  options: VideoStreamOptions,
  vue?: VueApi
): UseVideoStreamResult {
  const resolvedUrl = typeof url === "string" ? url : url.value;
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };
  const autoStart = options.autoStart !== false;
  const onProgress = options.onCacheProgress ?? options.onProgress;

  const phase = defaultRef<VideoSessionPhase>("idle");
  const attached = defaultRef(false);
  const caching = defaultRef(false);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);
  const sessionRef = defaultRef<VideoSession | null>(null);
  const handleRef = defaultRef<StreamHandle | null>(null);

  let videoEl: HTMLVideoElement | null = null;
  let currentHandle: StreamHandle | null = null;
  let unsubs: (() => void)[] = [];

  function teardown() {
    unsubs.forEach((u) => u());
    unsubs = [];
    currentHandle?.cancel();
    currentHandle = null;
    sessionRef.value = null;
    handleRef.value = null;
    phase.value = "idle";
    attached.value = false;
    caching.value = false;
    loading.value = false;
  }

  function createSession(targetUrl: string) {
    teardown();
    if (!targetUrl) return;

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
      handle = cache.stream(targetUrl, streamOptions);
    } catch (err) {
      error.value = err instanceof Error ? err : new Error(String(err));
      return;
    }

    currentHandle = handle;
    handleRef.value = handle;

    // Opt-in only: subscribe to cacheProgress solely when onProgress is given.
    if (onProgress) {
      unsubs.push(handle.on("cacheProgress", (e) => onProgress(e)));
    }
    unsubs.push(
      handle.on("phaseChange", (e) => {
        phase.value = e.to;
        loading.value = e.to === "prefetching";
      })
    );
    unsubs.push(
      handle.on("complete", () => {
        phase.value = "complete";
        caching.value = false;
        loading.value = false;
      })
    );
    unsubs.push(
      handle.on("error", (e) => {
        error.value = e.error;
        loading.value = false;
      })
    );
    unsubs.push(
      handle.on("prefetchReady", () => {
        loading.value = false;
      })
    );

    if (videoEl) doAttach(handle, videoEl);
  }

  async function doAttach(handle: StreamHandle, el: HTMLVideoElement) {
    loading.value = true;
    try {
      // attach() wires the playback robustness layer (seek/play/pause +
      // stall recovery) itself, and auto-starts caching.
      const vs = await handle.attach(el);
      sessionRef.value = vs;
      attached.value = true;
      if (autoStart) {
        caching.value = true;
      } else {
        vs?.stopCaching();
        caching.value = false;
      }
    } catch (err) {
      loading.value = false;
      error.value = err instanceof Error ? err : new Error(String(err));
    }
  }

  createSession(resolvedUrl);

  if (vue && typeof url !== "string") {
    vue.watch(url, () => createSession(url.value));
    vue.onUnmounted(teardown);
  }

  return {
    phase,
    attached,
    caching,
    loading,
    error,
    session: sessionRef,
    handle: handleRef,
    attachTo(el: HTMLVideoElement) {
      videoEl = el;
      if (currentHandle) doAttach(currentHandle, el);
    },
    startCaching() {
      sessionRef.value?.startCaching();
      caching.value = true;
    },
    stopCaching() {
      sessionRef.value?.stopCaching();
      caching.value = false;
    },
    destroy: teardown,
  };
}
