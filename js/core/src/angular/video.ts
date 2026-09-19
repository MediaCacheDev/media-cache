import type {
  CacheRequestOptions,
  CachedMedia,
  Fetcher,
  RetryConfig,
  StreamHandle,
  StreamOptions,
  StreamCacheProgressEvent,
} from "../types.js";
import type {
  VideoSession,
  VideoSessionPhase,
} from "../video/mse-session.js";
import { CacheObservable, type Observer } from "./observable.js";
import { MediaCacheService } from "./service.js";
import type { MediaCache } from "../media-cache.js";

/**
 * Resolves a video URL through the cache and returns a local blob URI.
 * For MSE-based stream-while-caching, use `videoStream()` instead.
 *
 * ```typescript
 * this.cacheService.getVideo(videoUrl).subscribe(result => {
 *   this.videoSrc = result.src;
 * });
 * ```
 */
MediaCacheService.prototype.getVideo = function (
  this: MediaCacheService,
  url: string,
  options?: CacheRequestOptions
): CacheObservable<CachedMedia> {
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
  /** Per-request retry policy for range/probe fetches (merged over the cache default). */
  retry?: RetryConfig;
  /** External abort signal - cancels in-flight fetches + retry backoff. */
  signal?: AbortSignal;
  autoStart?: boolean;
  /**
   * Opt-in cache-progress callback. Subscribed **only** when provided - progress
   * is otherwise never computed/emitted (avoids per-tick churn). For reactive
   * progress, subscribe via the handle's `getHandle()`.
   */
  onProgress?: (e: StreamCacheProgressEvent) => void;
}

export interface VideoStreamState {
  phase: VideoSessionPhase;
  attached: boolean;
  caching: boolean;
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
  /** Underlying `StreamHandle` for imperative ops / opt-in subscriptions. */
  getHandle(): StreamHandle | null;
}

/**
 * Creates an MSE-based stream-while-caching video session.
 *
 * Backed by `cache.stream()`: registers the video as a first-class cache entry,
 * warms the head, then `handle.attach()`es the MSE feed (with the shared
 * stall/seek robustness layer). Pulls storage and fetcher from the cache
 * instance. Only `mimeType` is required; everything else inherits from the cache.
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
  const onProgress = options.onProgress;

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

  let vs: VideoSession | null = null;
  let handle: StreamHandle | null = null;
  let currentState: VideoStreamState = {
    phase: "idle",
    attached: false,
    caching: false,
    loading: false,
    error: null,
  };

  const stateListeners = new Set<Observer<VideoStreamState>>();
  function emit(patch: Partial<VideoStreamState>) {
    currentState = { ...currentState, ...patch };
    for (const obs of stateListeners) obs.next?.(currentState);
  }

  try {
    handle = cache.stream(url, streamOptions);
  } catch (err) {
    currentState = { ...currentState, error: err instanceof Error ? err : new Error(String(err)) };
  }

  const eventUnsubs: (() => void)[] = [];
  if (handle) {
    const h = handle;
    // Opt-in only: subscribe to cacheProgress solely when onProgress is given.
    if (onProgress) {
      eventUnsubs.push(h.on("cacheProgress", (e) => onProgress(e)));
    }
    eventUnsubs.push(h.on("phaseChange", (e) => {
      emit({ phase: e.to, loading: e.to === "prefetching" });
    }));
    eventUnsubs.push(h.on("complete", () => {
      emit({ phase: "complete", caching: false, loading: false });
    }));
    eventUnsubs.push(h.on("error", (e) => {
      emit({ error: e.error, loading: false });
    }));
    eventUnsubs.push(h.on("prefetchReady", () => { emit({ loading: false }); }));
  }

  return {
    state$: new CacheObservable<VideoStreamState>((observer) => {
      stateListeners.add(observer);
      observer.next?.(currentState);
      return { unsubscribe: () => stateListeners.delete(observer) };
    }),

    async attachTo(el: HTMLVideoElement) {
      if (!handle) throw new Error("Video stream creation failed");
      emit({ loading: true });
      // attach() wires the playback robustness layer (seek/play/pause +
      // stall recovery) itself, and auto-starts caching.
      vs = await handle.attach(el);
      emit({ attached: true });
      if (autoStart) {
        emit({ caching: true });
      } else {
        vs?.stopCaching();
        emit({ caching: false });
      }
    },

    startCaching() { vs?.startCaching(); emit({ caching: true }); },
    stopCaching() { vs?.stopCaching(); emit({ caching: false }); },

    destroy() {
      eventUnsubs.forEach((u) => u());
      handle?.cancel();
      handle = null;
      vs = null;
    },

    getSession() { return vs; },
    getHandle() { return handle; },
  };
};

declare module "./service.js" {
  interface MediaCacheService {
    getVideo(url: string, options?: CacheRequestOptions): CacheObservable<CachedMedia>;
    videoStream(url: string, options: VideoStreamOptions): VideoStreamHandle;
  }
}
