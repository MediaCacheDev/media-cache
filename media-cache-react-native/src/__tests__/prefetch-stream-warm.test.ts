/**
 * Phase 4 — canonical video-prefetch shapes on the RN `MediaCache`:
 *   - prefetchStream(url, options?)   canonical, url-first (key from cacheKey)
 *   - prefetchStream(key, url, opts?) legacy alias, still works
 *   - warmVideoSection(url, options?) cache-level (member store implicit)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }).__mockNm;

import { MediaCache } from "../MediaCache";

describe("MediaCache.prefetchStream (RN)", () => {
  let cache: MediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    cache = await MediaCache.create({ name: "ps" });
  });

  it("canonical (url, options): derives the native key from cacheKey", async () => {
    await cache.prefetchStream("https://cdn/v.mp4", {
      cacheKey: "vid-1",
      prefetchBytes: 65536,
    });
    const call = __mockNm.prefetchStream.mock.calls[0];
    // (instanceId, key, url, bytes, seconds, opts)
    expect(call[1]).toBe("vid-1");
    expect(call[2]).toBe("https://cdn/v.mp4");
    expect(call[3]).toBe(65536);
  });

  it("canonical (url) with no cacheKey: key falls back to the URL", async () => {
    await cache.prefetchStream("https://cdn/v.mp4", { prefetchSeconds: 4 });
    const call = __mockNm.prefetchStream.mock.calls[0];
    expect(call[1]).toBe("https://cdn/v.mp4");
    expect(call[2]).toBe("https://cdn/v.mp4");
    expect(call[4]).toBe(4);
  });

  it("legacy (key, url, options): still supported", async () => {
    await cache.prefetchStream("feed-key", "https://cdn/v.mp4", {
      prefetchBytes: 1024,
    });
    const call = __mockNm.prefetchStream.mock.calls[0];
    expect(call[1]).toBe("feed-key");
    expect(call[2]).toBe("https://cdn/v.mp4");
    expect(call[3]).toBe(1024);
  });
});

describe("MediaCache.warmVideoSection (RN)", () => {
  let cache: MediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    cache = await MediaCache.create({ name: "wvs" });
  });

  it("creates an implicit member store, warms, and closes it", async () => {
    const res = await cache.warmVideoSection("https://cdn/master.m3u8", {
      fromSec: 0,
      toSec: 8,
      bitrate: "lowest",
    });

    // Implicit store lifecycle.
    expect(__mockNm.createVideoMemberStore).toHaveBeenCalledTimes(1);
    expect(__mockNm.destroyVideoMemberStore).toHaveBeenCalledTimes(1);

    // Warmed with the window + rendition (variantPreference 1 == lowest).
    const call = __mockNm.warmVideoSection.mock.calls[0];
    expect(call[2]).toBe("https://cdn/master.m3u8"); // manifestUrl
    expect(call[3]).toBe(0); // fromSec
    expect(call[4]).toBe(8); // toSec
    expect(call[5]).toBe(1); // variantPreference: lowest

    expect(res).toEqual({
      parentKey: "https://cdn/master.m3u8",
      format: "hls",
      membersWarmed: 4,
      membersFailed: 0,
    });
  });

  it("detects DASH from the .mpd extension and honors a per-call cacheKey", async () => {
    const res = await cache.warmVideoSection("https://cdn/manifest.mpd", {
      cacheKey: "movie-9",
    });
    expect(res.format).toBe("dash");
    expect(res.parentKey).toBe("movie-9");
  });

  it("accepts an explicit format for an extensionless manifest URL", async () => {
    const res = await cache.warmVideoSection("https://cdn/stream?token=x", {
      format: "hls",
    });
    expect(res.format).toBe("hls");
  });

  it("rejects a progressive URL with a helpful error", async () => {
    await expect(cache.warmVideoSection("https://cdn/clip.mp4")).rejects.toThrow(
      /warmVideoSection/,
    );
    // No store was leaked.
    expect(__mockNm.createVideoMemberStore).not.toHaveBeenCalled();
  });

  it("closes the store even when the warm throws", async () => {
    __mockNm.warmVideoSection.mockRejectedValueOnce(new Error("native boom"));
    await expect(
      cache.warmVideoSection("https://cdn/master.m3u8"),
    ).rejects.toThrow("native boom");
    expect(__mockNm.destroyVideoMemberStore).toHaveBeenCalledTimes(1);
  });
});
