/**
 * Playback controller — the MSE robustness + transport layer, decoupled from
 * element creation so it backs `cache.stream().attach()` (and the SW/native
 * path, where `session` is null).
 *
 * Given an existing `<video>` element and (optionally) the `VideoSession`
 * feeding it via MSE, this:
 *   - forwards the element's seek/stall signals to `session.onSeek/onPlay/onPause`
 *   - runs a playhead-stuck detector + seek-recovery (hls.js/dash.js patterns)
 *   - exposes `play()` / `pause()` / `seek()` that work for BOTH the MSE path
 *     and the native/SW path (where `session` is null — the browser pipeline
 *     handles stalls/seeking, so the robustness loops stay dormant).
 *
 * It does NOT create the element, emit player events, or own the session
 * lifecycle — the caller does. `destroy()` only detaches what it added.
 */

import type { VideoSession } from "./mse-session.js";

export interface PlaybackController {
  /** Start/resume playback. On MSE, waits for `canplay` then calls `onPlay`. */
  play(): Promise<void>;
  /** Pause playback (and the MSE download loop when `pauseOnPause`). */
  pause(): void;
  /** Seek to a time in ms. The element's `seeking` event drives the session. */
  seek(timeMs: number): void;
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  /** Detach listeners + timers. Does not touch the session or the element src. */
  destroy(): void;
}

export interface PlaybackControllerConfig {
  /**
   * The MSE session feeding the element, if any. When null/undefined the
   * controller runs in "native" mode (plain element control, no feed wiring) —
   * used for the SW pull path and native `<video src>` fallback.
   */
  session?: VideoSession | null;
  /** Reported when playback can't recover after repeated nudges. */
  onError?: (error: Error, phase: string) => void;
}

