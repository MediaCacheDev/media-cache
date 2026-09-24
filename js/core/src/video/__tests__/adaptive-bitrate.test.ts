// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { MediaCache } from "../../media-cache.js";
import { createAdaptiveStream } from "../adaptive-player.js";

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
    { bitrate: 500_000 }, // 0 - lowest
    { bitrate: 2_000_000 }, // 1 - highest
    { bitrate: 1_000_000 }, // 2 - middle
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
    cache = new MediaCache();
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
    cache = new MediaCache();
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

  it("answers the portable handle members: getTotalSize 0 until known, destroy resolves", async () => {
    const handle = cache.stream("https://x/master.m3u8", { hlsLib: FakeHls });
    await expect(handle.getTotalSize()).resolves.toBe(0);
    await expect(handle.destroy()).resolves.toBeUndefined();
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

/**
 * Minimal dash.js stand-in. dash.js takes its rendition preference through
 * `updateSettings` rather than a property, so the fake just records every
 * settings object it is handed and the assertions read the merged result.
 */
class FakeDashPlayer {
  settings: Array<Record<string, any>> = [];
  initializedWith: string | null = null;

  updateSettings(s: Record<string, any>): void {
    this.settings.push(s);
  }
  on(): void {}
  off(): void {}
  addRequestInterceptor(): void {}
  addResponseInterceptor(): void {}
  removeRequestInterceptor(): void {}
  removeResponseInterceptor(): void {}
  initialize(_el: unknown, url: string): void {
    this.initializedWith = url;
  }
  destroy(): void {}
  reset(): void {}

  /** Merged `streaming.abr` across every `updateSettings` call. */
  abr(): Record<string, any> {
    return this.settings.reduce(
      (acc, s) => ({ ...acc, ...(s?.streaming?.abr ?? {}) }),
      {} as Record<string, any>,
    );
  }
}

const FakeDashLib = {
  MediaPlayer: () => ({ create: () => new FakeDashPlayer() }),
};

describe("adaptive bitrate cap (dash.js settings)", () => {
  let cache: MediaCache;
  let video: HTMLVideoElement;

  beforeEach(() => {
    cache = new MediaCache();
    video = document.createElement("video");
  });

  async function attach(bitrate?: string): Promise<FakeDashPlayer> {
    const handle = createAdaptiveStream({
      cache,
      url: "https://x/manifest.mpd",
      format: "dash",
      ...(bitrate ? { bitrate } : {}),
      dashLib: FakeDashLib,
    });
    await handle.attach(video);
    return handle.player as FakeDashPlayer;
  }

  it("leaves ABR untouched for highest/default", async () => {
    expect((await attach()).abr()).toEqual({});
  });

  it("caps at a numeric bitrate in kbps", async () => {
    expect((await attach("2500k")).abr()).toEqual({
      maxBitrate: { video: 2500 },
    });
  });

  it("asks for the lowest rendition as a target, not as a cap", async () => {
    // Regression: this was `maxBitrate: 1`, which excludes every rendition.
    // dash.js discards a cap nothing satisfies and falls back to its default -
    // the highest - so `lowest` played the top rendition. `initialBitrate`
    // resolves "nothing qualifies" downwards instead.
    const abr = (await attach("lowest")).abr();
    expect(abr.initialBitrate).toEqual({ video: 1 });
    expect(abr.autoSwitchBitrate).toEqual({ video: false });
    expect(abr.maxBitrate).toBeUndefined();
  });
});
