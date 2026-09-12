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
  const durationSeconds = 10;
  const keyframes = makeKeyframes();

  it("returns empty for empty ranges", () => {
    expect(mapBytesToTimeline([], totalSize, durationSeconds, keyframes)).toEqual([]);
  });

  it("returns empty for zero duration", () => {
    expect(
      mapBytesToTimeline([{ fromBytes: 0, toBytes: 5000 }], totalSize, 0, keyframes)
    ).toEqual([]);
  });

  it("returns empty for zero totalSize", () => {
    expect(
      mapBytesToTimeline([{ fromBytes: 0, toBytes: 5000 }], 0, durationSeconds, keyframes)
    ).toEqual([]);
  });

  it("maps a single range with keyframes", () => {
    const result = mapBytesToTimeline(
      [{ fromBytes: 0, toBytes: 5000 }],
      totalSize,
      durationSeconds,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].fromSeconds).toBe(0);
    expect(result[0].toSeconds).toBe(5);
    expect(result[0].percent).toBeCloseTo(0.5);
    expect(result[0].complete).toBe(true);
  });

  it("maps multiple ranges with keyframes", () => {
    const result = mapBytesToTimeline(
      [
        { fromBytes: 0, toBytes: 2000 },
        { fromBytes: 5000, toBytes: 8000 },
      ],
      totalSize,
      durationSeconds,
      keyframes
    );
    expect(result).toHaveLength(2);
    expect(result[0].fromSeconds).toBe(0);
    expect(result[0].toSeconds).toBe(2);
    expect(result[1].fromSeconds).toBe(5);
    expect(result[1].toSeconds).toBe(8);
  });

  it("handles range at end of file", () => {
    const result = mapBytesToTimeline(
      [{ fromBytes: 9000, toBytes: 10000 }],
      totalSize,
      durationSeconds,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].fromSeconds).toBe(9);
    expect(result[0].toSeconds).toBe(10);
  });

  it("falls back to linear mapping without keyframes", () => {
    const result = mapBytesToTimeline(
      [{ fromBytes: 0, toBytes: 5000 }],
      totalSize,
      durationSeconds
    );
    expect(result).toHaveLength(1);
    expect(result[0].fromSeconds).toBe(0);
    expect(result[0].toSeconds).toBe(5);
    expect(result[0].percent).toBeCloseTo(0.5);
  });

  it("falls back to linear mapping with fewer than 2 keyframes", () => {
    const result = mapBytesToTimeline(
      [{ fromBytes: 2500, toBytes: 7500 }],
      totalSize,
      durationSeconds,
      [{ sampleIndex: 0, timeMs: 0, byteOffset: 0 }]
    );
    expect(result).toHaveLength(1);
    expect(result[0].fromSeconds).toBeCloseTo(2.5);
    expect(result[0].toSeconds).toBeCloseTo(7.5);
  });

  it("interpolates between keyframes for mid-range bytes", () => {
    const result = mapBytesToTimeline(
      [{ fromBytes: 1500, toBytes: 3500 }],
      totalSize,
      durationSeconds,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].fromSeconds).toBeCloseTo(1.5);
    expect(result[0].toSeconds).toBeCloseTo(3.5);
  });

  it("maps full file to full duration", () => {
    const result = mapBytesToTimeline(
      [{ fromBytes: 0, toBytes: 10000 }],
      totalSize,
      durationSeconds,
      keyframes
    );
    expect(result).toHaveLength(1);
    expect(result[0].fromSeconds).toBe(0);
    expect(result[0].toSeconds).toBe(durationSeconds);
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
        [{ fromSeconds: 0, toSeconds: 5, percent: 0.5, complete: true }],
        0
      )
    ).toBe(0);
  });

  it("computes correct percentage for partial buffer", () => {
    const timeline = [
      { fromSeconds: 0, toSeconds: 3, percent: 0.3, complete: true },
      { fromSeconds: 7, toSeconds: 10, percent: 0.3, complete: true },
    ];
    expect(computeBufferedDurationPercent(timeline, 10000)).toBeCloseTo(0.6);
  });

  it("caps at 1.0", () => {
    const timeline = [
      { fromSeconds: 0, toSeconds: 12, percent: 1.2, complete: true },
    ];
    expect(computeBufferedDurationPercent(timeline, 10000)).toBe(1);
  });
});