export function createPlaybackController(
  video: HTMLVideoElement,
  config: PlaybackControllerConfig = {},
): PlaybackController {
  const { session = null, onError } = config;
  let destroyed = false;

  const cleanups: Array<() => void> = [];
  function listen<K extends keyof HTMLMediaElementEventMap>(
    type: K,
    handler: (ev: HTMLMediaElementEventMap[K]) => void,
  ): void {
    video.addEventListener(type, handler as EventListener);
    cleanups.push(() => video.removeEventListener(type, handler as EventListener));
  }

  // ── Native mode: no session to feed, the browser/SW handles everything ──
  if (!session) {
    return {
      play: () => video.play().catch((e: any) => {
        if (e?.name !== "AbortError") throw e;
      }) as Promise<void>,
      pause: () => video.pause(),
      seek: (timeMs: number) => {
        video.currentTime = timeMs / 1000;
      },
      get playing() { return !video.paused && !video.ended; },
      get currentTime() { return video.currentTime || 0; },
      get duration() {
        const d = video.duration;
        return d && !isNaN(d) ? d : 0;
      },
      destroy() {
        destroyed = true;
        for (const c of cleanups) c();
        cleanups.length = 0;
      },
    };
  }

  // ── MSE mode: feed-aware seeking + stall recovery ──

  let wasPlayingBeforeSeek = false;
  let seekRecoveryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Whether the element already has `marginSec` of contiguous buffered data
   * ahead of the playhead.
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

  /**
   * Whether a stalled playhead is the browser's business rather than ours.
   *
   * Buffered data ahead of the playhead does not establish that on its own,
   * which is what this used to assume. Two things break the inference: a
   * pipeline that has under-run reports `readyState` below HAVE_FUTURE_DATA
   * while `buffered` still shows seconds of data, and the buffered ranges are
   * coalesced across holes shorter than about two frame durations — so a hole
   * the decoder cannot cross does not appear as a hole at all.
   *
   * Both held for a stall that sat at 8.9s with 2.06s buffered ahead,
   * readyState 2 and no error. Vetoing on the margin alone made it permanent:
   * the playhead never moved, so the margin never shrank, so recovery never
   * ran, and the fetch window (anchored on the playhead) stopped advancing
   * too. A single 1 ms nudge cleared it and playback ran to the end.
   *
   * The throttling this veto exists for looks different: Chrome stops
   * advancing an occluded video with readyState at HAVE_ENOUGH_DATA, having
   * decided it has plenty. That is the case worth leaving alone.
   */
  function browserIsHoldingPlayback(marginSec = 0.5): boolean {
    return (
      hasBufferedAhead(marginSec) &&
      video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
    );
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
      if (destroyed) return;
      if (wasPlayingBeforeSeek && (video.paused || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA)) {
        video.play().catch(() => { /* ignore */ });
      }
    }, 1500);
  }

  // Forward seeks to the session. Cheap when the target is already buffered;
  // tracked to avoid duplicate work for the same timestamp.
  let lastSeekTimeMs = -1;
  listen("seeking", () => {
    if (destroyed) return;
    const timeMs = Math.round(video.currentTime * 1000);
    if (!wasPlayingBeforeSeek && lastSeekTimeMs === -1) {
      wasPlayingBeforeSeek = !video.paused;
    }
    if (timeMs === lastSeekTimeMs) return;
    lastSeekTimeMs = timeMs;
    session.onSeek(timeMs);
    scheduleSeekRecovery();
  });

  listen("seeked", () => {
    if (destroyed) return;
    clearSeekRecovery();
    if (wasPlayingBeforeSeek && video.paused) {
      video.play().catch(() => { /* ignore AbortError */ });
    }
    wasPlayingBeforeSeek = false;
    lastSeekTimeMs = -1;
  });

  listen("playing", () => {
    clearSeekRecovery();
    wasPlayingBeforeSeek = false;
    lastSeekTimeMs = -1;
  });

  // Drive the feed from the element's OWN transport events too, so native
  // `<video controls>` (which bypasses controller.play()) still resumes the
  // progressive download loop. onPlay/onPause are safe to call repeatedly.
  listen("play", () => session.onPlay());
  listen("pause", () => session.onPause());

  // When Chrome can't find data at currentTime it fires 'waiting'. Trigger
  // onSeek so the session feeds the needed fragment (unless it's a visibility
  // stall with data already buffered ahead).
  listen("waiting", () => {
    if (destroyed) return;
    if (browserIsHoldingPlayback()) return;
    // Nothing to fetch past the end, so asking for it just churns the session.
    if (atEndOfMedia()) return;
    const timeMs = Math.round(video.currentTime * 1000);
    session.onSeek(timeMs);
    scheduleSeekRecovery();
  });

  // ── Playhead-stuck detector (hls.js GapController / dash.js pattern) ──
  const STALL_CHECK_MS = 250;
  const STALL_THRESHOLD_MS = 1000;
  const MAX_STALL_NUDGES = 5;
  /**
   * How close to `duration` counts as "the end". Generous enough to cover a
   * duration that overshoots the last sample by a frame or two, which is
   * common: the container rounds up, or MSE derives duration from appended
   * segment timestamps.
   */
  const END_OF_MEDIA_EPSILON_SEC = 0.25;
  /**
   * Below this, `duration` is not yet a statement about where the media ends.
   * On MSE it grows with appends — nothing sets it up front — so a stream a
   * fragment or two in reads as a fraction of a second long, and the playhead
   * is by definition close to that. Without the floor, a stall during startup
   * would look exactly like a stall at the end.
   */
  const END_OF_MEDIA_MIN_DURATION_SEC = 1;
  let lastStallCheckPos = -1;
  let stallSince = 0;
  let stallNudgeCount = 0;
  /**
   * Set once recovery has been given up on, and cleared only when the playhead
   * actually moves again (or a seek/pause resets the detector). Without it the
   * nudge count reset after reporting the error, so an unrecoverable stall —
   * a missing tail, most often — looped: five nudges, an error, reset, five
   * more, forever, each one forwarding an `onSeek` for the same timestamp.
   */
  let stallGaveUp = false;
  let stallTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Whether the playhead sits at the end of the media. There is nothing ahead
   * to fetch or seek to, so a stall here is playback finishing rather than a
   * gap to recover from — nudging only fights the element. Normally 'ended'
   * fires and the check below never gets this far; this covers a duration that
   * reads slightly past the last frame, where it never will.
   */
  function atEndOfMedia(): boolean {
    const d = video.duration;
    if (!d || isNaN(d) || !isFinite(d)) return false;
    if (d < END_OF_MEDIA_MIN_DURATION_SEC) return false;
    return video.currentTime >= d - END_OF_MEDIA_EPSILON_SEC;
  }

  function startStallDetector(): void {
    if (stallTimer) return;
    stallTimer = setInterval(() => {
      if (destroyed) return;
      if (video.paused || video.ended || video.seeking) {
        stallSince = 0;
        return;
      }

      const now = performance.now();
      const pos = video.currentTime;

      if (pos === lastStallCheckPos && lastStallCheckPos >= 0) {
        if (stallSince === 0) stallSince = now;
        const stalledMs = now - stallSince;

        if (stalledMs >= STALL_THRESHOLD_MS) {
          // Already tried and failed at this position. The `else` branch below
          // clears this the moment the playhead moves, so recovery elsewhere
          // (a user seek, bytes finally landing) re-arms the detector.
          if (stallGaveUp) return;

          if (browserIsHoldingPlayback()) {
            stallSince = now;
            return;
          }

          // Stand down quietly: this is where playback ends, not a fault, and
          // an error on every video that stops a frame short of its duration
          // would be worse than the silence.
          if (atEndOfMedia()) {
            stallGaveUp = true;
            stallSince = 0;
            return;
          }

          session?.onSeek(Math.round(pos * 1000));

          if (stallNudgeCount === 0) {
            video.pause();
            video.play().catch(() => {});
          } else {
            video.currentTime += 0.1 * stallNudgeCount;
          }
          stallNudgeCount++;
          stallSince = now;

          if (stallNudgeCount > MAX_STALL_NUDGES) {
            onError?.(
              new Error("Playback stall — unable to recover after multiple attempts"),
              "playback",
            );
            stallGaveUp = true;
            stallSince = 0;
          }
        }
      } else {
        stallSince = 0;
        stallNudgeCount = 0;
        stallGaveUp = false;
      }

      lastStallCheckPos = pos;
    }, STALL_CHECK_MS);
  }

  function stopStallDetector(): void {
    if (stallTimer) {
      clearInterval(stallTimer);
      stallTimer = null;
    }
  }

  listen("playing", () => startStallDetector());
  listen("pause", () => { stallSince = 0; stallNudgeCount = 0; stallGaveUp = false; });
  listen("seeked", () => { stallSince = 0; stallNudgeCount = 0; stallGaveUp = false; });

  async function play(): Promise<void> {
    if (destroyed) return;
    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { cleanup(); resolve(); }, 10_000);
        const onReady = () => { cleanup(); resolve(); };
        const onErr = () => {
          cleanup();
          reject(video.error ?? new Error("Video element error"));
        };
        function cleanup() {
          clearTimeout(timeout);
          video.removeEventListener("canplay", onReady);
          video.removeEventListener("canplaythrough", onReady);
          video.removeEventListener("error", onErr);
        }
        video.addEventListener("canplay", onReady);
        video.addEventListener("canplaythrough", onReady);
        video.addEventListener("error", onErr);
      });
    }
    try {
      await video.play();
    } catch (e: any) {
      if (e?.name !== "AbortError") throw e;
    }
    session?.onPlay();
  }

  function pause(): void {
    video.pause();
    session?.onPause();
  }

  function seek(timeMs: number): void {
    video.currentTime = timeMs / 1000;
    // The 'seeking' listener forwards to session.onSeek with de-duping.
  }

  return {
    play,
    pause,
    seek,
    get playing() { return !video.paused && !video.ended; },
    get currentTime() { return video.currentTime || 0; },
    get duration() {
      const d = video.duration;
      return d && !isNaN(d) ? d : 0;
    },
    destroy() {
      destroyed = true;
      clearSeekRecovery();
      stopStallDetector();
      for (const c of cleanups) c();
      cleanups.length = 0;
    },
  };
}
