import { describe, it, expect, beforeEach } from "vitest";
import { createMediaCache } from "../../media-cache.js";
import { VideoMemberStore } from "../video-member-store.js";
import type { MediaCache } from "../../types.js";

/**
 * Custom `cacheKey` for adaptive (HLS/DASH) member storage — the web mirror of
 * the native `VideoMemberStoreConfig.cacheKey` tests
 * (`libmediacache/tests/test_video_member_store.cpp`,
 * `MediaCacheKit/.../CompositeAndVideoMemberTests.swift`). When set, the
 * explicit key becomes the composite parent identity; distinct manifest/segment
 * URLs still fetch by URL but group under one entry.
 */
describe("VideoMemberStore — custom cacheKey", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createMediaCache();
  });

  const MASTER = "https://cdn.example.com/hls/master.m3u8";
  const MASTER_B = "https://cdn.example.com/hls/master.m3u8?token=other";
  const SEG = "https://cdn.example.com/hls/seg_00001.ts";

  it("explicit cacheKey overrides the URL-derived parent key", () => {
    const store = new VideoMemberStore({
      cache,
      format: "hls",
      options: { cacheKey: "my-video-id" },
    });
    store.note(`${MASTER}?token=abc`, true);
    expect(store.parentKey).toBe("my-video-id");
    // URLs are still used for member ids (master → "manifest").
    expect(store.memberId(`${MASTER}?token=abc`)).toBe("manifest");
    expect(store.memberId(SEG)).toBe(SEG);
  });

  it("groups distinct manifest URLs under one shared cacheKey", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer as ArrayBuffer;

    const a = new VideoMemberStore({
      cache,
      format: "hls",
      options: { cacheKey: "shared-key" },
    });
    a.note(MASTER, true);
    await a.write(SEG, bytes, "segment");
    expect(a.parentKey).toBe("shared-key");

    // A second store over a DIFFERENT manifest URL but the same cacheKey reads
    // back the segment written by the first — proving URL ≠ identity.
    const b = new VideoMemberStore({
      cache,
      format: "hls",
      options: { cacheKey: "shared-key" },
    });
    b.note(MASTER_B, true);
    expect(b.parentKey).toBe("shared-key");
    expect(await b.read(SEG)).toEqual(bytes);
  });

  it("falls back to the normalized URL when no cacheKey is given", () => {
    const store = new VideoMemberStore({ cache, format: "hls" });
    store.note(MASTER, true);
    expect(store.parentKey).not.toBe("");
    expect(store.parentKey).toContain("master.m3u8");
  });
});
