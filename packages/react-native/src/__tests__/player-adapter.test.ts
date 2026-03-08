import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache, MemoryStorageAdapter } from "media-cache-core";
import type { MediaCache } from "media-cache-core";
import { createPlayerAdapter } from "../adapters/player-adapter.js";
import { createRNVideoAdapter } from "../adapters/rn-video-adapter.js";
import { createExpoVideoAdapter } from "../adapters/expo-video-adapter.js";

function createMockFetcher(body: string = "video-bytes") {
  const encoder = new TextEncoder();
  const data = encoder.encode(body);
  return vi.fn(async () =>
    new Response(data, {
      status: 200,
      headers: { "Content-Length": String(data.byteLength) },
    })
  );
}

describe("PlayerAdapter", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: createMockFetcher(),
    });
  });

  describe("createPlayerAdapter", () => {
    it("returns a valid adapter with all methods", () => {
      const adapter = createPlayerAdapter(cache, "https://cdn.example.com/v.mp4");

      expect(typeof adapter.getStreamUri).toBe("function");
      expect(typeof adapter.getBufferedRanges).toBe("function");
      expect(typeof adapter.onPlay).toBe("function");
      expect(typeof adapter.onPause).toBe("function");
      expect(typeof adapter.onSeek).toBe("function");
      expect(typeof adapter.onPlaybackEnd).toBe("function");
      expect(typeof adapter.onError).toBe("function");
      expect(typeof adapter.destroy).toBe("function");

      adapter.destroy();
    });

    it("returns a streamUri (original URL as fallback before download completes)", () => {
      const adapter = createPlayerAdapter(cache, "https://cdn.example.com/v.mp4");
      const uri = adapter.getStreamUri();
      expect(uri).toBe("https://cdn.example.com/v.mp4");
      adapter.destroy();
    });

    it("accepts player lifecycle events without throwing", () => {
      const adapter = createPlayerAdapter(cache, "https://cdn.example.com/v.mp4");

      expect(() => adapter.onPlay(0)).not.toThrow();
      expect(() => adapter.onPlay(5000)).not.toThrow();
      expect(() => adapter.onPause()).not.toThrow();
      expect(() => adapter.onSeek(120_000)).not.toThrow();
      expect(() => adapter.onPlaybackEnd()).not.toThrow();
      expect(() => adapter.onError(new Error("test"))).not.toThrow();

      adapter.destroy();
    });

    it("reports empty buffered ranges before download", () => {
      const adapter = createPlayerAdapter(cache, "https://cdn.example.com/v.mp4");
      // Before download completes, streamUri is the original URL (fallback)
      // so bufferedRanges is empty
      const ranges = adapter.getBufferedRanges();
      expect(ranges).toEqual([]);
      adapter.destroy();
    });

    it("can be destroyed without error", () => {
      const adapter = createPlayerAdapter(cache, "https://cdn.example.com/v.mp4");
      expect(() => adapter.destroy()).not.toThrow();
      // Double destroy should also be safe
      expect(() => adapter.destroy()).not.toThrow();
    });
  });

  describe("createRNVideoAdapter", () => {
    it("creates a valid adapter with RN defaults", () => {
      const adapter = createRNVideoAdapter(cache, "https://cdn.example.com/v.mp4");
      expect(typeof adapter.getStreamUri).toBe("function");
      adapter.destroy();
    });
  });

  describe("createExpoVideoAdapter", () => {
    it("creates a valid adapter with Expo defaults", () => {
      const adapter = createExpoVideoAdapter(cache, "https://cdn.example.com/v.mp4");
      expect(typeof adapter.getStreamUri).toBe("function");
      adapter.destroy();
    });
  });
});
