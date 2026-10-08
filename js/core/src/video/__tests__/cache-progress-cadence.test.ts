import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createCacheProgressCadence,
  makeCacheProgressThrottle,
} from "../cache-progress-cadence.js";
import type { StreamEventMap } from "../../types.js";

function ev(
  cachedBytes: number,
  percent: number,
  ranges: Array<{ fromBytes: number; toBytes: number }> = [],
): StreamEventMap["cacheProgress"] {
  return { type: "cacheProgress", cachedBytes, totalSize: 100, percent, ranges };
}

describe("makeCacheProgressThrottle", () => {
  let now = 0;

  beforeEach(() => {
    now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("delivers the leading frame, then throttles to everyMs", () => {
    const seen: number[] = [];
    const t = makeCacheProgressThrottle((e) => seen.push(e.cachedBytes), 100);
    t(ev(1, 10)); // leading → delivered
    t(ev(2, 20)); // same tick → gated
    now += 50;
    t(ev(3, 30)); // +50ms (<100) → gated
    now += 60;
    t(ev(4, 40)); // +110ms since last delivery → delivered
    expect(seen).toEqual([1, 4]);
  });

  it("always passes the terminal 100% frame even inside the window", () => {
    const seen: number[] = [];
    const t = makeCacheProgressThrottle((e) => seen.push(e.cachedBytes), 100_000);
    t(ev(1, 10)); // leading
    t(ev(2, 20)); // gated (coarse window)
    t(ev(100, 100)); // terminal → always delivered
    expect(seen).toEqual([1, 100]);
  });
});

// ── Adaptive handle passthrough ────────────────────────────────────────────
//
// `createAdaptiveStream` is mocked so emissions can be driven directly and the
// handle's own consumer edge asserted in isolation. The producer behind it is
// covered in `adaptive-cache-progress.test.ts`.

const control = vi.hoisted(() => {
  const cbs: Record<string, Array<(e: unknown) => void>> = {};
  return {
    cbs,
    fire(type: string, e: unknown) {
      for (const fn of cbs[type] ?? []) fn(e);
    },
    reset() {
      for (const k of Object.keys(cbs)) delete cbs[k];
    },
  };
});

vi.mock("../adaptive-player.js", () => ({
  detectAdaptiveFormat: () => "hls",
  createAdaptiveStream: () => ({
    cacheKey: "k",
    format: "hls",
    totalSize: 100,
    playing: false,
    currentTime: 0,
    duration: 0,
    player: null,
    on(type: string, cb: (e: unknown) => void) {
      (control.cbs[type] ??= []).push(cb);
      return () => {
        control.cbs[type] = (control.cbs[type] ?? []).filter((f) => f !== cb);
      };
    },
    attach: async () => {},
    play: async () => {},
    pause() {},
    seek() {},
    getBufferedRanges: async () => [],
    cancel() {},
  }),
}));

import { createAdaptiveStreamHandle } from "../adaptive-stream-handle.js";
import type { MediaCache } from "../../media-cache.js";

describe("adaptive StreamHandle.on cacheProgress passthrough", () => {
  const cache = { _config: {} } as unknown as MediaCache;

  beforeEach(() => {
    control.reset();
  });

  function fireAdaptive(cachedBytes: number, percent: number) {
    control.fire("cacheProgress", {
      cachedBytes,
      totalSize: 100,
      percent,
      ranges: [{ fromBytes: 0, toBytes: cachedBytes }],
    });
  }

  it("throttles to everyMs and strips ranges when includeRanges is false", () => {
    const now = 5_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const handle = createAdaptiveStreamHandle(cache, "https://x/m.m3u8", "hls", {});
    const events: StreamEventMap["cacheProgress"][] = [];
    const off = handle.on("cacheProgress", (e) => events.push(e), {
      everyMs: 100_000,
      includeRanges: false,
    });

    fireAdaptive(10, 10); // leading → delivered
    fireAdaptive(20, 20); // gated by the coarse everyMs
    fireAdaptive(100, 100); // terminal → delivered

    expect(events.map((e) => e.cachedBytes)).toEqual([10, 100]);
    expect(events[0].ranges).toEqual([]); // includeRanges:false stripped
    off();
    vi.restoreAllMocks();
  });

  it("defaults to unthrottled with ranges included", () => {
    const handle = createAdaptiveStreamHandle(cache, "https://x/m.m3u8", "hls", {});
    const events: StreamEventMap["cacheProgress"][] = [];
    const off = handle.on("cacheProgress", (e) => events.push(e));

    fireAdaptive(10, 10);
    fireAdaptive(20, 20);

    expect(events.map((e) => e.cachedBytes)).toEqual([10, 20]);
    expect(events[1].ranges).toEqual([{ fromBytes: 0, toBytes: 20 }]);
    off();
  });
});

// ── Producer cadence tracker ───────────────────────────────────────────────
//
// Shared by both producers (`stream.ts`, `adaptive-player.ts`), so what a
// subscription *means* is defined once.

describe("createCacheProgressCadence", () => {
  it("has no subscribers, and so no demand, until someone asks", () => {
    const c = createCacheProgressCadence();
    expect(c.hasSubscribers()).toBe(false);
    expect(c.wantsRanges()).toBe(false);
  });

  it("runs at the finest rate any live subscriber asked for", () => {
    const c = createCacheProgressCadence();
    c.add({ everyMs: 1000 });
    c.add({ everyMs: 250 });
    expect(c.gateMs()).toBe(250);
  });

  it("relaxes as the finest subscriber leaves", () => {
    const c = createCacheProgressCadence();
    c.add({ everyMs: 1000 });
    const offFine = c.add({ everyMs: 250 });
    offFine();
    expect(c.gateMs()).toBe(1000);
  });

  it("ungates entirely for one unthrottled subscriber", () => {
    const c = createCacheProgressCadence();
    c.add({ everyMs: 250 });
    c.add();
    // "As fast as the source produces" is not a rate, so it cannot be folded
    // into the minimum - it wins outright.
    expect(c.gateMs()).toBe(0);
  });

  it("includes ranges by default and drops them only when nobody wants them", () => {
    const c = createCacheProgressCadence();
    const offPlain = c.add();
    const offOptedOut = c.add({ includeRanges: false });
    expect(c.wantsRanges()).toBe(true);
    offPlain();
    expect(c.wantsRanges()).toBe(false);
    offOptedOut();
    expect(c.hasSubscribers()).toBe(false);
  });

  it("passes the leading frame whatever the clock reads", () => {
    const c = createCacheProgressCadence();
    c.add({ everyMs: 10_000 });
    // A small `now` is what a faked clock gives; the first frame must not
    // depend on the epoch being larger than the interval.
    expect(c.shouldEmitNow(5)).toBe(true);
  });

  it("gates within the window and reopens after it", () => {
    const c = createCacheProgressCadence();
    c.add({ everyMs: 1000 });
    expect(c.shouldEmitNow(10_000)).toBe(true);
    expect(c.shouldEmitNow(10_500)).toBe(false);
    expect(c.shouldEmitNow(11_000)).toBe(true);
  });

  it("survives an unsubscribe called twice", () => {
    const c = createCacheProgressCadence();
    c.add({ everyMs: 1000 });
    const off = c.add();
    off();
    off();
    // A framework effect can run cleanup twice. Decrementing twice would leave
    // the producer gated off for the subscriber still live here.
    expect(c.hasSubscribers()).toBe(true);
    expect(c.gateMs()).toBe(1000);
  });
});
