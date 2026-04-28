import { describe, it, expect } from "vitest";
import {
  mapBytesToTimeline,
  getTrackDurationMs,
  computeBufferedDurationPercent,
} from "../video/buffer-timeline.js";
import type { KeyframeEntry, Mp4TrackInfo } from "../video/mp4-parser.js";

function makeKeyframes(): KeyframeEntry[] {
  // 10 keyframes, evenly spaced: 0s, 1s, 2s...9s
  // Byte offsets: 0, 1000, 2000...9000
  return Array.from({ length: 10 }, (_, i) => ({
    sampleIndex: i,
    timeMs: i * 1000,
    byteOffset: i * 1000,
  }));
}

describe("mapBytesToTimeline", () => {
  const totalSize = 10_000;
  const durationMs = 10_000;
  const keyframes = makeKeyframes();

  it("returns empty for empty ranges", () => {
    expect(mapBytesToTimeline([], totalSize, durationMs, keyframes)).toEqual([]);
  });

  it("returns empty for zero duration", () => {
    expect(
      mapBytesToTimeline([{ start: 0, end: 5000 }], totalSize, 0, keyframes)
    ).toEqual([]);
  });

  it("returns empty for zero totalSize", () => {
    expect(
      mapBytesToTimeline([{ start: 0, end: 5000 }], 0, durationMs, keyframes)
    ).toEqual([]);
  });

  it("maps a single range with keyframes", () => {
    const result = mapBytesToTimeline(
      [{ start: 0, end: 5000 }],
      totalSize,
      durationMs,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].startMs).toBe(0);
    expect(result[0].endMs).toBe(5000);
    expect(result[0].percent).toBeCloseTo(0.5);
    expect(result[0].complete).toBe(true);
  });

  it("maps multiple ranges with keyframes", () => {
    const result = mapBytesToTimeline(
      [
        { start: 0, end: 2000 },
        { start: 5000, end: 8000 },
      ],
      totalSize,
      durationMs,
      keyframes
    );
    expect(result).toHaveLength(2);
    expect(result[0].startMs).toBe(0);
    expect(result[0].endMs).toBe(2000);
    expect(result[1].startMs).toBe(5000);
    expect(result[1].endMs).toBe(8000);
  });

  it("handles range at end of file", () => {
    const result = mapBytesToTimeline(
      [{ start: 9000, end: 10000 }],
      totalSize,
      durationMs,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].startMs).toBe(9000);
    expect(result[0].endMs).toBe(10000);
  });

  it("falls back to linear mapping without keyframes", () => {
    const result = mapBytesToTimeline(
      [{ start: 0, end: 5000 }],
      totalSize,
      durationMs
    );
    expect(result).toHaveLength(1);
    expect(result[0].startMs).toBe(0);
    expect(result[0].endMs).toBe(5000);
    expect(result[0].percent).toBeCloseTo(0.5);
  });

  it("falls back to linear mapping with fewer than 2 keyframes", () => {
    const result = mapBytesToTimeline(
      [{ start: 2500, end: 7500 }],
      totalSize,
      durationMs,
      [{ sampleIndex: 0, timeMs: 0, byteOffset: 0 }]
    );
    expect(result).toHaveLength(1);
    expect(result[0].startMs).toBeCloseTo(2500);
    expect(result[0].endMs).toBeCloseTo(7500);
  });

  it("interpolates between keyframes for mid-range bytes", () => {
    const result = mapBytesToTimeline(
      [{ start: 1500, end: 3500 }],
      totalSize,
      durationMs,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].startMs).toBeCloseTo(1500);
    expect(result[0].endMs).toBeCloseTo(3500);
  });

  it("maps full file to full duration", () => {
    const result = mapBytesToTimeline(
      [{ start: 0, end: 10000 }],
      totalSize,
      durationMs,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].startMs).toBe(0);
    expect(result[0].endMs).toBe(durationMs);
    expect(result[0].percent).toBeCloseTo(1.0);
  });
});

describe("getTrackDurationMs", () => {
  it("returns 0 for empty tracks", () => {
    expect(getTrackDurationMs([])).toBe(0);
  });

  it("computes duration from timescale and duration", () => {
    const tracks: Mp4TrackInfo[] = [
      {
        trackId: 1,
        handlerType: "vide",
        timescale: 48000,
        duration: 480000,
        sampleCount: 100,
        keyframes: [],
        sampleSizes: [],
        chunkOffsets: [],
        stscEntries: [],
        cttsEntries: [],
        timeEntries: [],
      },
    ];
    expect(getTrackDurationMs(tracks)).toBeCloseTo(10000);
  });

  it("returns 0 for zero timescale", () => {
    const tracks: Mp4TrackInfo[] = [
      {
        trackId: 1,
        handlerType: "vide",
        timescale: 0,
        duration: 1000,
        sampleCount: 10,
        keyframes: [],
        sampleSizes: [],
        chunkOffsets: [],
        stscEntries: [],
        cttsEntries: [],
        timeEntries: [],
      },
    ];
    expect(getTrackDurationMs(tracks)).toBe(0);
  });
});

describe("computeBufferedDurationPercent", () => {
  it("returns 0 for empty timeline", () => {
    expect(computeBufferedDurationPercent([], 10000)).toBe(0);
  });

  it("returns 0 for zero duration", () => {
    expect(
      computeBufferedDurationPercent(
        [{ startMs: 0, endMs: 5000, percent: 0.5, complete: true }],
        0
      )
    ).toBe(0);
  });

  it("computes correct percentage for partial buffer", () => {
    const timeline = [
      { startMs: 0, endMs: 3000, percent: 0.3, complete: true },
      { startMs: 7000, endMs: 10000, percent: 0.3, complete: true },
    ];
    expect(computeBufferedDurationPercent(timeline, 10000)).toBeCloseTo(0.6);
  });

  it("caps at 1.0", () => {
    const timeline = [
      { startMs: 0, endMs: 12000, percent: 1.2, complete: true },
    ];
    expect(computeBufferedDurationPercent(timeline, 10000)).toBe(1);
  });
});
