// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ByteRange, MediaCache } from "../../types.js";

/**
 * The producer lives behind the hls.js loader, so the loader module is mocked
 * to capture the config `createAdaptiveStream` hands it. The test then drives
 * `onMemberWritten` the way a landed segment does, without standing up hls.js's
 * load pipeline to move bytes that are not what is under test.
 */
const captured = vi.hoisted(() => ({
  onMemberWritten: null as ((c: () => Promise<ByteRange[]>) => void) | null,
}));

vi.mock("../../hls/hls-cache-loader.js", () => ({
  createHlsCacheLoader: (config: {
    onMemberWritten?: (c: () => Promise<ByteRange[]>) => void;
  }) => {
    captured.onMemberWritten = config.onMemberWritten ?? null;
    return class StubLoader {};
  },
}));

import { createMediaCache } from "../../media-cache.js";
import { createAdaptiveStream } from "../adaptive-player.js";

class FakeHls {
  static isSupported(): boolean {
    return true;
  }
  static Events = { ERROR: "hlsError", MANIFEST_PARSED: "hlsManifestParsed" } as const;
  config: unknown;
  constructor(config: unknown) {
    this.config = config;
  }
  on(): void {}
  loadSource(): void {}
  attachMedia(): void {}
  destroy(): void {}
}

/** Let the `void emitProgress()` chain settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("adaptive cacheProgress producer", () => {
  let cache: MediaCache;

  async function attached() {
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/master.m3u8",
      format: "hls",
      hlsLib: FakeHls,
    });
    await handle.attach(document.createElement("video"));
    return handle;
  }

  beforeEach(() => {
    captured.onMemberWritten = null;
    cache = createMediaCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports cached bytes and coverage, and no total", async () => {
    const handle = await attached();
    const coverage = vi.fn(async () => [
      { fromBytes: 0, toBytes: 10 },
      { fromBytes: 20, toBytes: 25 },
    ]);
    const events: Array<{ cachedBytes: number; totalSize: number; percent: number; ranges: ByteRange[] }> = [];
    handle.on("cacheProgress", (e) => events.push(e));

    captured.onMemberWritten!(coverage);
    await settle();

    expect(events).toHaveLength(1);
    // Summed across the gap, not end-of-last-range: a seek leaves a hole and
    // the bytes behind it were never fetched.
    expect(events[0].cachedBytes).toBe(15);
    // A manifest states segment counts and durations, never byte lengths, so
    // there is no total to report — the native core says the same for a
    // composite parent. `percent` follows it rather than dividing by zero.
    expect(events[0].totalSize).toBe(0);
    expect(events[0].percent).toBe(0);
    expect(events[0].ranges).toEqual([
      { fromBytes: 0, toBytes: 10 },
      { fromBytes: 20, toBytes: 25 },
    ]);
  });

  it("does not read coverage when nobody is listening", async () => {
    await attached();
    const coverage = vi.fn(async () => [{ fromBytes: 0, toBytes: 10 }]);

    captured.onMemberWritten!(coverage);
    await settle();

    // The listener gate has to sit in front of the read, not filter its result:
    // reading coverage is the part that grows with segment count.
    expect(coverage).not.toHaveBeenCalled();
  });

  it("stops reading coverage once the last subscriber leaves", async () => {
    const handle = await attached();
    const coverage = vi.fn(async () => [{ fromBytes: 0, toBytes: 10 }]);
    const off = handle.on("cacheProgress", () => {});

    captured.onMemberWritten!(coverage);
    await settle();
    expect(coverage).toHaveBeenCalledTimes(1);

    off();
    captured.onMemberWritten!(coverage);
    await settle();
    expect(coverage).toHaveBeenCalledTimes(1);
  });

  it("drops the range array for a stats-only subscriber", async () => {
    const handle = await attached();
    const events: Array<{ cachedBytes: number; ranges: ByteRange[] }> = [];
    handle.on("cacheProgress", (e) => events.push(e), { includeRanges: false });

    captured.onMemberWritten!(async () => [{ fromBytes: 0, toBytes: 10 }]);
    await settle();

    expect(events[0].cachedBytes).toBe(10);
    expect(events[0].ranges).toEqual([]);
  });

  it("retunes the producer to the rate a subscriber asked for", async () => {
    const now = 5_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const handle = await attached();
    const coverage = vi.fn(async () => [{ fromBytes: 0, toBytes: 10 }]);
    handle.on("cacheProgress", () => {}, { everyMs: 10_000 });

    captured.onMemberWritten!(coverage);
    captured.onMemberWritten!(coverage);
    captured.onMemberWritten!(coverage);
    await settle();

    // Three segments landed inside one window: the gate is in front of the
    // read, so the two it swallowed cost nothing.
    expect(coverage).toHaveBeenCalledTimes(1);
  });

  it("keeps emitting on every write while one subscriber is unthrottled", async () => {
    vi.spyOn(Date, "now").mockReturnValue(5_000);
    const handle = await attached();
    const coverage = vi.fn(async () => [{ fromBytes: 0, toBytes: 10 }]);
    handle.on("cacheProgress", () => {}, { everyMs: 10_000 });
    handle.on("cacheProgress", () => {});

    captured.onMemberWritten!(coverage);
    captured.onMemberWritten!(coverage);
    await settle();

    // "As fast as the source produces" cannot be folded into the minimum, so
    // one unthrottled subscriber ungates the producer for everyone.
    expect(coverage).toHaveBeenCalledTimes(2);
  });

  it("reports cache coverage from getBufferedRanges once a member lands", async () => {
    const handle = await attached();

    // Honest before the first write: nothing is cached yet.
    expect(await handle.getBufferedRanges()).toEqual([]);

    captured.onMemberWritten!(async () => [{ fromBytes: 0, toBytes: 42 }]);
    await settle();

    expect(await handle.getBufferedRanges()).toEqual([{ fromBytes: 0, toBytes: 42 }]);
  });

  it("survives an unreadable coverage read without taking playback down", async () => {
    const handle = await attached();
    const events: unknown[] = [];
    handle.on("cacheProgress", (e) => events.push(e));

    captured.onMemberWritten!(async () => {
      throw new Error("member map unreadable");
    });
    await settle();

    expect(events).toEqual([]);
    expect(await handle.getBufferedRanges()).toEqual([]);
  });
});
