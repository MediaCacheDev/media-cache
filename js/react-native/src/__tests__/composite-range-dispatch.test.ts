/**
 * Dispatch tests for the byte-range read + composite-member surface added
 * for HLS/DASH "one cache entry per video" support:
 *   - `cache.get({ range })`        - top-level slice get (option marshalling)
 *   - `cache.readRange(cacheKey, s, e)`  - range read-back (bytes)
 *   - `cache.composite(parent)`     - fluent member handle (read/write/has/list/evict)
 *   - `NativeMediaCache.byteRangeMemberId` - pure-JS id convention
 *
 * Every BINARY method follows the same two-tier wire format as `get`/`put`:
 *   1. New arch - synchronous JSI host fn (`__mc_readRange`,
 *      `__mc_compositeReadMember`, `__mc_compositeWriteMember`): zero-copy
 *      ArrayBuffer in/out, no base64, no bridge round-trip.
 *   2. Old arch - base64 bridge fallback (`nm.readRange`, `nm.composite*`).
 * Non-binary members (`has`/`list`/`evict`) use the plain bridge (no base64).
 *
 * These tests assert the JSI fast path is preferred when installed, the bridge
 * fallback is used (with base64 round-trip) otherwise, "not present" maps to
 * `null`, and option/argument marshalling matches the native contract.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }).__mockNm;

import { NativeMediaCache, serializeRequestOptions } from "../native-media-cache";

function b64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

describe("HLS/DASH range + composite dispatch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    delete (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes;
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    delete (globalThis as { __mc_readRange?: unknown }).__mc_readRange;
    delete (globalThis as { __mc_compositeReadMember?: unknown }).__mc_compositeReadMember;
    delete (globalThis as { __mc_compositeWriteMember?: unknown }).__mc_compositeWriteMember;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "range-composite" });
  });

  afterEach(() => {
    delete (globalThis as { __mc_readRange?: unknown }).__mc_readRange;
    delete (globalThis as { __mc_compositeReadMember?: unknown }).__mc_compositeReadMember;
    delete (globalThis as { __mc_compositeWriteMember?: unknown }).__mc_compositeWriteMember;
  });

  // ── get({ range }) option marshalling ───────────────────────────────
  describe("get({ range }) → fromBytes/toBytes", () => {
    it("serializeRequestOptions maps range to native fromBytes/toBytes", () => {
      const opts = serializeRequestOptions({ range: { fromBytes: 100, toBytes: 500 } });
      expect(opts.fromBytes).toBe(100);
      expect(opts.toBytes).toBe(500);
    });

    it("omits fromBytes/toBytes when no range is given", () => {
      const opts = serializeRequestOptions({ ttl: 60 });
      expect(opts.fromBytes).toBeUndefined();
      expect(opts.toBytes).toBeUndefined();
    });

    it("forwards range through cache.get to the native bridge", async () => {
      await cache.get("https://cdn.test/v.mp4", { range: { fromBytes: 0, toBytes: 1024 } });
      const getMock = __mockNm.get as ReturnType<typeof vi.fn>;
      expect(getMock).toHaveBeenCalledTimes(1);
      const nativeOpts = getMock.mock.calls[0][2] as Record<string, unknown>;
      expect(nativeOpts).toMatchObject({ fromBytes: 0, toBytes: 1024 });
    });
  });

  // ── readRange ────────────────────────────────────────────────────────
  describe("readRange - JSI fast path", () => {
    it("uses __mc_readRange and returns the ArrayBuffer zero-copy", async () => {
      const out = new Uint8Array([1, 2, 3, 4]).buffer;
      const fn = vi.fn(() => out);
      (globalThis as { __mc_readRange?: unknown }).__mc_readRange = fn;

      const res = await cache.readRange("v.mp4", 0, 4);

      expect(res).toBe(out);
      expect(fn).toHaveBeenCalledWith(42, "v.mp4", 0, 4);
      expect(__mockNm.readRange).not.toHaveBeenCalled();
    });

    it("returns null when the host fn reports the range absent", async () => {
      (globalThis as { __mc_readRange?: unknown }).__mc_readRange = vi.fn(() => null);
      expect(await cache.readRange("v.mp4", 0, 4)).toBeNull();
    });
  });

  describe("readRange - bridge fallback", () => {
    it("decodes base64 from nm.readRange into an ArrayBuffer", async () => {
      (__mockNm.readRange as ReturnType<typeof vi.fn>).mockResolvedValueOnce(b64([0xaa, 0xbb, 0xcc]));
      const res = await cache.readRange("v.mp4", 8, 11);
      expect(res).not.toBeNull();
      expect(new Uint8Array(res!)).toEqual(new Uint8Array([0xaa, 0xbb, 0xcc]));
      expect(__mockNm.readRange).toHaveBeenCalledWith(42, "v.mp4", 8, 11);
    });

    it("maps an empty bridge result to null (range not present)", async () => {
      (__mockNm.readRange as ReturnType<typeof vi.fn>).mockResolvedValueOnce("");
      expect(await cache.readRange("v.mp4", 0, 4)).toBeNull();
    });
  });

  describe("readRange - validation", () => {
    it("throws on inverted / zero-length / negative ranges before dispatch", async () => {
      await expect(cache.readRange("k", 10, 10)).rejects.toThrow(/invalid range/);
      await expect(cache.readRange("k", 10, 5)).rejects.toThrow(/invalid range/);
      await expect(cache.readRange("k", -1, 5)).rejects.toThrow(/invalid range/);
      expect(__mockNm.readRange).not.toHaveBeenCalled();
    });
  });

  // ── composite().write ────────────────────────────────────────────────
  describe("composite().write - JSI fast path", () => {
    it("sends bytes zero-copy via __mc_compositeWriteMember (no base64, no bridge)", async () => {
      const fn = vi.fn();
      (globalThis as { __mc_compositeWriteMember?: unknown }).__mc_compositeWriteMember = fn;

      const bytes = new Uint8Array([5, 6, 7]);
      await cache.composite("video-1").write("seg-0", bytes, 3600);

      expect(fn).toHaveBeenCalledTimes(1);
      const [id, parent, member, buf, ttl] = fn.mock.calls[0];
      expect(id).toBe(42);
      expect(parent).toBe("video-1");
      expect(member).toBe("seg-0");
      expect(new Uint8Array(buf as ArrayBuffer)).toEqual(bytes);
      expect(ttl).toBe(3600);
      expect(__mockNm.compositeWriteMember).not.toHaveBeenCalled();
    });

    it("repacks an offset Uint8Array view tightly before the boundary", async () => {
      let size = -1;
      (globalThis as { __mc_compositeWriteMember?: unknown }).__mc_compositeWriteMember = vi.fn(
        (_i, _p, _m, buf: ArrayBuffer) => {
          size = buf.byteLength;
          expect(new Uint8Array(buf)).toEqual(new Uint8Array([0xaa, 0xbb]));
        },
      );
      const view = new Uint8Array([0, 0, 0xaa, 0xbb]).subarray(2);
      await cache.composite("v").write("m", view);
      expect(size).toBe(2);
    });
  });

  describe("composite().write - bridge fallback", () => {
    it("base64-encodes bytes and forwards to nm.compositeWriteMember", async () => {
      const bytes = new Uint8Array([0xde, 0xad]);
      await cache.composite("video-1").write("seg-1", bytes); // default ttl -1

      const w = __mockNm.compositeWriteMember as ReturnType<typeof vi.fn>;
      expect(w).toHaveBeenCalledWith(42, "video-1", "seg-1", b64([0xde, 0xad]), -1);
    });
  });

  // ── composite().read ─────────────────────────────────────────────────
  describe("composite().read", () => {
    it("JSI fast path returns the member ArrayBuffer", async () => {
      const out = new Uint8Array([9, 9]).buffer;
      (globalThis as { __mc_compositeReadMember?: unknown }).__mc_compositeReadMember = vi.fn(() => out);
      const res = await cache.composite("v").read("seg-0");
      expect(res).toBe(out);
      expect(__mockNm.compositeReadMember).not.toHaveBeenCalled();
    });

    it("bridge fallback decodes base64", async () => {
      (__mockNm.compositeReadMember as ReturnType<typeof vi.fn>).mockResolvedValueOnce(b64([1, 2, 3]));
      const res = await cache.composite("v").read("seg-0");
      expect(new Uint8Array(res!)).toEqual(new Uint8Array([1, 2, 3]));
      expect(__mockNm.compositeReadMember).toHaveBeenCalledWith(42, "v", "seg-0");
    });

    it("bridge empty result maps to null", async () => {
      (__mockNm.compositeReadMember as ReturnType<typeof vi.fn>).mockResolvedValueOnce("");
      expect(await cache.composite("v").read("missing")).toBeNull();
    });
  });

  // ── composite().has / list / evict (plain bridge, no base64) ─────────
  describe("composite().has / list / evict", () => {
    it("has() delegates to nm.compositeHasMember", async () => {
      (__mockNm.compositeHasMember as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);
      expect(await cache.composite("v").has("seg-0")).toBe(true);
      expect(__mockNm.compositeHasMember).toHaveBeenCalledWith(42, "v", "seg-0");
    });

    it("list() returns the member info array from the bridge", async () => {
      const members = await cache.composite("v").list();
      // `size` is `length` under the shared contract's name.
      expect(members).toEqual([{ id: "seg-0", offset: 0, length: 2, size: 2, present: true }]);
      expect(__mockNm.compositeListMembers).toHaveBeenCalledWith(42, "v");
    });

    it("evict() delegates to nm.compositeEvictMember", async () => {
      await cache.composite("v").evict("seg-0");
      expect(__mockNm.compositeEvictMember).toHaveBeenCalledWith(42, "v", "seg-0");
    });

    it("exposes the parentKey on the handle", () => {
      expect(cache.composite("video-42").parentCacheKey).toBe("video-42");
    });
  });

  // ── byteRangeMemberId (pure JS, cross-binding convention) ────────────
  describe("NativeMediaCache.byteRangeMemberId", () => {
    it("matches the shared <url>#<start>-<end> convention", () => {
      expect(NativeMediaCache.byteRangeMemberId("https://x/v.mp4", 0, 1024)).toBe(
        "https://x/v.mp4#0-1024",
      );
    });
  });
});
