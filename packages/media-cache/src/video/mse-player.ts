/**
 * High-level MSE video player.
 *
 * Wraps createVideoSession + a <video> element into a single, reusable
 * abstraction that handles:
 *   - MSE setup with fMP4 transmuxing
 *   - Play with canplay waiting
 *   - Seek with debouncing and concurrency guard (native scrubber aware)
 *   - Cache progress and playback events
 *   - Graceful fallback to native <video src="..."> when MSE isn't needed
 *
 * This module is framework-agnostic. Capacitor, React Native Web,
 * Flutter Web, or vanilla JS all delegate to createMsePlayer().
 */

import type { CacheStrategy, ByteRange, MediaCache } from "../types.js";
import { createVideoSession } from "./mse-session.js";
import type { VideoSession, VideoSessionConfig } from "./mse-session.js";
import { createPlaybackController } from "./playback-controller.js";
import type { PlaybackController } from "./playback-controller.js";

// ─── Public Types ──────────────────────────────────────────────

export interface MsePlayerConfig {
  url: string;
  /**
   * MediaCache instance. The player uses the cache's storage, fetcher, and
   * default strategy — ensuring the video belongs to that cache and obeys
   * its rules (eviction, strategies, etc.).
   */
  cache: MediaCache;
  /** Full MIME type with codecs (e.g. 'video/mp4; codecs="avc1.42E01E,mp4a.40.2"').
   *  When provided, MSE path is used. Otherwise falls back to native <video>. */
  mimeType?: string;
  cacheKey?: string;
  /** Override the cache's default strategy for this video. */
  strategy?: CacheStrategy;
  /** Extra VideoSession config (chunkSize, feedInterval, etc.) */
  sessionConfig?: Partial<Omit<VideoSessionConfig, "cache" | "mimeType" | "cacheKey" | "strategy">>;
}

export type MsePlayerEventType =
  | "timeupdate"
  | "playing"
  | "pause"
  | "ended"
  | "error"
  | "cacheProgress"
  | "seekStart"
  | "seekComplete"
  | "complete";

export interface MsePlayerTimeEvent {
  type: "timeupdate" | "playing" | "pause" | "ended";
  currentTime: number;
  duration: number;
  isPlaying: boolean;
}

export interface MsePlayerErrorEvent {
  type: "error";
  error: Error;
  phase?: string;
}

export interface MsePlayerCacheEvent {
  type: "cacheProgress";
  cachedBytes: number;
  totalSize: number;
  percent: number;
  ranges: ByteRange[];
}

export interface MsePlayerSeekEvent {
  type: "seekStart" | "seekComplete";
  timeMs: number;
}

export interface MsePlayerCompleteEvent {
  type: "complete";
  totalSize: number;
}

export type MsePlayerEvent =
  | MsePlayerTimeEvent
  | MsePlayerErrorEvent
  | MsePlayerCacheEvent
  | MsePlayerSeekEvent
  | MsePlayerCompleteEvent;

export type MsePlayerListener = (event: MsePlayerEvent) => void;

export interface MsePlayer {
  /** The underlying <video> element. Add it to the DOM yourself. */
  readonly video: HTMLVideoElement;
  /** The underlying VideoSession (null for native playback). */
  readonly videoSession: VideoSession | null;
  /** Whether MSE mode is active. */
  readonly isMse: boolean;
  /** Whether the video is currently playing. */
  readonly playing: boolean;
  /** Total file size from the streaming session (0 if unknown). */
  readonly totalSize: number;
  /** Buffered byte ranges from the streaming session. */
  getBufferedRanges(): Promise<ByteRange[]>;

  /** Start or resume playback. Waits for canplay if needed. */
  play(): Promise<void>;
  /** Pause playback. */
  pause(): void;
  /**
   * Seek to a time in milliseconds. Debounced internally to handle
   * rapid native scrubber events. Also triggers seek-ahead caching.
   */
  seek(timeMs: number): void;
  /** Stop everything and release resources. */
  destroy(): void;

  /** Subscribe to events. Returns an unsubscribe function. */
  on(listener: MsePlayerListener): () => void;
  /** Subscribe to a specific event type. */
  on(type: MsePlayerEventType, listener: MsePlayerListener): () => void;
}

// ─── Factory ───────────────────────────────────────────────────

