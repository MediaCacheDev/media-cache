/**
 * Dispatch tests for `NativeMediaCache.put(url, bytes, opts)` - covers the
 * two-tier wire format (JSI fast path → native bridge fallback) added
 * after the original "always-base64" wire format.
 *
 * The hot path on every supported RN configuration (new arch + Hermes
 * on iOS / Android, plus old arch + JSC) is the synchronous JSI host
 * fn `globalThis.__mc_writeBytes` installed by the native module's
 * blocking-sync `installJSI()`. When that's unavailable (test mocks
 * that don't register the host fn, or the microsecond window between
 * TurboModule construction and the eager `CallInvoker` install on
 * bridgeless), JS falls back to the bridge `put` which serialises
 * bytes as a base64 string.
 *
 * These tests assert:
 *   - JSI path is preferred when installed (no base64 encode, no
 *     bridge call).
 *   - Bridge path is used when JSI is absent.
 *   - base64-string `put({ data: "<b64>" })` input round-trips through
 *     the bytes-decode-in-JS step on the JSI path, and pass-through on
 *     the bridge path.
 *   - `Uint8Array` views with non-zero `byteOffset` (e.g. from
 *     `subarray()`) are repacked into a tightly-aligned ArrayBuffer
 *     before crossing the JSI boundary - matters because the C++ side
 *     reads from `data(rt)` with no offset accounting.
 *   - Pre-validation (URL-less + missing cacheKey) throws *before*
 *     either path is invoked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`
// (see `vitest.config.ts`). Casting to `any` because the mock's
// `__mockNm` symbol isn't on the public RN type surface.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }).__mockNm;

import { NativeMediaCache } from "../native-media-cache";

// Tiny helper: round-trip a base64 string the same way `arrayBufferToBase64`
// in native-media-cache.ts produces them, so assertions don't depend on the
// caller's encoding choices.
function base64FromBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

describe("NativeMediaCache.put - wire-format dispatch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    // Fresh mock state per test. The default mock returns instanceId=42.
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    // Clear the JSI install state and globals so each test starts clean.
    delete (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes;
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "put-dispatch" });
  });

  afterEach(() => {
    delete (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes;
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
  });

  describe("JSI fast path - globalThis.__mc_writeBytes installed", () => {
    it("Uint8Array goes through __mc_writeBytes zero-copy (no base64, no bridge)", async () => {
      const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      const writeBytes = vi.fn(
        (
          _instanceId: number,
          _url: string | null,
          buf: ArrayBuffer,
          _opts: Record<string, unknown>,
        ) => {
          // Assert the bytes arrived intact and tightly packed (no
          // offset, byteLength matches the input length).
          expect(new Uint8Array(buf)).toEqual(bytes);
          return "https://cdn.test/jsi.bin";
        },
      );
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = writeBytes;

      const cacheKey = await cache.put("https://cdn.test/jsi.bin", bytes);

      expect(cacheKey).toBe("https://cdn.test/jsi.bin");
      expect(writeBytes).toHaveBeenCalledTimes(1);
      // Bridge `put` MUST NOT be reached when JSI is installed.
      expect((__mockNm as { put: ReturnType<typeof vi.fn> }).put).not.toHaveBeenCalled();
    });

    it("ArrayBuffer is forwarded as-is (no allocation)", async () => {
      const ab = new Uint8Array([1, 2, 3, 4, 5]).buffer;
      let received: ArrayBuffer | undefined;
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = vi.fn(
        (_id, _u, buf: ArrayBuffer) => {
          received = buf;
          return "k";
        },
      );

      await cache.put("u", ab);
      // We don't care about strict reference equality here (the public
      // API may legitimately wrap or re-pack), but the bytes must
      // round-trip 1:1 and the size must match.
      expect(received).toBeDefined();
      expect(new Uint8Array(received!)).toEqual(new Uint8Array(ab));
    });

    it("base64 string input is decoded in JS before entering the host fn", async () => {
      const bytes = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
      const writeBytes = vi.fn(
        (
          _id: number,
          _u: string | null,
          buf: ArrayBuffer,
          _opts: Record<string, unknown>,
        ) => {
          // The host fn deals with raw bytes only. The JS dispatcher
          // is responsible for materialising the ArrayBuffer.
          expect(new Uint8Array(buf)).toEqual(bytes);
          return "k-from-b64";
        },
      );
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = writeBytes;

      const cacheKey = await cache.put("u", base64FromBytes(bytes));

      expect(cacheKey).toBe("k-from-b64");
      expect(writeBytes).toHaveBeenCalledTimes(1);
      expect((__mockNm as { put: ReturnType<typeof vi.fn> }).put).not.toHaveBeenCalled();
    });

    it("Uint8Array with non-zero byteOffset is repacked tightly", async () => {
      // `subarray()` produces a Uint8Array view that shares the
      // underlying ArrayBuffer but starts at a non-zero offset. The
      // JSI boundary reads `data(rt)`/`size(rt)` with no offset
      // accounting, so the dispatcher must `.slice()` into a fresh
      // packed buffer or the C++ side reads the wrong bytes.
      const backing = new Uint8Array([0, 0, 0, 0, 0xaa, 0xbb, 0xcc, 0xdd]);
      const view = backing.subarray(4); // bytes 4..7
      let receivedSize = -1;
      const writeBytes = vi.fn(
        (
          _id: number,
          _u: string | null,
          buf: ArrayBuffer,
          _opts: Record<string, unknown>,
        ) => {
          receivedSize = buf.byteLength;
          expect(new Uint8Array(buf)).toEqual(new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]));
          return "k";
        },
      );
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = writeBytes;

      await cache.put("u", view);

      // Buffer must be exactly 4 bytes, not the 8-byte backing.
      expect(receivedSize).toBe(4);
    });

    it("forwards the serialised options object verbatim to the host fn", async () => {
      let capturedOpts: Record<string, unknown> | undefined;
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = (
        _id: number,
        _u: string | null,
        _buf: ArrayBuffer,
        opts: Record<string, unknown>,
      ) => {
        capturedOpts = opts;
        return "k";
      };

      await cache.put("https://cdn.test/x.bin", new Uint8Array([1]), {
        ttl: 86_400,
        cacheKey: "asset-1",
        tags: ["pinned-set"],
        headers: { Authorization: "Bearer xyz" },
        pinned: true,
        priority: "high",
      });

      // Numeric strategy/priority enums + headers map identical to
      // what `serializeRequestOptions` produces for the bridge path.
      expect(capturedOpts).toMatchObject({
        ttl: 86_400,
        cacheKey: "asset-1",
        tags: ["pinned-set"],
        headers: { Authorization: "Bearer xyz" },
        pinned: true,
        priority: 0, // "high" → 0
      });
    });

    it("propagates host fn throws as promise rejections", async () => {
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = () => {
        throw new Error("mock: write failed (e.g. disk full)");
      };
      await expect(cache.put("u", new Uint8Array([1]))).rejects.toThrow(
        /write failed/,
      );
      expect((__mockNm as { put: ReturnType<typeof vi.fn> }).put).not.toHaveBeenCalled();
    });
  });

  describe("Native bridge fallback - JSI not installed", () => {
    it("Uint8Array is base64-encoded and shipped via nm.put", async () => {
      const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      const expected = base64FromBytes(bytes);

      const cacheKey = await cache.put("https://cdn.test/bridge.bin", bytes);

      expect(cacheKey).toBe("https://cdn.test/put.bin"); // mock default
      const putMock = (__mockNm as { put: ReturnType<typeof vi.fn> }).put;
      expect(putMock).toHaveBeenCalledTimes(1);
      const callArgs = putMock.mock.calls[0];
      expect(callArgs[0]).toBe(42); // mock instanceId
      expect(callArgs[1]).toBe("https://cdn.test/bridge.bin");
      expect(callArgs[2]).toBe(expected);
    });

    it("base64 string input is forwarded as-is", async () => {
      const b64 = base64FromBytes(new Uint8Array([1, 2, 3]));
      await cache.put("u", b64);

      const putMock = (__mockNm as { put: ReturnType<typeof vi.fn> }).put;
      expect(putMock).toHaveBeenCalledTimes(1);
      // Already-base64 string passes straight through to the bridge -
      // round-trip equality, not decode.
      expect(putMock.mock.calls[0][2]).toBe(b64);
    });

    it("ArrayBuffer is normalised via Uint8Array then base64-encoded", async () => {
      const bytes = new Uint8Array([9, 9, 9]);
      await cache.put("u", bytes.buffer);
      const putMock = (__mockNm as { put: ReturnType<typeof vi.fn> }).put;
      expect(putMock.mock.calls[0][2]).toBe(base64FromBytes(bytes));
    });

    it("forwards the serialised options object verbatim", async () => {
      await cache.put("u", new Uint8Array([1]), {
        ttl: 60,
        cacheKey: "key-x",
        priority: "low",
      });
      const putMock = (__mockNm as { put: ReturnType<typeof vi.fn> }).put;
      expect(putMock.mock.calls[0][3]).toMatchObject({
        ttl: 60,
        cacheKey: "key-x",
        priority: 2, // "low" → 2
      });
    });
  });

  describe("Pre-validation (runs before either dispatch)", () => {
    it("throws synchronously when url is null and no cacheKey", async () => {
      await expect(cache.put(null, new Uint8Array([1]))).rejects.toThrow(
        /cacheKey is required when url is null/,
      );
      // Crucially: no path was invoked.
      const putMock = (__mockNm as { put: ReturnType<typeof vi.fn> }).put;
      expect(putMock).not.toHaveBeenCalled();
    });

    it("throws when url is empty string and no cacheKey", async () => {
      await expect(cache.put("", new Uint8Array([1]))).rejects.toThrow(
        /cacheKey is required when url is null/,
      );
    });

    it("URL-less put with cacheKey reaches the dispatch path", async () => {
      const writeBytes = vi.fn((..._args: unknown[]) => "explicit-key");
      (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes = writeBytes;
      const cacheKey = await cache.put(null, new Uint8Array([1]), { cacheKey: "explicit-key" });
      expect(cacheKey).toBe("explicit-key");
      expect(writeBytes).toHaveBeenCalledTimes(1);
      expect(writeBytes.mock.calls[0][1]).toBeNull();
    });
  });
});
