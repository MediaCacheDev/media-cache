import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeCacheProgressThrottle } from "../cache-progress-cadence.js";
import type { StreamEventMap } from "../../types.js";

function ev(
  cachedBytes: number,
  percent: number,
  ranges: Array<{ start: number; end: number }> = [],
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
// The adaptive player never emits `cacheProgress` on its own (hls.js / dash.js
// own their buffers), so we mock `createAdaptiveStream` to drive emissions and
// assert the handle honours `everyMs` + `includeRanges` at the consumer edge.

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
    key: "k",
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
import type { MediaCache } from "../../types.js";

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
      ranges: [{ start: 0, end: cachedBytes }],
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
    expect(events[1].ranges).toEqual([{ start: 0, end: 20 }]);
    off();
  });
});
