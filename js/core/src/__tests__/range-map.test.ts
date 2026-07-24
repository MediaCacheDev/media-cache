import { describe, it, expect } from "vitest";
import { RangeMap } from "../range-map.js";

describe("RangeMap", () => {
  it("starts empty", () => {
    const map = new RangeMap();
    expect(map.isEmpty()).toBe(true);
    expect(map.getTotalBytes()).toBe(0);
    expect(map.count).toBe(0);
    expect(map.getAll()).toEqual([]);
  });

  it("adds a single range", () => {
    const map = new RangeMap();
    map.add(0, 100);
    expect(map.getAll()).toEqual([{ start: 0, end: 100 }]);
    expect(map.getTotalBytes()).toBe(100);
    expect(map.count).toBe(1);
  });

  it("merges overlapping ranges", () => {
    const map = new RangeMap();
    map.add(0, 100);
    map.add(50, 200);
    expect(map.getAll()).toEqual([{ start: 0, end: 200 }]);
    expect(map.getTotalBytes()).toBe(200);
    expect(map.count).toBe(1);
  });

  it("merges adjacent ranges", () => {
    const map = new RangeMap();
    map.add(0, 100);
    map.add(100, 200);
    expect(map.getAll()).toEqual([{ start: 0, end: 200 }]);
  });

  it("keeps disjoint ranges separate", () => {
    const map = new RangeMap();
    map.add(0, 100);
    map.add(200, 300);
    expect(map.getAll()).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 300 },
    ]);
    expect(map.count).toBe(2);
    expect(map.getTotalBytes()).toBe(200);
  });

  it("contains returns true for fully covered range", () => {
    const map = new RangeMap();
    map.add(0, 1000);
    expect(map.contains(100, 500)).toBe(true);
    expect(map.contains(0, 1000)).toBe(true);
    expect(map.contains(0, 1001)).toBe(false);
    expect(map.contains(500, 1500)).toBe(false);
  });

  it("overlaps detects partial coverage", () => {
    const map = new RangeMap();
    map.add(100, 200);
    expect(map.overlaps(0, 150)).toBe(true);
    expect(map.overlaps(150, 300)).toBe(true);
    expect(map.overlaps(0, 50)).toBe(false);
    expect(map.overlaps(250, 350)).toBe(false);
  });

  it("getMissing returns uncached sub-ranges", () => {
    const map = new RangeMap();
    map.add(100, 200);
    map.add(400, 500);

    expect(map.getMissing(0, 600)).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 400 },
      { start: 500, end: 600 },
    ]);
  });

  it("getMissing returns empty when fully covered", () => {
    const map = new RangeMap();
    map.add(0, 1000);
    expect(map.getMissing(100, 500)).toEqual([]);
  });

  it("getMissing returns full range when nothing cached", () => {
    const map = new RangeMap();
    expect(map.getMissing(0, 100)).toEqual([{ start: 0, end: 100 }]);
  });

  it("remove splits a range", () => {
    const map = new RangeMap();
    map.add(0, 1000);
    map.remove(300, 700);
    expect(map.getAll()).toEqual([
      { start: 0, end: 300 },
      { start: 700, end: 1000 },
    ]);
  });

  it("remove at edges", () => {
    const map = new RangeMap();
    map.add(0, 1000);
    map.remove(0, 200);
    expect(map.getAll()).toEqual([{ start: 200, end: 1000 }]);
  });

  it("getPercent calculates correctly", () => {
    const map = new RangeMap();
    map.add(0, 500);
    expect(map.getPercent(1000)).toBe(0.5);
    expect(map.getPercent(500)).toBe(1);
  });

  it("serializes and deserializes", () => {
    const map = new RangeMap();
    map.add(0, 100);
    map.add(200, 400);

    const json = map.toJSON();
    const restored = RangeMap.fromJSON(json);
    expect(restored.getAll()).toEqual(map.getAll());
  });

  it("constructor accepts initial ranges", () => {
    const map = new RangeMap([
      { start: 0, end: 100 },
      { start: 50, end: 200 },
    ]);
    expect(map.getAll()).toEqual([{ start: 0, end: 200 }]);
  });

  it("ignores invalid ranges (start >= end)", () => {
    const map = new RangeMap();
    map.add(100, 50);
    map.add(50, 50);
    expect(map.isEmpty()).toBe(true);
  });

  it("merges three overlapping ranges into one", () => {
    const map = new RangeMap();
    map.add(0, 100);
    map.add(200, 300);
    map.add(50, 250);
    expect(map.getAll()).toEqual([{ start: 0, end: 300 }]);
  });
});
