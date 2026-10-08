/**
 * Dispatch tests for subscriber-aware cancellation.
 *
 * Several `get()`s for one URL are deduplicated onto a single transfer in the
 * C++ engine, so a cancel keyed only on the cache key abandons the bytes for
 * every caller sharing it - closing one popup would blank the same image in a
 * nav bar. The engine can refcount instead, but only if each caller is named:
 * `get()` mints an id, sends it as `requestId`, and `handle.cancel()` sends the
 * same id back so the engine can decide whether anyone is left.
 *
 * These guard that plumbing at the bridge boundary. The refcount *semantics*
 * (who wins, when bytes are discarded) are covered by test_cancel_refcount.cpp
 * in the native suite.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";

describe("handle.cancel() - request-scoped cancellation dispatch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "cancel-dispatch" });
  });

  function nativeGetOpts(callIndex = 0): Record<string, unknown> {
    const getMock = __mockNm.get as ReturnType<typeof vi.fn>;
    return getMock.mock.calls[callIndex][2] as Record<string, unknown>;
  }

  it("sends a requestId with every get so the fetch has an identity to cancel", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    await handle;
    expect(nativeGetOpts().requestId).toEqual(expect.any(Number));
  });

  it("gives two handles for the same url different identities", async () => {
    await Promise.all([
      cache.get("https://cdn.test/hero.jpg"),
      cache.get("https://cdn.test/hero.jpg"),
    ]);
    expect(nativeGetOpts(0).requestId).not.toBe(nativeGetOpts(1).requestId);
  });

  it("cancels by identity, so the shared download survives while others wait", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    const sentId = nativeGetOpts().requestId;

    handle.cancel();

    expect(__mockNm.cancelDownloadRequest).toHaveBeenCalledWith(
      expect.any(Number),
      "https://cdn.test/hero.jpg",
      sentId,
    );
    // The unconditional form is `cache.cancelDownload(cacheKey)`, and a handle must
    // not reach for it - that would stop the download for everyone.
    expect(__mockNm.cancelDownload).not.toHaveBeenCalled();
    expect(handle.state.status).toBe("cancelled");
    // Rejects rather than resolving `null`, under the JS core's error name.
    await expect(handle).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops the whole download when the caller asks the cache directly", async () => {
    await cache.cancelDownload("https://cdn.test/hero.jpg");
    expect(__mockNm.cancelDownload).toHaveBeenCalledWith(
      expect.any(Number),
      "https://cdn.test/hero.jpg",
    );
    expect(__mockNm.cancelDownloadRequest).not.toHaveBeenCalled();
  });

  // The engine reports its own abort as a failed get; the handles the cache
  // just cancelled must read as cancelled, as the JS engine's do.
  it("cancelDownload settles every loading handle for the key as cancelled", async () => {
    const getMock = __mockNm.get as ReturnType<typeof vi.fn>;
    const hang = () => new Promise<never>(() => {});
    getMock.mockImplementationOnce(hang).mockImplementationOnce(hang).mockImplementationOnce(hang);
    const shared = [cache.get("https://cdn.test/hero.jpg"), cache.get("https://cdn.test/hero.jpg")];
    const other = cache.get("https://cdn.test/other.jpg");

    await cache.cancelDownload("https://cdn.test/hero.jpg");

    for (const h of shared) {
      expect(h.status).toBe("cancelled");
      await expect(h).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(other.status).toBe("loading");
    expect(__mockNm.cancelDownloadRequest).not.toHaveBeenCalled();
  });

  it("cancelAllDownloads settles every loading handle, and leaves settled ones alone", async () => {
    const done = cache.get("https://cdn.test/done.jpg");
    await done;
    const getMock = __mockNm.get as ReturnType<typeof vi.fn>;
    const hang = () => new Promise<never>(() => {});
    getMock.mockImplementationOnce(hang).mockImplementationOnce(hang);
    const loading = [cache.get("https://cdn.test/a.jpg"), cache.get("https://cdn.test/b.jpg")];

    await cache.cancelAllDownloads();

    expect(__mockNm.cancelAllDownloads).toHaveBeenCalledTimes(1);
    for (const h of loading) await expect(h).rejects.toMatchObject({ name: "AbortError" });
    expect(loading.map((h) => h.status)).toEqual(["cancelled", "cancelled"]);
    expect(done.status).toBe("cached");
  });

  it("falls back to the key-wide cancel against a native module that predates ids", async () => {
    const withdraw = __mockNm.cancelDownloadRequest;
    // Simulate an older build: the symbol simply isn't there.
    delete (__mockNm as Record<string, unknown>).cancelDownloadRequest;
    try {
      const handle = cache.get("https://cdn.test/hero.jpg");
      handle.cancel();
      expect(__mockNm.cancelDownload).toHaveBeenCalledWith(
        expect.any(Number),
        "https://cdn.test/hero.jpg",
      );
      expect(handle.state.status).toBe("cancelled");
      await expect(handle).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      (__mockNm as Record<string, unknown>).cancelDownloadRequest = withdraw;
    }
  });

  it("is idempotent - a second cancel does not withdraw twice", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    handle.cancel();
    handle.cancel();
    expect(__mockNm.cancelDownloadRequest).toHaveBeenCalledTimes(1);
    await expect(handle).rejects.toMatchObject({ name: "AbortError" });
  });

  // A `useEffect` cleanup that stored `handle.cancel` threw "Cannot read
  // property 'nm' of undefined" on unmount (CachedVideo, under Detox).
  it("cancels when called detached from its handle, as a stored callback", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    const { cancel, onChange } = handle;
    const seen: string[] = [];
    onChange((s) => seen.push(s.status));

    expect(() => cancel()).not.toThrow();

    expect(__mockNm.cancelDownloadRequest).toHaveBeenCalledTimes(1);
    expect(handle.status).toBe("cancelled");
    expect(seen).toEqual(["loading", "cancelled"]);
    await expect(handle).rejects.toMatchObject({ name: "AbortError" });
  });
});
