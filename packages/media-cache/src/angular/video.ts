import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
  Fetcher,
} from "../types.js";
import type {
  VideoSession,
  VideoSessionConfig,
  VideoSessionPhase,
} from "../video/mse-session.js";
import { createVideoSession } from "../video/mse-session.js";
import { CacheObservable, type Observer } from "./observable.js";
import { MediaCacheService } from "./service.js";

/**
 * Resolves a video URL through the cache and returns a local blob URI.
 * For MSE-based stream-while-caching, use `videoStream()` instead.
 *
 * ```typescript
 * this.cacheService.getVideo(videoUrl).subscribe(result => {
 *   this.videoSrc = result.uri;
 * });
 * ```
 */
MediaCacheService.prototype.getVideo = function (
  this: MediaCacheService,
  url: string,
  options?: CacheRequestOptions
): CacheObservable<CacheResult> {
  return this.get(url, options);
};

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

export interface VideoStreamHandle {
  state$: CacheObservable<VideoStreamState>;
  attachTo(el: HTMLVideoElement): Promise<void>;
  startCaching(): void;
  stopCaching(): void;
  destroy(): void;
  getSession(): VideoSession | null;
}

/**
 * Creates an MSE-based stream-while-caching video session.
 *
 * Pulls storage and fetcher from the cache instance.
 * Only `mimeType` is required; everything else inherits from the cache.
 *
 * ```typescript
 * const handle = this.cacheService.videoStream(videoUrl, { mimeType: 'video/webm; codecs="vp9"' });
 * handle.state$.subscribe(state => this.streamState = state);
 *
 * ngAfterViewInit() {
 *   handle.attachTo(this.videoElement.nativeElement);
 * }
 * ```
 */
MediaCacheService.prototype.videoStream = function (
  this: MediaCacheService,
  url: string,
  options: VideoStreamOptions
): VideoStreamHandle {
  const cache = (this as any).cache as MediaCache;
  const autoStart = options.autoStart !== false;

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

  let vs: VideoSession | null = null;
  let currentState: VideoStreamState = {
    phase: "idle",
    attached: false,
    caching: false,
    cachedBytes: 0,
    totalSize: null,
    cachedPercent: 0,
    loading: false,
    error: null,
  };

  try {
    vs = createVideoSession(url, cfg);
  } catch (err) {
    currentState = { ...currentState, error: err instanceof Error ? err : new Error(String(err)) };
  }

  const stateListeners = new Set<Observer<VideoStreamState>>();
  function emit(patch: Partial<VideoStreamState>) {
    currentState = { ...currentState, ...patch };
    for (const obs of stateListeners) obs.next?.(currentState);
  }

  const eventUnsubs: (() => void)[] = [];
  if (vs) {
    const session = vs;
    eventUnsubs.push(session.on("cacheProgress", (e) => {
      emit({ cachedBytes: e.cachedBytes, totalSize: e.totalSize, cachedPercent: e.percent, caching: session.caching });
    }));
    eventUnsubs.push(session.on("phaseChange", (e) => {
      emit({ phase: e.to, loading: e.to === "prefetching" });
    }));
    eventUnsubs.push(session.on("complete", (e) => {
      emit({ phase: "complete", cachedBytes: e.totalSize, totalSize: e.totalSize, cachedPercent: 1, caching: false, loading: false });
    }));
    eventUnsubs.push(session.on("error", (e) => {
      emit({ error: e.error, loading: false });
    }));
    eventUnsubs.push(session.on("prefetchReady", () => { emit({ loading: false }); }));
  }

  let onSeeked: (() => void) | null = null;
  let onPlayHandler: (() => void) | null = null;
  let onPauseHandler: (() => void) | null = null;
  let videoEl: HTMLVideoElement | null = null;

  return {
    state$: new CacheObservable<VideoStreamState>((observer) => {
      stateListeners.add(observer);
      observer.next?.(currentState);
      return { unsubscribe: () => stateListeners.delete(observer) };
    }),

    async attachTo(el: HTMLVideoElement) {
      if (!vs) throw new Error("VideoSession creation failed");
      videoEl = el;
      emit({ loading: true });

      onSeeked = () => vs!.onSeek(el.currentTime * 1000);
      onPlayHandler = () => vs!.onPlay();
      onPauseHandler = () => vs!.onPause();
      el.addEventListener("seeked", onSeeked);
      el.addEventListener("play", onPlayHandler);
      el.addEventListener("pause", onPauseHandler);

      await vs.attachTo(el);
      emit({ attached: true });
      if (autoStart) { vs.startCaching(); emit({ caching: true }); }
    },

    startCaching() { vs?.startCaching(); emit({ caching: true }); },
    stopCaching() { vs?.stopCaching(); emit({ caching: false }); },

    destroy() {
      if (videoEl && onSeeked) {
        videoEl.removeEventListener("seeked", onSeeked);
        videoEl.removeEventListener("play", onPlayHandler!);
        videoEl.removeEventListener("pause", onPauseHandler!);
      }
      eventUnsubs.forEach((u) => u());
      vs?.destroy();
      vs = null;
    },

    getSession() { return vs; },
  };
};

declare module "./service.js" {
  interface MediaCacheService {
    getVideo(url: string, options?: CacheRequestOptions): CacheObservable<CacheResult>;
    videoStream(url: string, options: VideoStreamOptions): VideoStreamHandle;
  }
}