export function createMsePlayer(config: MsePlayerConfig): MsePlayer {
  const {
    url,
    cache: cacheInstance,
    mimeType,
    cacheKey = url,
    strategy,
    sessionConfig = {},
  } = config;

  const listeners = new Set<MsePlayerListener>();
  const typedListeners = new Map<string, Set<MsePlayerListener>>();
  let destroyed = false;

  // Create video element. Use `height: auto` so the element collapses to
  // its intrinsic aspect ratio inside any container — otherwise containers
  // that only constrain `max-height` end up with a 0-px tall element and
  // the native controls render off-screen.
  const video = document.createElement("video");
  video.style.width = "100%";
  video.style.height = "auto";
  video.style.maxHeight = "100%";
  video.style.display = "block";
  video.style.objectFit = "contain";
  video.style.backgroundColor = "#000";
  video.setAttribute("playsinline", "");
  video.controls = true;

  let videoSession: VideoSession | null = null;
  let controller: PlaybackController | null = null;
  let useMse = false;

  function emit(event: MsePlayerEvent): void {
    for (const fn of listeners) {
      try { fn(event); } catch { /* listener error */ }
    }
    const set = typedListeners.get(event.type);
    if (set) {
      for (const fn of set) {
        try { fn(event); } catch { /* listener error */ }
      }
    }
  }

  // ── MSE or native setup ──

  const setupPromise = (async () => {
    if (mimeType && typeof MediaSource !== "undefined") {
      try {
        const vs = createVideoSession(url, {
          cache: cacheInstance,
          mimeType,
          cacheKey,
          strategy,
          ...sessionConfig,
        });

        vs.on("error", (evt) => {
          emit({ type: "error", error: evt.error, phase: evt.phase });
        });

        vs.on("cacheProgress", (evt) => {
          emit({
            type: "cacheProgress",
            cachedBytes: evt.cachedBytes,
            totalSize: evt.totalSize,
            percent: evt.percent,
            ranges: evt.ranges,
          });
        });

        vs.on("seekStart", (evt) => {
          emit({ type: "seekStart", timeMs: evt.timeMs });
        });

        vs.on("seekComplete", (evt) => {
          emit({ type: "seekComplete", timeMs: evt.timeMs });
        });

        vs.on("complete", (evt) => {
          emit({ type: "complete", totalSize: evt.totalSize });
        });

        await vs.attachTo(video);
        vs.startCaching();

        videoSession = vs;
        useMse = true;
        controller = createPlaybackController(video, {
          session: vs,
          onError: (error, phase) => emit({ type: "error", error, phase }),
        });
      } catch {
        video.src = url;
        controller = createPlaybackController(video, {});
      }
    } else {
      video.src = url;
      controller = createPlaybackController(video, {});
    }
  })();

  // ── Video element event wiring ──

  function emitTimeEvent(type: MsePlayerTimeEvent["type"]): void {
    const dur = video.duration;
    emit({
      type,
      currentTime: video.currentTime || 0,
      duration: dur && !isNaN(dur) ? dur : 0,
      isPlaying: !video.paused && !video.ended,
    });
  }

  video.addEventListener("timeupdate", () => emitTimeEvent("timeupdate"));
  video.addEventListener("playing", () => emitTimeEvent("playing"));
  video.addEventListener("pause", () => emitTimeEvent("pause"));
  video.addEventListener("ended", () => emitTimeEvent("ended"));
  video.addEventListener("loadedmetadata", () => emitTimeEvent("timeupdate"));

  // Feed-aware seeking + playhead-stuck recovery live in the shared
  // PlaybackController (created in setupPromise above). Transport methods
  // below delegate to it.

  // ── Public API ──

  async function play(): Promise<void> {
    await setupPromise;
    if (destroyed) return;
    if (controller) {
      await controller.play();
    } else {
      await video.play();
    }
  }

  function pause(): void {
    if (controller) controller.pause();
    else video.pause();
  }

  function seek(timeMs: number): void {
    if (controller) controller.seek(timeMs);
    else video.currentTime = timeMs / 1000;
  }

  function destroy(): void {
    destroyed = true;
    controller?.destroy();
    controller = null;
    videoSession?.destroy();
    videoSession = null;
    video.pause();
    video.removeAttribute("src");
    video.load();
    listeners.clear();
    typedListeners.clear();
  }

  async function getBufferedRanges(): Promise<ByteRange[]> {
    if (videoSession) {
      return videoSession.session.getBufferedRanges();
    }
    return [];
  }

  function on(
    typeOrListener: MsePlayerEventType | MsePlayerListener,
    listener?: MsePlayerListener,
  ): () => void {
    if (typeof typeOrListener === "function") {
      listeners.add(typeOrListener);
      return () => listeners.delete(typeOrListener);
    }
    const type = typeOrListener;
    const fn = listener!;
    let set = typedListeners.get(type);
    if (!set) {
      set = new Set();
      typedListeners.set(type, set);
    }
    set.add(fn);
    return () => set!.delete(fn);
  }

  return {
    get video() { return video; },
    get videoSession() { return videoSession; },
    get isMse() { return useMse; },
    get playing() { return !video.paused && !video.ended; },
    get totalSize() {
      return videoSession?.session?.totalSize ?? 0;
    },
    getBufferedRanges,
    play,
    pause,
    seek,
    destroy,
    on: on as MsePlayer["on"],
  };
}
