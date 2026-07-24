import type { ByteRange } from "../types.js";
import type { KeyframeEntry, Mp4TrackInfo } from "./mp4-parser.js";

/**
 * A time range in the video timeline, mapped from cached byte ranges.
 */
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

/**
 * Maps cached byte ranges to video timeline ranges using the keyframe index.
 *
 * The keyframe table provides the correspondence between byte offsets
 * and time positions. For each cached byte range, we find the nearest
 * keyframes that bound it and produce a TimeRange.
 *
 * When no keyframe data is available (non-MP4, or moov not yet parsed),
 * falls back to linear interpolation: byte position / totalSize * durationMs.
 */
export function mapBytesToTimeline(
  bufferedRanges: ByteRange[],
  totalSize: number,
  durationMs: number,
  keyframes?: KeyframeEntry[]
): TimeRange[] {
  if (bufferedRanges.length === 0 || totalSize <= 0 || durationMs <= 0) {
    return [];
  }

  if (keyframes && keyframes.length >= 2) {
    return mapWithKeyframes(bufferedRanges, totalSize, durationMs, keyframes);
  }

  return mapLinear(bufferedRanges, totalSize, durationMs);
}

function mapLinear(
  ranges: ByteRange[],
  totalSize: number,
  durationMs: number
): TimeRange[] {
  return ranges.map((range) => {
    const startMs = (range.start / totalSize) * durationMs;
    const endMs = (range.end / totalSize) * durationMs;
    return {
      startMs,
      endMs,
      percent: (endMs - startMs) / durationMs,
      complete: true,
    };
  });
}

function mapWithKeyframes(
  ranges: ByteRange[],
  totalSize: number,
  durationMs: number,
  keyframes: KeyframeEntry[]
): TimeRange[] {
  return ranges.map((range) => {
    const startMs = byteOffsetToTimeMs(range.start, keyframes, totalSize, durationMs);
    const endMs = byteOffsetToTimeMs(range.end, keyframes, totalSize, durationMs);

    return {
      startMs,
      endMs,
      percent: (endMs - startMs) / durationMs,
      complete: true,
    };
  });
}

/**
 * Converts a byte offset to a time position using keyframe entries.
 * Uses linear interpolation between the two nearest keyframes.
 */
function byteOffsetToTimeMs(
  byteOffset: number,
  keyframes: KeyframeEntry[],
  totalSize: number,
  durationMs: number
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

  if (before.byteOffset === after.byteOffset) {
    return before.timeMs;
  }

  // Linear interpolation between the two bounding keyframes
  const fraction =
    (byteOffset - before.byteOffset) / (after.byteOffset - before.byteOffset);

  return before.timeMs + fraction * (after.timeMs - before.timeMs);
}

/**
 * Extracts duration in milliseconds from parsed MP4 track info.
 * Uses the first video track found, or the first track.
 */
export function getTrackDurationMs(tracks: Mp4TrackInfo[]): number {
  if (tracks.length === 0) return 0;
  const track = tracks[0];
  if (track.timescale <= 0) return 0;
  return (track.duration / track.timescale) * 1000;
}

/**
 * Computes the total buffered duration as a fraction of total duration.
 */
export function computeBufferedDurationPercent(
  timeline: TimeRange[],
  durationMs: number
): number {
  if (durationMs <= 0 || timeline.length === 0) return 0;
  let totalMs = 0;
  for (const range of timeline) {
    totalMs += range.endMs - range.startMs;
  }
  return Math.min(1, totalMs / durationMs);
}
