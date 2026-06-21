// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: vi.fn(() => false),
  },
}));

let mockPlugin: Record<string, any>;

vi.mock("../plugin-ref", () => ({
  getPluginRef: vi.fn(() => mockPlugin),
}));

import { MediaCachePlayerElement } from "../media-cache-player";

function createPlayer(attrs: Record<string, string> = {}): MediaCachePlayerElement {
  const el = new MediaCachePlayerElement();
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  return el;
}

describe("MediaCachePlayerElement", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Provide a mock ResizeObserver since jsdom doesn't have one
    (globalThis as any).ResizeObserver = class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
      constructor(_cb: any) {}
    };

    mockPlugin = {
      createPlayer: vi.fn().mockResolvedValue({ playerId: "p1", cacheKey: "k1" }),
      get: vi.fn().mockResolvedValue({ src: "blob:downloaded", key: "k1", fromCache: true, sizeBytes: 123 }),
      playerPlay: vi.fn().mockResolvedValue(undefined),
      playerPause: vi.fn().mockResolvedValue(undefined),
      playerSeek: vi.fn().mockResolvedValue(undefined),
      playerSetFullscreen: vi.fn().mockResolvedValue(undefined),
      destroyPlayer: vi.fn().mockResolvedValue(undefined),
      updatePlayerBounds: vi.fn().mockResolvedValue(undefined),
      addListener: vi.fn().mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) }),
    };
  });

  afterEach(() => {
    delete (globalThis as any).ResizeObserver;
  });

  describe("initial state", () => {
    it("has null playerId and cacheKey before create", () => {
      const el = createPlayer();
      expect(el.playerId).toBeNull();
      expect(el.cacheKey).toBeNull();
    });

    it("default state values", () => {
      const el = createPlayer();
      expect(el.currentTime).toBe(0);
      expect(el.duration).toBe(0);
      expect(el.isPlaying).toBe(false);
      expect(el.error).toBeNull();
    });
  });

  describe("create()", () => {
    it("requires cache-id and url attributes", async () => {
      const el = createPlayer();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await el.create();
      expect(mockPlugin.createPlayer).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it("calls plugin.createPlayer with correct args", async () => {
      const el = createPlayer({ "cache-id": "my-cache", url: "https://cdn.test/v.mp4" });
      document.body.appendChild(el);
      await el.create();
      expect(mockPlugin.createPlayer).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheId: "my-cache",
          url: "https://cdn.test/v.mp4",
          options: expect.objectContaining({ downloadMode: "progressive" }),
        }),
      );
      expect(el.playerId).toBe("p1");
      expect(el.cacheKey).toBe("k1");
      document.body.removeChild(el);
    });

    it("is idempotent — second call is a no-op", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      await el.create();
      expect(mockPlugin.createPlayer).toHaveBeenCalledTimes(1);
      document.body.removeChild(el);
    });

    it("subscribes to videoPlaybackEvent", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      expect(mockPlugin.addListener).toHaveBeenCalledWith(
        "videoPlaybackEvent",
        expect.any(Function),
      );
      document.body.removeChild(el);
    });
  });

  describe("play/pause/seek/setFullscreen", () => {
    it("play auto-creates if needed then calls plugin", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.play();
      expect(mockPlugin.createPlayer).toHaveBeenCalled();
      expect(mockPlugin.playerPlay).toHaveBeenCalledWith({ playerId: "p1" });
      document.body.removeChild(el);
    });

    it("pause is no-op without playerId", async () => {
      const el = createPlayer();
      await el.pause();
      expect(mockPlugin.playerPause).not.toHaveBeenCalled();
    });

    it("seek is no-op without playerId", async () => {
      const el = createPlayer();
      await el.seek(5000);
      expect(mockPlugin.playerSeek).not.toHaveBeenCalled();
    });

    it("seek calls plugin with positionMs", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      await el.seek(5000);
      expect(mockPlugin.playerSeek).toHaveBeenCalledWith({
        playerId: "p1",
        positionMs: 5000,
      });
      document.body.removeChild(el);
    });

    it("setFullscreen calls plugin", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      await el.setFullscreen(true);
      expect(mockPlugin.playerSetFullscreen).toHaveBeenCalledWith({
        playerId: "p1",
        fullscreen: true,
      });
      document.body.removeChild(el);
    });
  });

  describe("destroy()", () => {
    it("calls plugin.destroyPlayer and resets state", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      await el.destroy();
      expect(mockPlugin.destroyPlayer).toHaveBeenCalledWith({ playerId: "p1" });
      expect(el.playerId).toBeNull();
      expect(el.cacheKey).toBeNull();
      expect(el.isPlaying).toBe(false);
      expect(el.currentTime).toBe(0);
      expect(el.duration).toBe(0);
      expect(el.error).toBeNull();
      document.body.removeChild(el);
    });

    it("is idempotent", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      await el.destroy();
      await el.destroy();
      expect(mockPlugin.destroyPlayer).toHaveBeenCalledTimes(1);
      document.body.removeChild(el);
    });
  });

  describe("event handling", () => {
    it("dispatches player-update on playback event", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();

      const listenerCb = mockPlugin.addListener.mock.calls[0][1];
      const events: CustomEvent[] = [];
      el.addEventListener("player-update", (e) => events.push(e as CustomEvent));

      listenerCb({ playerId: "p1", currentTime: 5.0, duration: 60.0, isPlaying: true });

      expect(events.length).toBe(1);
      expect(el.currentTime).toBe(5.0);
      expect(el.duration).toBe(60.0);
      expect(el.isPlaying).toBe(true);
      document.body.removeChild(el);
    });

    it("dispatches player-error on error event", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();

      const listenerCb = mockPlugin.addListener.mock.calls[0][1];
      const errors: CustomEvent[] = [];
      el.addEventListener("player-error", (e) => errors.push(e as CustomEvent));

      listenerCb({ playerId: "p1", error: "Decode failed" });

      expect(errors.length).toBe(1);
      expect(el.error).toBe("Decode failed");
      expect(el.isPlaying).toBe(false);
      document.body.removeChild(el);
    });

    it("ignores events for other playerIds", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();

      const listenerCb = mockPlugin.addListener.mock.calls[0][1];
      listenerCb({ playerId: "other", currentTime: 99.0 });
      expect(el.currentTime).toBe(0);
      document.body.removeChild(el);
    });
  });

  describe("connectedCallback / disconnectedCallback", () => {
    it("sets display and overflow styles on connect", () => {
      const el = createPlayer();
      document.body.appendChild(el);
      expect(el.style.overflow).toBe("hidden");
      // Clean up without triggering async destroy
      document.body.removeChild(el);
    });

    it("calls destroy on disconnect when playerId exists", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u" });
      document.body.appendChild(el);
      await el.create();
      document.body.removeChild(el);
      // disconnectedCallback calls this.destroy() which is async
      await new Promise((r) => setTimeout(r, 10));
      expect(mockPlugin.destroyPlayer).toHaveBeenCalled();
    });
  });

  describe('playback-mode="download" (simple tier)', () => {
    it("runs get() first, then createPlayer with the native player in download mode", async () => {
      const el = createPlayer({
        "cache-id": "my-cache",
        url: "https://cdn.test/v.mp4",
        "playback-mode": "download",
      });
      document.body.appendChild(el);
      await el.create();

      expect(mockPlugin.get).toHaveBeenCalledWith(
        expect.objectContaining({ cacheId: "my-cache", url: "https://cdn.test/v.mp4" }),
      );
      // Download tier still uses the SAME native overlay player — just with the
      // resolved local file and no cache data source in the playback path.
      expect(mockPlugin.createPlayer).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheId: "my-cache",
          url: "https://cdn.test/v.mp4",
          playbackMode: "download",
          localSrc: "blob:downloaded",
        }),
      );
      // get() must precede createPlayer.
      expect(mockPlugin.get.mock.invocationCallOrder[0]).toBeLessThan(
        mockPlugin.createPlayer.mock.invocationCallOrder[0],
      );
      expect(el.playerId).toBe("p1");
      // No in-WebView <video> is created by the component for the native tier.
      expect(el.querySelector("video")).toBeNull();
      document.body.removeChild(el);
    });

    it("forwards cache-strategy to get()", async () => {
      const el = createPlayer({
        "cache-id": "c",
        url: "u",
        "playback-mode": "download",
        "cache-strategy": "cache-first",
      });
      document.body.appendChild(el);
      await el.create();
      expect(mockPlugin.get).toHaveBeenCalledWith(
        expect.objectContaining({ options: { strategy: "cache-first" } }),
      );
      document.body.removeChild(el);
    });

    it("seek goes through the native player bridge", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u", "playback-mode": "download" });
      document.body.appendChild(el);
      await el.create();
      await el.seek(5000);
      expect(mockPlugin.playerSeek).toHaveBeenCalledWith({ playerId: "p1", positionMs: 5000 });
      document.body.removeChild(el);
    });

    it("destroy tears down the native player and resets state", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u", "playback-mode": "download" });
      document.body.appendChild(el);
      await el.create();
      await el.destroy();
      expect(mockPlugin.destroyPlayer).toHaveBeenCalledWith({ playerId: "p1" });
      expect(el.playerId).toBeNull();
      expect(el.cacheKey).toBeNull();
      document.body.removeChild(el);
    });

    it("dispatches player-error and skips createPlayer when get() resolves null", async () => {
      mockPlugin.get.mockResolvedValueOnce(null);
      const el = createPlayer({ "cache-id": "c", url: "u", "playback-mode": "download" });
      document.body.appendChild(el);
      const errors: CustomEvent[] = [];
      el.addEventListener("player-error", (e) => errors.push(e as CustomEvent));
      await el.create();
      expect(errors.length).toBe(1);
      expect(mockPlugin.createPlayer).not.toHaveBeenCalled();
      expect(el.playerId).toBeNull();
      document.body.removeChild(el);
    });

    it("is idempotent — second create is a no-op", async () => {
      const el = createPlayer({ "cache-id": "c", url: "u", "playback-mode": "download" });
      document.body.appendChild(el);
      await el.create();
      await el.create();
      expect(mockPlugin.get).toHaveBeenCalledTimes(1);
      document.body.removeChild(el);
    });
  });

  describe("plugin unavailable", () => {
    it("create logs error when plugin is null", async () => {
      const { getPluginRef } = await import("../plugin-ref");
      (getPluginRef as any).mockReturnValue(null);

      const el = createPlayer({ "cache-id": "c", url: "u" });
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      // Don't append to DOM to avoid connectedCallback side effects
      await el.create();
      expect(consoleSpy).toHaveBeenCalled();
      expect(el.playerId).toBeNull();
      consoleSpy.mockRestore();
    });
  });
});
