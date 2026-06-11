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
      } catch {
        video.src = url;
      }
    } else {
      video.src = url;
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

  // Track whether video was playing before a seek so we can auto-resume.
  let wasPlayingBeforeSeek = false;
  // Recovery timer: after we tell the session to seek, if the video is
  // still stuck (not playing) after data should be available, nudge it.
  let seekRecoveryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Whether the <video> already has `marginSec` of contiguous buffered data
   * ahead of the playhead. When true, a stall is NOT a missing-data problem
   * (it's usually Chrome throttling an offscreen/occluded video, or a brief
   * decode hiccup) — so we must NOT hammer onSeek/nudges, which only create
   * event noise and fight the browser. Playback resumes on its own when the
   * element becomes visible again.
   */
  function hasBufferedAhead(marginSec = 0.5): boolean {
    try {
      const t = video.currentTime;
      const b = video.buffered;
      for (let i = 0; i < b.length; i++) {
        if (t >= b.start(i) - 0.15 && t < b.end(i)) {
          return b.end(i) - t >= marginSec;
        }
      }
    } catch { /* buffered access can throw */ }
    return false;
  }

  function clearSeekRecovery(): void {
    if (seekRecoveryTimer) {
      clearTimeout(seekRecoveryTimer);
      seekRecoveryTimer = null;
    }
  }

  function scheduleSeekRecovery(): void {
    clearSeekRecovery();
    seekRecoveryTimer = setTimeout(() => {
      seekRecoveryTimer = null;
      if (destroyed || !videoSession) return;
      // If the video should be playing but is stuck, nudge it
      if (wasPlayingBeforeSeek && (video.paused || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA)) {
        video.play().catch(() => { /* ignore */ });
      }
    }, 1500);
  }

  // Forward seeks to the session. For rapid scrubbing (dragging), we
  // coalesce events. For single clicks we want to respond immediately.
  // Strategy: call onSeek on EVERY seeking event (it's cheap when the
  // target is already buffered), but track the last position to avoid
  // duplicate work for the exact same timestamp.
  let lastSeekTimeMs = -1;
  video.addEventListener("seeking", () => {
    if (!videoSession || destroyed) return;
    const timeMs = Math.round(video.currentTime * 1000);
    if (!wasPlayingBeforeSeek && lastSeekTimeMs === -1) {
      wasPlayingBeforeSeek = !video.paused;
    }
    // Avoid duplicate calls for the same position
    if (timeMs === lastSeekTimeMs) return;
    lastSeekTimeMs = timeMs;
    videoSession.onSeek(timeMs);
    scheduleSeekRecovery();
  });

  // Chrome fires 'seeked' when data is available at the new position.
  video.addEventListener("seeked", () => {
    if (destroyed || !videoSession) return;
    clearSeekRecovery();
    if (wasPlayingBeforeSeek && video.paused) {
      video.play().catch(() => { /* ignore AbortError */ });
    }
    wasPlayingBeforeSeek = false;
    lastSeekTimeMs = -1;
  });

  // 'playing' also signals successful recovery from a seek/stall
  video.addEventListener("playing", () => {
    clearSeekRecovery();
    wasPlayingBeforeSeek = false;
    lastSeekTimeMs = -1;
  });

  // When Chrome can't find data at currentTime it fires 'waiting'.
  // Trigger onSeek so the session feeds the needed fragment.
  video.addEventListener("waiting", () => {
    if (!videoSession || destroyed) return;
    // If the data is already buffered ahead, 'waiting' is a visibility/decode
    // stall (e.g. offscreen throttling) — feeding more won't help and only
    // produces seek noise. Let the browser resume on its own.
    if (hasBufferedAhead()) return;
    const timeMs = Math.round(video.currentTime * 1000);
    videoSession.onSeek(timeMs);
    scheduleSeekRecovery();
  });

  // ── Playhead-stuck detector (hls.js GapController / dash.js pattern) ──
  // If currentTime hasn't moved for STALL_THRESHOLD_MS and the video
  // isn't paused/ended/seeking, the decoder is stuck. Recovery:
  //   1. Trigger onSeek to ensure data is being fed
  //   2. play/pause toggle (dash.js stallSeek=0 pattern)
  //   3. Micro-nudge currentTime (hls.js nudgeBuffer pattern)
  const STALL_CHECK_MS = 250;
  const STALL_THRESHOLD_MS = 1000;
  let lastStallCheckTime = 0;
  let lastStallCheckPos = -1;
  let stallSince = 0;
  let stallNudgeCount = 0;
  let stallTimer: ReturnType<typeof setInterval> | null = null;

  function startStallDetector(): void {
    if (stallTimer) return;
    stallTimer = setInterval(() => {
      if (destroyed || !videoSession) return;
      if (video.paused || video.ended || video.seeking) {
        stallSince = 0;
        return;
      }

      const now = performance.now();
      const pos = video.currentTime;

      if (pos === lastStallCheckPos && lastStallCheckPos >= 0) {
        // Playhead hasn't moved
        if (stallSince === 0) stallSince = now;
        const stalledMs = now - stallSince;

        if (stalledMs >= STALL_THRESHOLD_MS) {
          // If data is already buffered ahead, the playhead is frozen for a
          // non-data reason (Chrome throttles offscreen videos with no audio).
          // Don't seek/nudge — it can't help and just spams events. Reset the
          // stall window so we re-evaluate cleanly once the element resumes.
          if (hasBufferedAhead()) {
            stallSince = now;
            return;
          }

          // Ensure the session is feeding data at this position
          videoSession!.onSeek(Math.round(pos * 1000));

          if (stallNudgeCount === 0) {
            // First attempt: play/pause toggle (dash.js pattern)
            video.pause();
            video.play().catch(() => {});
          } else {
            // Progressive nudge (hls.js pattern)
            video.currentTime += 0.1 * stallNudgeCount;
          }
          stallNudgeCount++;
          stallSince = now; // reset timer for next escalation

          if (stallNudgeCount > 5) {
            emit({ type: "error", error: new Error("Playback stall — unable to recover after multiple attempts"), phase: "playback" });
            stallNudgeCount = 0;
            stallSince = 0;
          }
        }
      } else {
        // Playhead is moving — reset stall state
        stallSince = 0;
        stallNudgeCount = 0;
      }

      lastStallCheckTime = now;
      lastStallCheckPos = pos;
    }, STALL_CHECK_MS);
  }

  function stopStallDetector(): void {
    if (stallTimer) {
      clearInterval(stallTimer);
      stallTimer = null;
    }
  }

  video.addEventListener("playing", () => startStallDetector());
  video.addEventListener("pause", () => { stallSince = 0; stallNudgeCount = 0; });
  video.addEventListener("seeked", () => { stallSince = 0; stallNudgeCount = 0; });

  // ── Public API ──

  async function play(): Promise<void> {
    await setupPromise;
    if (destroyed) return;

    if (videoSession) {
      if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { cleanup(); resolve(); }, 10_000);
          const onReady = () => { cleanup(); resolve(); };
          const onError = () => {
            cleanup();
            reject(video.error ?? new Error("Video element error"));
          };
          function cleanup() {
            clearTimeout(timeout);
            video.removeEventListener("canplay", onReady);
            video.removeEventListener("canplaythrough", onReady);
            video.removeEventListener("error", onError);
          }
          video.addEventListener("canplay", onReady);
          video.addEventListener("canplaythrough", onReady);
          video.addEventListener("error", onError);
        });
      }

      try {
        await video.play();
      } catch (e: any) {
        if (e?.name !== "AbortError") throw e;
      }
      videoSession.onPlay();
    } else {
      await video.play();
    }
  }

  function pause(): void {
    video.pause();
    videoSession?.onPause();
  }

  function seek(timeMs: number): void {
    video.currentTime = timeMs / 1000;
    // The 'seeking' event listener above handles forwarding to
    // videoSession.onSeek() with debouncing.
  }

  function destroy(): void {
    destroyed = true;
    clearSeekRecovery();
    stopStallDetector();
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
