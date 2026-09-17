import { describe, it, expect, beforeEach, vi } from "vitest";
import { createMediaCache } from "../../media-cache.js";
import { VideoMemberStore } from "../video-member-store.js";
import type { ByteRange, MediaCache } from "../../types.js";

/**
 * `onMemberWritten` is what lets an adaptive stream report cached bytes at all:
 * hls.js and dash.js own their MSE buffers, but every segment still lands in
 * the cache as a composite member, and that is the coverage a buffer bar wants.
 * Run against a real cache rather than a mock, because the part worth proving
 * is that the getter resolves through the composite to real bytes.
 */
describe("VideoMemberStore - coverage hook", () => {
  let cache: MediaCache;

  beforeEach(() => {
    cache = createMediaCache();
  });

  const MASTER = "https://cdn.example.com/hls/master.m3u8";
  const SEG_A = "https://cdn.example.com/hls/seg_00001.ts";
  const SEG_B = "https://cdn.example.com/hls/seg_00002.ts";
  const eight = () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer as ArrayBuffer;
  const bytesIn = (ranges: ByteRange[]) =>
    ranges.reduce((a, r) => a + (r.toBytes - r.fromBytes), 0);

  it("reports the parent's coverage as members land", async () => {
    const seen: Array<() => Promise<ByteRange[]>> = [];
    const store = new VideoMemberStore({
      cache,
      format: "hls",
      onMemberWritten: (coverage) => seen.push(coverage),
    });
    store.note(MASTER, true);

    await store.write(SEG_A, eight(), "segment");
    expect(seen).toHaveLength(1);
    expect(bytesIn(await seen[0]())).toBe(8);

    await store.write(SEG_B, eight(), "segment");
    expect(seen).toHaveLength(2);
    // Coverage is the parent's, not the member's - the point of reading it
    // through the composite rather than summing what went past.
    expect(bytesIn(await seen[1]())).toBe(16);
  });

  it("fires for the manifest too, not just segments", async () => {
    const onMemberWritten = vi.fn();
    const store = new VideoMemberStore({
      cache,
      format: "hls",
      onMemberWritten,
    });
    store.note(MASTER, true);

    await store.write(MASTER, eight(), "manifest");

    expect(onMemberWritten).toHaveBeenCalledTimes(1);
  });

  it("stays silent when the strategy writes nothing", async () => {
    const onMemberWritten = vi.fn();
    const store = new VideoMemberStore({
      cache,
      format: "hls",
      options: { strategy: "cache-only" },
      onMemberWritten,
    });
    store.note(MASTER, true);

    await store.write(SEG_A, eight(), "segment");

    // Nothing was stored, so there is no new coverage to report.
    expect(onMemberWritten).not.toHaveBeenCalled();
  });

  it("is optional - a store without the hook still writes", async () => {
    const store = new VideoMemberStore({ cache, format: "hls" });
    store.note(MASTER, true);
    await expect(store.write(SEG_A, eight(), "segment")).resolves.toBeUndefined();
  });
});
