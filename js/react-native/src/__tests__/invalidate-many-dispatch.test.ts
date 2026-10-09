/**
 * Dispatch tests for `invalidateMany()`.
 *
 * The point of the batch is that it crosses the bridge once, so what matters
 * here is the shape of that one call - and that an empty list does not make it
 * at all. What the engine then removes is covered by
 * test_media_cache.cpp in the native suite.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";

describe("invalidateMany() - batch invalidation dispatch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    cache = await NativeMediaCache.create({ name: "invalidate-many-dispatch" });
  });

  it("sends every key in a single call and resolves the native count", async () => {
    const removed = await cache.invalidateMany(["a.mp4", "b.mp4", "c.mp4"]);

    expect(removed).toBe(2);
    expect(__mockNm.invalidateMany).toHaveBeenCalledTimes(1);
    expect(__mockNm.invalidateMany).toHaveBeenCalledWith(
      expect.any(Number),
      ["a.mp4", "b.mp4", "c.mp4"],
      false,
    );
  });

  it("asks native for a soft invalidation when told to", async () => {
    await cache.invalidateMany(["a.mp4"], { mode: "soft" });
    expect(__mockNm.invalidateMany).toHaveBeenCalledWith(expect.any(Number), ["a.mp4"], true);
  });

  it("answers an empty list without touching the bridge", async () => {
    expect(await cache.invalidateMany([])).toBe(0);
    expect(__mockNm.invalidateMany).not.toHaveBeenCalled();
  });
});
