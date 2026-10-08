// @vitest-environment jsdom
/**
 * `<media-cache-player>` on the JS engine: an HTML `<video>` inside the
 * element. It streams through the core where the WebView has `MediaSource`
 * (Android here) and downloads then plays on iOS, saying so once in the log.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "media-cache";

const h = vi.hoisted(() => ({ platform: "android" as string }));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    getPlatform: () => h.platform,
    isNativePlatform: () => h.platform !== "web",
  },
  registerPlugin: () => ({}),
}));

import { JsMediaCache } from "../js-media-cache";
import { LogEvent } from "../log-vocabulary";
import "../media-cache-player";

const BODY = new Uint8Array(1024);
const URL_MP4 = "https://cdn.test/clip.mp4";

function fakeStreamHandle(cacheKey: string) {
  const listeners: Record<string, (evt: any) => void> = {};
  return {
    cacheKey,
    listeners,
    on: vi.fn((type: string, cb: (evt: any) => void) => {
      listeners[type] = cb;
      return () => {};
    }),
    attach: vi.fn(async () => {}),
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    seek: vi.fn(),
    cancel: vi.fn(),
  };
}

describe("<media-cache-player> on JsMediaCache", () => {
  let logs: { level: string; event: string; context?: Record<string, unknown> }[];
  let cache: JsMediaCache;

  async function createCache() {
    cache = await JsMediaCache.create({
      name: "player-cache",
      storage: new MemoryStorageAdapter(),
      logLevel: "info",
      logger: { log: (level, event, context) => logs.push({ level, event, context }) },
    });
    return cache;
  }

  function makeElement(attrs: Record<string, string> = {}): HTMLElement {
    const el = document.createElement("media-cache-player");
    el.setAttribute("url", URL_MP4);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    (el as any).cache = cache;
    return el;
  }

  beforeEach(() => {
    logs = [];
    (globalThis as any).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(BODY, { status: 200, headers: { "Content-Length": String(BODY.byteLength) } })),
    );
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:player-${++n}`);
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await cache?.destroy().catch(() => {});
    vi.unstubAllGlobals();
  });

  describe("on Android", () => {
    beforeEach(() => {
      h.platform = "android";
    });

    it("streams into a <video> inside the element", async () => {
      await createCache();
      const handle = fakeStreamHandle(URL_MP4);
      const streamSpy = vi.spyOn(cache.core, "stream").mockReturnValue(handle as any);
      const el = makeElement({ "stream-options": '{"prefetchBytes":4096}', muted: "" });
      document.body.appendChild(el);

      await (el as any).create();

      expect(streamSpy).toHaveBeenCalledWith(
        URL_MP4,
        expect.objectContaining({ cacheKey: URL_MP4, prefetchBytes: 4096, downloadMode: "progressive" }),
      );
      const video = el.querySelector("video")!;
      expect(video).not.toBeNull();
      expect(video.hasAttribute("playsinline")).toBe(true);
      expect(video.muted).toBe(true);
      expect(handle.attach).toHaveBeenCalledWith(video);
      expect((el as any).cacheKey).toBe(URL_MP4);
      expect(logs.some((l) => l.event === LogEvent.configOptionDowngraded)).toBe(false);
    });

    it("routes verbs to the stream handle and relays its events", async () => {
      await createCache();
      const handle = fakeStreamHandle(URL_MP4);
      vi.spyOn(cache.core, "stream").mockReturnValue(handle as any);
      const el = makeElement();
      const updates: any[] = [];
      const progress: any[] = [];
      el.addEventListener("player-update", (e) => updates.push((e as CustomEvent).detail));
      el.addEventListener("player-cache-progress", (e) => progress.push((e as CustomEvent).detail));

      await (el as any).play();
      await (el as any).seek(2500);
      await (el as any).pause();
      expect(handle.play).toHaveBeenCalled();
      expect(handle.seek).toHaveBeenCalledWith(2500);
      expect(handle.pause).toHaveBeenCalled();

      handle.listeners.timeupdate({ currentTime: 4, duration: 20, isPlaying: true });
      handle.listeners.cacheProgress({ cachedBytes: 10, totalSize: 100, percent: 10, ranges: [] });
      expect(updates[0]).toMatchObject({ currentTime: 4, duration: 20, isPlaying: true, cacheKey: URL_MP4 });
      expect(progress[0]).toMatchObject({ cachedBytes: 10, totalSize: 100, percent: 10, cacheKey: URL_MP4 });
      expect((el as any).currentTime).toBe(4);

      await (el as any).destroy();
      expect(handle.cancel).toHaveBeenCalled();
      expect(el.querySelector("video")).toBeNull();
    });
  });

  describe("on iOS", () => {
    beforeEach(() => {
      h.platform = "ios";
    });

    it("downloads then plays, and logs the downgrade", async () => {
      await createCache();
      expect(cache.stream).toBeUndefined();
      const streamSpy = vi.spyOn(cache.core, "stream");
      const el = makeElement({ "playback-mode": "stream" });
      document.body.appendChild(el);

      await (el as any).create();

      expect(streamSpy).not.toHaveBeenCalled();
      const video = el.querySelector("video")!;
      expect(video.src).toMatch(/^blob:player-\d+$/);
      expect((el as any).cacheKey).toBe(URL_MP4);
      expect(logs).toContainEqual(
        expect.objectContaining({
          event: LogEvent.configOptionDowngraded,
          context: expect.objectContaining({ field: "playback-mode", reason: "no-media-source" }),
        }),
      );
    });

    it("the download tier plays the local file without a downgrade line", async () => {
      await createCache();
      const el = makeElement({ "playback-mode": "download" });
      await (el as any).create();
      expect(el.querySelector("video")!.src).toMatch(/^blob:player-/);
      expect(logs.some((l) => l.event === LogEvent.configOptionDowngraded)).toBe(false);
    });

    it("relays the element's playback events", async () => {
      await createCache();
      const el = makeElement({ "playback-mode": "download" });
      const updates: any[] = [];
      el.addEventListener("player-update", (e) => updates.push((e as CustomEvent).detail));
      await (el as any).create();
      el.querySelector("video")!.dispatchEvent(new Event("timeupdate"));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({ playerId: (el as any).playerId, cacheKey: URL_MP4 });
    });

    it("keeps a named cacheKey when a stream request downloads", async () => {
      await createCache();
      const el = makeElement({ "playback-mode": "stream", "stream-options": '{"cacheKey":"clip-v1"}' });
      await (el as any).create();
      expect((el as any).cacheKey).toBe("clip-v1");
      expect(await cache.has("clip-v1")).toBe(true);
    });

    it.each([
      ["https://cdn.test/master.m3u8", "{}", "HLS"],
      [URL_MP4, '{"format":"dash"}', "DASH"],
    ])("refuses an adaptive source it cannot download (%s)", async (url, options, label) => {
      await createCache();
      const el = makeElement({ "playback-mode": "stream", "stream-options": options });
      el.setAttribute("url", url);
      const errors: any[] = [];
      el.addEventListener("player-error", (e) => errors.push((e as CustomEvent).detail));

      await (el as any).create();

      expect(errors).toHaveLength(1);
      expect(errors[0].error).toMatch(new RegExp(`^${label} needs MediaSource`));
      expect(fetch).not.toHaveBeenCalled();
      expect(el.querySelector("video")).toBeNull();
    });
  });

  describe("download tier on Android", () => {
    beforeEach(() => {
      h.platform = "android";
    });

    it("keeps a named cacheKey", async () => {
      await createCache();
      const el = makeElement({ "playback-mode": "download", "stream-options": '{"cacheKey":"clip-v2"}' });
      await (el as any).create();
      expect((el as any).cacheKey).toBe("clip-v2");
      expect(await cache.has("clip-v2")).toBe(true);
    });
  });
});
