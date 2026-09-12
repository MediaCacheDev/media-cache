// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE — do not edit.
//
//   source:     js/react-native/src/buffer-timeline.ts
//   regenerate: make gen-rn-shared
//
// Pure functions over byte ranges — no engine, wanted by both packages.
// The binding owns the original; see docs/react-native-core-peer-dependency.md §11.3.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Maps cached byte ranges to video-timeline ranges — the React Native port of
 * `media-cache/video`'s `mapBytesToTimeline`. Kept self-contained (no DOM, no
 * MSE imports) so it's safe to bundle in a React Native app.
 *
 * Feed it the byte ranges from `<StreamingVideo onCacheProgress>` (or
 * `handle.getBufferedRanges()`), the resource `totalSize`, and the video
 * duration in seconds — which is the unit `video.duration` already gives you.
 * Without keyframes it uses linear interpolation
 * (byteOffset / totalSize × durationSeconds), which is accurate enough for a
 * progress bar; pass `keyframes` for frame-accurate mapping if you have them.
 */
import type { ByteRange } from '../types.js';

/**
 * One cached span placed on the video's timeline — the seconds-side output of
 * {@link mapBytesToTimeline}.
 *
 * `fromSeconds`/`toSeconds` are the same two names a seconds window uses
 * everywhere else. This was `{ startMs, endMs }` under the name `TimeRange`,
 * which collided with the request-side `TimeRange` exported from the package
 * root: an app importing `TimeRange` got a different type depending on which
 * entry point it came from.
 */
export interface TimelineRange {
  /** Start position in the video (seconds). */
  fromSeconds: number;
  /** End position in the video (seconds). */
  toSeconds: number;
  /** Proportion of total duration covered by this range (0–1). */
  percent: number;
  /** True if the entire range is fully cached with no gaps. */
  complete: boolean;
}

export interface KeyframeEntry {
  byteOffset: number;
  timeMs: number;
}

export function mapBytesToTimeline(
  bufferedRanges: ByteRange[],
  totalSize: number,
  durationSeconds: number,
  keyframes?: KeyframeEntry[],
): TimelineRange[] {
  if (bufferedRanges.length === 0 || totalSize <= 0 || durationSeconds <= 0) {
    return [];
  }
  // Seconds in, seconds out. The keyframe table this interpolates against is
  // parsed out of the MP4 in milliseconds, so the conversion lives here rather
  // than at the call sites — which is where it used to be, every one of them
  // writing `videoEl.duration * 1000` to feed an API that then divided it back.
  const durationMs = durationSeconds * 1000;
  if (keyframes && keyframes.length >= 2) {
    return bufferedRanges.map((range) => {
      const startMs = byteOffsetToTimeMs(range.fromBytes, keyframes, totalSize, durationMs);
      const endMs = byteOffsetToTimeMs(range.toBytes, keyframes, totalSize, durationMs);
      return {
        fromSeconds: startMs / 1000,
        toSeconds: endMs / 1000,
        percent: (endMs - startMs) / durationMs,
        complete: true,
      };
    });
  }
  return bufferedRanges.map((range) => {
    const fromSeconds = (range.fromBytes / totalSize) * durationSeconds;
    const toSeconds = (range.toBytes / totalSize) * durationSeconds;
    return {
      fromSeconds,
      toSeconds,
      percent: (toSeconds - fromSeconds) / durationSeconds,
      complete: true,
    };
  });
}

function byteOffsetToTimeMs(
  byteOffset: number,
  keyframes: KeyframeEntry[],
  totalSize: number,
  durationMs: number,
): number {
  if (byteOffset <= 0) return 0;
  if (byteOffset >= totalSize) return durationMs;

  let before = keyframes[0];
  let after = keyframes[keyframes.length - 1];
  for (let i = 0; i < keyframes.length; i++) {
    if (keyframes[i].byteOffset <= byteOffset) {
      before = keyframes[i];
    } else {
      after = keyframes[i];
      break;
    }
  }
  if (before.byteOffset === after.byteOffset) return before.timeMs;
  const fraction =
    (byteOffset - before.byteOffset) / (after.byteOffset - before.byteOffset);
  return before.timeMs + fraction * (after.timeMs - before.timeMs);
}

/** Total buffered duration as a fraction (0–1) of the video duration. */
export function computeBufferedDurationPercent(
  timeline: TimelineRange[],
  durationSeconds: number,
): number {
  if (durationSeconds <= 0 || timeline.length === 0) return 0;
  let totalSeconds = 0;
  for (const range of timeline) totalSeconds += range.toSeconds - range.fromSeconds;
  return Math.min(1, totalSeconds / durationSeconds);
}
