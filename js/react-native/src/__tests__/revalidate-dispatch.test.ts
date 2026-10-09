/**
 * Dispatch tests for `revalidate()` and soft invalidation.
 *
 * Native answers with a small status map and JS reads the entry back itself,
 * so what matters here is the arguments that cross the bridge and how the
 * answer becomes a `RevalidateResult`. What the engine does is covered by
 * test_revalidate.cpp in the native suite.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";

describe("revalidate() - dispatch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    cache = await NativeMediaCache.create({ name: "revalidate-dispatch" });
  });

  it("sends the key and force, then reads the entry back", async () => {
    __mockNm.revalidate.mockResolvedValueOnce({ status: "updated", cacheKey: "k1" });

    const result = await cache.revalidate("k1", { force: true });

    expect(__mockNm.revalidate).toHaveBeenCalledWith(expect.any(Number), "k1", true);
    expect(result.status).toBe("updated");
    if (result.status !== "updated") return;
    expect(result.entry?.cacheKey).toBe("k1");
    expect(__mockNm.getEntry).toHaveBeenCalledWith(expect.any(Number), "k1");
  });

  it("is conditional unless forced", async () => {
    await cache.revalidate("k1");
    expect(__mockNm.revalidate).toHaveBeenCalledWith(expect.any(Number), "k1", false);
  });

  it("carries a failure's message and code without reading the entry", async () => {
    __mockNm.revalidate.mockResolvedValueOnce({
      status: "failed",
      cacheKey: "gone",
      error: "no cached entry for this key",
      errorCode: "ENTRY_NOT_FOUND",
    });

    const result = await cache.revalidate("gone");

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error.message).toBe("no cached entry for this key");
    expect(result.errorCode).toBe("ENTRY_NOT_FOUND");
    expect(__mockNm.getEntry).not.toHaveBeenCalled();
  });

  it("carries an unsupported reason", async () => {
    __mockNm.revalidate.mockResolvedValueOnce({
      status: "unsupported",
      cacheKey: "clip",
      reason: "video",
    });

    expect(await cache.revalidate("clip")).toEqual({
      status: "unsupported",
      cacheKey: "clip",
      reason: "video",
    });
  });

  it("is reachable from a handle once its request settles", async () => {
    const handle = cache.get("https://cdn.test/1.mp4");
    await handle.catch(() => {});

    await handle.revalidate();

    expect(__mockNm.revalidate).toHaveBeenCalledWith(
      expect.any(Number),
      handle.cacheKey,
      false,
    );
  });
});

describe("invalidate() - soft mode", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    __mockNm.invalidate.mockClear();
    __mockNm.invalidateByTag.mockClear();
    cache = await NativeMediaCache.create({ name: "invalidate-soft-dispatch" });
  });

  it("is hard unless soft is asked for", async () => {
    await cache.invalidate("k1");
    await cache.invalidate("k1", { mode: "soft" });
    await cache.invalidateByTag("posters", { mode: "soft" });

    expect(__mockNm.invalidate).toHaveBeenNthCalledWith(1, expect.any(Number), "k1", false);
    expect(__mockNm.invalidate).toHaveBeenNthCalledWith(2, expect.any(Number), "k1", true);
    expect(__mockNm.invalidateByTag).toHaveBeenCalledWith(expect.any(Number), "posters", true);
  });
});
