/**
 * Tests for the RN `VideoMemberStore` surface ("one cache entry per video")
 * and the native→JS signed-URL resolver round-trip bridge:
 *   - `cache.createVideoMemberStore(config)` - config marshalling + handle
 *   - note / getParentCacheKey / memberId / read / write / fetchThrough /
 *     signUrl / invalidateSignedUrl - argument + base64 marshalling
 *   - resolver round-trip - native emits `MediaCacheSignedUrlRequest`, JS
 *     resolves and replies via `resolveSignedUrlReply` /
 *     `resolveSignedUrlReplyError`, filtered by `{instanceId, storeId}`
 *   - `close()` - unregisters the resolver listener + destroys the native handle
 *
 * Binary payloads cross the bridge as base64 (no JSI fast path for the member
 * store yet - `fetchThrough` must run off the JS thread anyway).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }).__mockNm;
const __emitNativeEvent = (RN as unknown as { __emitNativeEvent: (n: string, p: any) => void }).__emitNativeEvent;
const __nativeListenerCount = (RN as unknown as { __nativeListenerCount: (n: string) => number }).__nativeListenerCount;
const __resetNativeEvents = (RN as unknown as { __resetNativeEvents: () => void }).__resetNativeEvents;

import { NativeMediaCache, serializeVideoMemberStoreConfig } from "../native-media-cache";

const SIGNED_URL_EVENT = "MediaCacheSignedUrlRequest";

function bytesOf(buf: ArrayBuffer | null): number[] {
  return buf ? Array.from(new Uint8Array(buf)) : [];
}

describe("VideoMemberStore (RN)", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    // Drop any resolver listeners leaked by stores left unclosed in prior
    // tests - the mock returns a fixed storeId so they'd otherwise cross-talk.
    __resetNativeEvents();
    cache = await NativeMediaCache.create({ name: "vms" });
  });

  // ── config serialization ────────────────────────────────────────────
  describe("serializeVideoMemberStoreConfig", () => {
    it("applies defaults, unset TTLs to -1", () => {
      const c = serializeVideoMemberStoreConfig(undefined, false);
      expect(c.strategy).toBe("cache-first");
      expect(c.manifestTtl).toBe(-1);
      expect(c.segmentTtl).toBe(-1);
      expect(c.keyTtl).toBe(-1);
      expect(c.includeQueryString).toBe(true);
      expect(c.chunkSizeBytes).toBe(0);
      expect(c.hasResolver).toBe(false);
      // Adaptive members are always chunk-stored, so the only shape knob here
      // is the eviction unit - and leaving it out is how it stays inherited.
      expect(c.videoEvictionMode).toBeUndefined();
    });

    it("marshals strategy, TTLs, headers, videoEvictionMode, format, hasResolver", () => {
      const c = serializeVideoMemberStoreConfig(
        {
          strategy: "network-first",
          manifestTtl: 10,
          segmentTtl: 3600,
          keyTtl: 86400,
          headers: { Authorization: "Bearer x" },
          includeQueryString: false,
          videoEvictionMode: "chunk",
          chunkSizeBytes: 1024,
          format: "hls",
        },
        true,
      );
      expect(c.strategy).toBe("network-first");
      expect(c.manifestTtl).toBe(10);
      expect(c.segmentTtl).toBe(3600);
      expect(c.keyTtl).toBe(86400);
      expect(c.headerKeys).toEqual(["Authorization"]);
      expect(c.headerValues).toEqual(["Bearer x"]);
      expect(c.includeQueryString).toBe(false);
      expect(c.videoEvictionMode).toBe("chunk");
      expect(c.chunkSizeBytes).toBe(1024);
      expect(c.format).toBe("hls");
      expect(c.hasResolver).toBe(true);
    });

    it("omits header arrays when there are no headers", () => {
      const c = serializeVideoMemberStoreConfig({ headers: {} }, false);
      expect(c.headerKeys).toBeUndefined();
      expect(c.headerValues).toBeUndefined();
    });

    // The wire has no `undefined`, so absent becomes -1 - which means a TTL of
    // 0 has to survive as 0. Both native modules used to fold it back to -1,
    // turning "revalidate the manifest on every read" into "never expires".
    it("keeps a TTL of 0 distinct from an absent one", () => {
      const zeroed = serializeVideoMemberStoreConfig(
        { ttl: 0, manifestTtl: 0, segmentTtl: 0, keyTtl: 0 },
        false,
      );
      expect(zeroed.ttl).toBe(0);
      expect(zeroed.manifestTtl).toBe(0);
      expect(zeroed.segmentTtl).toBe(0);
      expect(zeroed.keyTtl).toBe(0);

      const absent = serializeVideoMemberStoreConfig({}, false);
      expect(absent.ttl).toBe(-1);
      expect(absent.manifestTtl).toBe(-1);
    });
  });

  // ── creation + handle ───────────────────────────────────────────────
  describe("createVideoMemberStore", () => {
    it("calls native with the serialized config and resolves a handle", async () => {
      const store = await cache.createVideoMemberStore({ strategy: "cache-only" });
      expect(__mockNm.createVideoMemberStore).toHaveBeenCalledWith(
        42,
        expect.objectContaining({ strategy: "cache-only", hasResolver: false }),
      );
      expect(store).toBeTruthy();
    });

    it("passes hasResolver=true when a resolver is supplied", async () => {
      await cache.createVideoMemberStore({ resolveSignedUrl: () => ({ url: "x" }) });
      expect(__mockNm.createVideoMemberStore).toHaveBeenCalledWith(
        42,
        expect.objectContaining({ hasResolver: true }),
      );
    });
  });

  // ── pass-through methods ─────────────────────────────────────────────
  describe("member operations", () => {
    it("note forwards url + isManifest", async () => {
      const store = await cache.createVideoMemberStore();
      await store.note("https://cdn/master.m3u8", true);
      expect(__mockNm.videoMemberNote).toHaveBeenCalledWith(42, 7, "https://cdn/master.m3u8", true);
    });

    it("getParentKey returns the native parent key", async () => {
      const store = await cache.createVideoMemberStore();
      expect(await store.getParentCacheKey()).toBe("master.m3u8");
    });

    it("memberId with a range marshals start/end", async () => {
      const store = await cache.createVideoMemberStore();
      await store.memberId("https://cdn/seg.ts", { fromBytes: 0, toBytes: 100 });
      expect(__mockNm.videoMemberMemberId).toHaveBeenCalledWith(42, 7, "https://cdn/seg.ts", 0, 100);
    });

    it("memberId without a range marshals -1/-1", async () => {
      const store = await cache.createVideoMemberStore();
      await store.memberId("https://cdn/seg.ts");
      expect(__mockNm.videoMemberMemberId).toHaveBeenCalledWith(42, 7, "https://cdn/seg.ts", -1, -1);
    });

    it("read decodes base64 bytes to an ArrayBuffer", async () => {
      const store = await cache.createVideoMemberStore();
      const buf = await store.read("https://cdn/seg.ts");
      expect(bytesOf(buf)).toEqual([0x01, 0x02]);
    });

    it("read returns null on an empty (miss) payload", async () => {
      __mockNm.videoMemberRead.mockResolvedValueOnce("");
      const store = await cache.createVideoMemberStore();
      expect(await store.read("https://cdn/seg.ts")).toBeNull();
    });

    it("write encodes bytes + maps kind to int", async () => {
      const store = await cache.createVideoMemberStore();
      await store.write("https://cdn/master.m3u8", new Uint8Array([0xaa, 0xbb]), "manifest");
      const call = __mockNm.videoMemberWrite.mock.calls[0];
      expect(call[0]).toBe(42);
      expect(call[1]).toBe(7);
      expect(call[2]).toBe("https://cdn/master.m3u8");
      expect(Array.from(Buffer.from(call[3] as string, "base64"))).toEqual([0xaa, 0xbb]);
      expect(call[4]).toBe(0); // manifest
      expect(call[5]).toBe(-1);
      expect(call[6]).toBe(-1);
    });

    it("write defaults kind to segment (1) and accepts ArrayBuffer", async () => {
      const store = await cache.createVideoMemberStore();
      await store.write("https://cdn/seg.ts", new Uint8Array([0x09]).buffer);
      expect(__mockNm.videoMemberWrite.mock.calls[0][4]).toBe(1); // segment
    });

    it("fetchThrough decodes returned bytes + maps kind/range", async () => {
      const store = await cache.createVideoMemberStore();
      const buf = await store.fetchThrough("https://cdn/seg.ts", "key", { fromBytes: 5, toBytes: 9 });
      expect(bytesOf(buf)).toEqual([0x03, 0x04, 0x05]);
      expect(__mockNm.videoMemberFetchThrough).toHaveBeenCalledWith(42, 7, "https://cdn/seg.ts", 2, 5, 9);
    });

    it("signUrl + invalidateSignedUrl delegate to native", async () => {
      const store = await cache.createVideoMemberStore();
      expect(await store.signUrl("https://cdn/seg.ts", true)).toBe(
        "https://signed.test/seg-1.ts?sig=abc",
      );
      expect(__mockNm.videoMemberSignUrl).toHaveBeenCalledWith(42, 7, "https://cdn/seg.ts", true);
      await store.invalidateSignedUrl("https://cdn/seg.ts");
      expect(__mockNm.videoMemberInvalidateSignedUrl).toHaveBeenCalledWith(42, 7, "https://cdn/seg.ts");
    });
  });

  // ── signed-URL resolver round-trip ───────────────────────────────────
  describe("native→JS signed-URL resolver bridge", () => {
    it("runs the JS resolver and replies with the fresh signature", async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: "https://signed/seg.ts?sig=xyz",
        expiresAt: 1234,
      });
      await cache.createVideoMemberStore({ resolveSignedUrl: resolver });

      __emitNativeEvent(SIGNED_URL_EVENT, {
        instanceId: 42,
        storeId: 7,
        requestId: 101,
        cacheKey: "seg.ts",
      });
      // Let the resolver microtasks flush.
      await new Promise((r) => setTimeout(r, 0));

      expect(resolver).toHaveBeenCalledWith("seg.ts");
      expect(__mockNm.resolveSignedUrlReply).toHaveBeenCalledWith(
        42,
        101,
        "https://signed/seg.ts?sig=xyz",
        1234,
      );
    });

    it("defaults a missing expiresAt to -1", async () => {
      const resolver = vi.fn().mockResolvedValue({ url: "https://signed/seg.ts" });
      await cache.createVideoMemberStore({ resolveSignedUrl: resolver });
      __emitNativeEvent(SIGNED_URL_EVENT, { instanceId: 42, storeId: 7, requestId: 5, cacheKey: "seg.ts" });
      await new Promise((r) => setTimeout(r, 0));
      expect(__mockNm.resolveSignedUrlReply).toHaveBeenCalledWith(42, 5, "https://signed/seg.ts", -1);
    });

    it("replies with an error when the resolver throws", async () => {
      const resolver = vi.fn().mockRejectedValue(new Error("backend down"));
      await cache.createVideoMemberStore({ resolveSignedUrl: resolver });
      __emitNativeEvent(SIGNED_URL_EVENT, { instanceId: 42, storeId: 7, requestId: 9, cacheKey: "seg.ts" });
      await new Promise((r) => setTimeout(r, 0));
      expect(__mockNm.resolveSignedUrlReplyError).toHaveBeenCalledWith(42, 9, "backend down");
      expect(__mockNm.resolveSignedUrlReply).not.toHaveBeenCalled();
    });

    it("ignores events for a different storeId / instanceId", async () => {
      const resolver = vi.fn().mockResolvedValue({ url: "x" });
      await cache.createVideoMemberStore({ resolveSignedUrl: resolver });
      __emitNativeEvent(SIGNED_URL_EVENT, { instanceId: 42, storeId: 999, requestId: 1, cacheKey: "k" });
      __emitNativeEvent(SIGNED_URL_EVENT, { instanceId: 99, storeId: 7, requestId: 2, cacheKey: "k" });
      await new Promise((r) => setTimeout(r, 0));
      expect(resolver).not.toHaveBeenCalled();
    });

    it("does not install a listener when no resolver is configured", async () => {
      const before = __nativeListenerCount(SIGNED_URL_EVENT);
      await cache.createVideoMemberStore();
      expect(__nativeListenerCount(SIGNED_URL_EVENT)).toBe(before);
    });
  });

  // ── lifecycle ───────────────────────────────────────────────────────
  describe("close", () => {
    it("destroys the native handle + unregisters the resolver listener", async () => {
      const store = await cache.createVideoMemberStore({ resolveSignedUrl: () => ({ url: "x" }) });
      const withListener = __nativeListenerCount(SIGNED_URL_EVENT);
      expect(withListener).toBeGreaterThan(0);
      await store.close();
      expect(__mockNm.destroyVideoMemberStore).toHaveBeenCalledWith(42, 7);
      expect(__nativeListenerCount(SIGNED_URL_EVENT)).toBe(withListener - 1);
    });

    it("is idempotent and rejects further operations", async () => {
      const store = await cache.createVideoMemberStore();
      await store.close();
      await store.close(); // no throw, no double-destroy
      expect(__mockNm.destroyVideoMemberStore).toHaveBeenCalledTimes(1);
      await expect(store.note("https://cdn/x.ts")).rejects.toThrow(/closed/);
    });
  });
});
