// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { createMediaCache } from "../../media-cache.js";
import { createAdaptiveStream } from "../adaptive-player.js";
import type { MediaCache } from "../../types.js";

/**
 * Minimal hls.js stand-in: records `autoLevelCapping`, exposes a fixed level
 * ladder, and fires `MANIFEST_PARSED` on `attachMedia()` (the point at which the
 * real hls.js knows its levels).
 */
class FakeHls {
  static isSupported(): boolean {
    return true;
  }
  static Events = {
    ERROR: "hlsError",
    MANIFEST_PARSED: "hlsManifestParsed",
  } as const;

  config: unknown;
  // Deliberately out of order to prove selection is by bitrate, not index.
  levels = [
    { bitrate: 500_000 }, // 0 — lowest
    { bitrate: 2_000_000 }, // 1 — highest
    { bitrate: 1_000_000 }, // 2 — middle
  ];
  autoLevelCapping = -1;
  loadedUrl: string | null = null;
  private handlers = new Map<string, () => void>();

  constructor(config: unknown) {
    this.config = config;
  }
  on(event: string, cb: () => void): void {
    this.handlers.set(event, cb);
  }
  loadSource(url: string): void {
    this.loadedUrl = url;
  }
  attachMedia(_el: unknown): void {
    this.handlers.get(FakeHls.Events.MANIFEST_PARSED)?.();
  }
  destroy(): void {}
}

describe("adaptive bitrate cap (hls.js autoLevelCapping)", () => {
  let cache: MediaCache;
  let video: HTMLVideoElement;

  beforeEach(() => {
    cache = createMediaCache();
    video = document.createElement("video");
  });

  it("leaves ABR uncapped for highest/default", async () => {
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/master.m3u8",
      format: "hls",
      hlsLib: FakeHls,
    });
    await handle.attach(video);
    expect((handle.player as FakeHls).autoLevelCapping).toBe(-1);
  });

  it("pins the lowest level for bitrate: 'lowest'", async () => {
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/master.m3u8",
      format: "hls",
      bitrate: "lowest",
      hlsLib: FakeHls,
    });
    await handle.attach(video);
    expect((handle.player as FakeHls).autoLevelCapping).toBe(0); // 500k
  });

  it("caps at the highest level at or below a numeric bitrate", async () => {
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/master.m3u8",
      format: "hls",
      bitrate: "1200k",
      hlsLib: FakeHls,
    });
    await handle.attach(video);
    expect((handle.player as FakeHls).autoLevelCapping).toBe(2); // 1.0 Mbps
  });

  it("falls back to the lowest level when the cap is below all variants", async () => {
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/master.m3u8",
      format: "hls",
      bitrate: "100000",
      hlsLib: FakeHls,
    });
    await handle.attach(video);
    expect((handle.player as FakeHls).autoLevelCapping).toBe(0);
  });

  it("exposes the raw instance via onReady + handle.player (escape hatch)", async () => {
    let ready: unknown = null;
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/master.m3u8",
      format: "hls",
      hlsLib: FakeHls,
      onReady: (p) => {
        ready = p;
      },
    });
    await handle.attach(video);
    expect(ready).toBeInstanceOf(FakeHls);
    expect(handle.player).toBe(ready);
  });
});

describe("cache.stream() façade routes adaptive URLs", () => {
  let cache: MediaCache;
  let video: HTMLVideoElement;

  beforeEach(() => {
    cache = createMediaCache();
    video = document.createElement("video");
  });

  it("sniffs .m3u8 and drives the adaptive player with the bitrate cap", async () => {
    let instance: FakeHls | null = null;
    const handle = cache.stream("https://x/master.m3u8", {
      bitrate: "lowest",
      hlsLib: FakeHls,
      onReady: (p) => {
        instance = p as FakeHls;
      },
    });
    // Progressive-only members are stubbed on the adaptive façade handle.
    expect(handle.serviceWorker).toBe(false);
    expect(() => handle.session).toThrow(/adaptive/i);

    await handle.attach(video);
    expect(instance).toBeInstanceOf(FakeHls);
    expect(instance!.loadedUrl).toBe("https://x/master.m3u8");
    expect(instance!.autoLevelCapping).toBe(0);
  });

  it("honours an explicit format hint for extensionless URLs", async () => {
    let instance: FakeHls | null = null;
    const handle = cache.stream("https://x/signed-manifest", {
      format: "hls",
      hlsLib: FakeHls,
      onReady: (p) => {
        instance = p as FakeHls;
      },
    });
    await handle.attach(video);
    expect(instance).toBeInstanceOf(FakeHls);
  });
});
