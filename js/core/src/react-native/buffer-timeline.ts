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
 * `durationMs`. Without keyframes it uses linear interpolation
 * (byteOffset / totalSize × durationMs), which is accurate enough for a
 * progress bar; pass `keyframes` for frame-accurate mapping if you have them.
 */
import type { ByteRange } from '../types.js';

export interface TimeRange {
  /** Start position in the video (milliseconds). */
  startMs: number;
  /** End position in the video (milliseconds). */
  endMs: number;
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
  durationMs: number,
  keyframes?: KeyframeEntry[],
): TimeRange[] {
  if (bufferedRanges.length === 0 || totalSize <= 0 || durationMs <= 0) {
    return [];
  }
  if (keyframes && keyframes.length >= 2) {
    return bufferedRanges.map((range) => {
      const startMs = byteOffsetToTimeMs(range.start, keyframes, totalSize, durationMs);
      const endMs = byteOffsetToTimeMs(range.end, keyframes, totalSize, durationMs);
      return { startMs, endMs, percent: (endMs - startMs) / durationMs, complete: true };
    });
  }
  return bufferedRanges.map((range) => {
    const startMs = (range.start / totalSize) * durationMs;
    const endMs = (range.end / totalSize) * durationMs;
    return { startMs, endMs, percent: (endMs - startMs) / durationMs, complete: true };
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
  timeline: TimeRange[],
  durationMs: number,
): number {
  if (durationMs <= 0 || timeline.length === 0) return 0;
  let totalMs = 0;
  for (const range of timeline) totalMs += range.endMs - range.startMs;
  return Math.min(1, totalMs / durationMs);
}
