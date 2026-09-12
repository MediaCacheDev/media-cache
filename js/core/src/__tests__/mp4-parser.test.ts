import { describe, it, expect } from "vitest";
import {
  scanTopLevelBoxes,
  detectLayout,
  isFastStart,
  findNearestKeyframe,
  computeSeekRange,
} from "../video/mp4-parser.js";
import type { KeyframeEntry } from "../video/mp4-parser.js";

function buildBoxes(...boxes: Array<{ type: string; dataSize: number }>): ArrayBuffer {
  let totalSize = 0;
  for (const box of boxes) totalSize += 8 + box.dataSize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  let offset = 0;

  for (const box of boxes) {
    const size = 8 + box.dataSize;
    view.setUint32(offset, size);
    for (let i = 0; i < 4; i++) {
      view.setUint8(offset + 4 + i, box.type.charCodeAt(i));
    }
    offset += size;
  }

  return buffer;
}

describe("scanTopLevelBoxes", () => {
  it("scans simple MP4 box structure", () => {
    const data = buildBoxes(
      { type: "ftyp", dataSize: 8 },
      { type: "moov", dataSize: 100 },
      { type: "mdat", dataSize: 10000 }
    );

    const boxes = scanTopLevelBoxes(data);
    expect(boxes).toHaveLength(3);
    expect(boxes[0].type).toBe("ftyp");
    expect(boxes[1].type).toBe("moov");
    expect(boxes[2].type).toBe("mdat");
  });

  it("reads correct offsets and sizes", () => {
    const data = buildBoxes(
      { type: "ftyp", dataSize: 4 },
      { type: "mdat", dataSize: 1000 }
    );

    const boxes = scanTopLevelBoxes(data);
    expect(boxes[0].offset).toBe(0);
    expect(boxes[0].size).toBe(12);
    expect(boxes[1].offset).toBe(12);
    expect(boxes[1].size).toBe(1008);
  });
});

describe("detectLayout", () => {
  it("detects fast-start (moov before mdat)", () => {
    const data = buildBoxes(
      { type: "ftyp", dataSize: 4 },
      { type: "moov", dataSize: 200 },
      { type: "mdat", dataSize: 5000 }
    );

    const layout = detectLayout(data);
    expect(layout.moovFirst).toBe(true);
    expect(layout.ftyp).not.toBeNull();
    expect(layout.moov).not.toBeNull();
    expect(layout.mdat).not.toBeNull();
    expect(layout.moov!.offset).toBeLessThan(layout.mdat!.offset);
  });

  it("detects non-fast-start (moov after mdat)", () => {
    const data = buildBoxes(
      { type: "ftyp", dataSize: 4 },
      { type: "mdat", dataSize: 5000 },
      { type: "moov", dataSize: 200 }
    );

    const layout = detectLayout(data);
    expect(layout.moovFirst).toBe(false);
    expect(layout.moov!.offset).toBeGreaterThan(layout.mdat!.offset);
  });
});

describe("isFastStart", () => {
  it("returns true for fast-start files", () => {
    const data = buildBoxes(
      { type: "ftyp", dataSize: 4 },
      { type: "moov", dataSize: 200 },
      { type: "mdat", dataSize: 5000 }
    );
    expect(isFastStart(data)).toBe(true);
  });

  it("returns false for non-fast-start files", () => {
    const data = buildBoxes(
      { type: "ftyp", dataSize: 4 },
      { type: "mdat", dataSize: 5000 },
      { type: "moov", dataSize: 200 }
    );
    expect(isFastStart(data)).toBe(false);
  });
});

describe("findNearestKeyframe", () => {
  const keyframes: KeyframeEntry[] = [
    { sampleIndex: 1, timeMs: 0, byteOffset: 0 },
    { sampleIndex: 30, timeMs: 1000, byteOffset: 100000 },
    { sampleIndex: 60, timeMs: 2000, byteOffset: 200000 },
    { sampleIndex: 90, timeMs: 3000, byteOffset: 300000 },
    { sampleIndex: 120, timeMs: 4000, byteOffset: 400000 },
  ];

  it("finds exact keyframe match", () => {
    const kf = findNearestKeyframe(2000, keyframes);
    expect(kf?.timeMs).toBe(2000);
    expect(kf?.byteOffset).toBe(200000);
  });

  it("snaps to nearest preceding keyframe", () => {
    const kf = findNearestKeyframe(2500, keyframes);
    expect(kf?.timeMs).toBe(2000);
  });

  it("returns first keyframe for time 0", () => {
    const kf = findNearestKeyframe(0, keyframes);
    expect(kf?.timeMs).toBe(0);
  });

  it("returns last keyframe for time beyond end", () => {
    const kf = findNearestKeyframe(99999, keyframes);
    expect(kf?.timeMs).toBe(4000);
  });

  it("returns null for empty keyframes", () => {
    expect(findNearestKeyframe(100, [])).toBeNull();
  });
});

describe("computeSeekRange", () => {
  const keyframes: KeyframeEntry[] = [
    { sampleIndex: 1, timeMs: 0, byteOffset: 0 },
    { sampleIndex: 30, timeMs: 1000, byteOffset: 100000 },
    { sampleIndex: 60, timeMs: 2000, byteOffset: 200000 },
    { sampleIndex: 90, timeMs: 3000, byteOffset: 300000 },
    { sampleIndex: 120, timeMs: 4000, byteOffset: 400000 },
  ];
  const totalSize = 500000;

  it("computes range from keyframe to prefetch window", () => {
    const range = computeSeekRange(1500, 2000, keyframes, totalSize);
    expect(range).not.toBeNull();
    expect(range!.fromBytes).toBe(100000); // nearest keyframe at 1000ms
    expect(range!.toBytes).toBeLessThanOrEqual(totalSize);
  });

  it("returns null for empty keyframes", () => {
    expect(computeSeekRange(0, 5000, [], totalSize)).toBeNull();
  });

  it("start is keyframe-aligned", () => {
    const range = computeSeekRange(2500, 1000, keyframes, totalSize);
    expect(range!.fromBytes).toBe(200000); // keyframe at 2000ms
  });
});
