import type {
  VideoSession,
  VideoSessionConfig,
  VideoSessionPhase,
} from "../video/mse-session.js";
import { createVideoSession } from "../video/mse-session.js";
import type { MediaCache, Fetcher } from "../types.js";
import type { Ref, VueApi } from "./types.js";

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

export interface UseVideoStreamResult {
  phase: Ref<VideoSessionPhase>;
  attached: Ref<boolean>;
  caching: Ref<boolean>;
  cachedBytes: Ref<number>;
  totalSize: Ref<number | null>;
  cachedPercent: Ref<number>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  session: Ref<VideoSession | null>;
  attachTo: (el: HTMLVideoElement) => void;
  startCaching: () => void;
  stopCaching: () => void;
  destroy: () => void;
}

/**
 * Vue 3 composable for MSE-based stream-while-caching video playback.
 *
 * Pulls storage and fetcher from the cache instance.
 * Only `mimeType` is required; everything else inherits from the cache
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

  const phase = defaultRef<VideoSessionPhase>("idle");
  const attached = defaultRef(false);
  const caching = defaultRef(false);
  const cachedBytes = defaultRef(0);
  const totalSize = defaultRef<number | null>(null);
  const cachedPercent = defaultRef(0);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);
  const sessionRef = defaultRef<VideoSession | null>(null);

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
    sessionRef.value?.destroy();
    sessionRef.value = null;
    phase.value = "idle";
    attached.value = false;
    caching.value = false;
    loading.value = false;
  }

  function createSession(targetUrl: string) {
    teardown();
    if (!targetUrl) return;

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
      vs = createVideoSession(targetUrl, cfg);
    } catch (err) {
      error.value = err instanceof Error ? err : new Error(String(err));
      return;
    }

    sessionRef.value = vs;

    unsubs.push(
      vs.on("cacheProgress", (e) => {
        cachedBytes.value = e.cachedBytes;
        totalSize.value = e.totalSize;
        cachedPercent.value = e.percent;
        caching.value = vs.caching;
      })
    );
    unsubs.push(
      vs.on("phaseChange", (e) => {
        phase.value = e.to;
        loading.value = e.to === "prefetching";
      })
    );
    unsubs.push(
      vs.on("complete", (e) => {
        phase.value = "complete";
        cachedBytes.value = e.totalSize;
        totalSize.value = e.totalSize;
        cachedPercent.value = 1;
        caching.value = false;
        loading.value = false;
      })
    );
    unsubs.push(
      vs.on("error", (e) => {
        error.value = e.error;
        loading.value = false;
      })
    );
    unsubs.push(
      vs.on("prefetchReady", () => {
        loading.value = false;
      })
    );

    if (videoEl) doAttach(vs, videoEl);
  }

  async function doAttach(vs: VideoSession, el: HTMLVideoElement) {
    loading.value = true;
    onSeeked = () => vs.onSeek(el.currentTime * 1000);
    onPlayHandler = () => vs.onPlay();
    onPauseHandler = () => vs.onPause();
    el.addEventListener("seeked", onSeeked);
    el.addEventListener("play", onPlayHandler);
    el.addEventListener("pause", onPauseHandler);

    try {
      await vs.attachTo(el);
      attached.value = true;
      if (autoStart) {
        vs.startCaching();
        caching.value = true;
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
    cachedBytes,
    totalSize,
    cachedPercent,
    loading,
    error,
    session: sessionRef,
    attachTo(el: HTMLVideoElement) {
      videoEl = el;
      const vs = sessionRef.value;
      if (vs) doAttach(vs, el);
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
