import { describe, it, expect, beforeEach } from "vitest";
import { RangeStore } from "../range-store.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

describe("RangeStore", () => {
  let storage: MemoryStorageAdapter;
  let store: RangeStore;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    store = new RangeStore(storage);
  });

  it("writeRange + readRange round-trips", async () => {
    const data = new Uint8Array([10, 20, 30, 40, 50]).buffer as ArrayBuffer;
    await store.writeRange("video.mp4", 0, data);

    const result = await store.readRange("video.mp4", 0, 5);
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(new Uint8Array([10, 20, 30, 40, 50]));
  });

  it("reads a sub-range of stored data", async () => {
    const data = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).buffer as ArrayBuffer;
    await store.writeRange("file", 0, data);

    const sub = await store.readRange("file", 3, 7);
    expect(sub).not.toBeNull();
    expect(new Uint8Array(sub!)).toEqual(new Uint8Array([3, 4, 5, 6]));
  });

  it("returns null for uncached range", async () => {
    const data = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;
    await store.writeRange("file", 0, data);

    const result = await store.readRange("file", 5, 10);
    expect(result).toBeNull();
  });

  it("tracks range map across multiple writes", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    const map = await store.getRangeMap("file");
    expect(map.getAll()).toEqual([
      { start: 0, end: 100 },
      { start: 200, end: 300 },
    ]);
  });

  it("getMissing identifies gaps", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    const missing = await store.getMissing("file", 0, 400);
    expect(missing).toEqual([
      { start: 100, end: 200 },
      { start: 300, end: 400 },
    ]);
  });

  it("isComplete checks total coverage", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(50));
    expect(await store.isComplete("file", 100)).toBe(false);

    await store.writeRange("file", 50, new ArrayBuffer(50));
    expect(await store.isComplete("file", 100)).toBe(true);
  });

  it("getCachedBytes sums all ranges", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 500, new ArrayBuffer(200));

    expect(await store.getCachedBytes("file")).toBe(300);
  });

  it("deleteAll removes all range data", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(100));
    await store.writeRange("file", 200, new ArrayBuffer(100));

    await store.deleteAll("file");

    const map = await store.getRangeMap("file");
    expect(map.isEmpty()).toBe(true);
    expect(await store.getCachedBytes("file")).toBe(0);
  });

  it("assembles contiguous ranges into a single buffer", async () => {
    const part1 = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;
    const part2 = new Uint8Array([6, 7, 8, 9, 10]).buffer as ArrayBuffer;

    await store.writeRange("file", 0, part1);
    await store.writeRange("file", 5, part2);

    const assembled = await store.assembleFile("file", 10);
    expect(assembled).not.toBeNull();
    expect(new Uint8Array(assembled!)).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    );
  });

  it("assembleFile returns null when incomplete", async () => {
    await store.writeRange("file", 0, new ArrayBuffer(50));
    const result = await store.assembleFile("file", 100);
    expect(result).toBeNull();
  });
});
