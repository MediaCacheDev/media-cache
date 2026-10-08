/**
 * Handle-scoped subscriptions must register against the core's *per-key*
 * listener index, not the cache-wide one.
 *
 * The C++ core asks `hasListenersFor(type, cacheKey)` before it computes a
 * high-frequency event at all. A cache-wide registration answers that question
 * "yes" for every key, so a single `handle.on('downloadProgress', …)` used to
 * make every concurrent download produce and ship progress - all of it thrown
 * away by the key filter on this side. Swift and Kotlin have always used
 * `onForCacheKey`; this bridge had no keyed method until now.
 *
 * Payloads are still key-filtered in JS, because `MediaCacheEvent` is a single
 * shared emitter - a keyed registration does not get a private channel. These
 * tests pin both halves: where the *registration* goes, and that the delivered
 * events are still correctly narrowed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as {
  __mockNm: Record<string, ReturnType<typeof vi.fn>>;
}).__mockNm;
const __emitNativeEvent = (
  RN as unknown as { __emitNativeEvent: (name: string, payload: unknown) => void }
).__emitNativeEvent;
const __resetNativeEvents = (
  RN as unknown as { __resetNativeEvents: () => void }
).__resetNativeEvents;

import { NativeMediaCache } from "../native-media-cache";

/** `EVENT_TYPE_MAP.downloadProgress` in `native-media-cache.ts`. */
const DOWNLOAD_PROGRESS = 2;

describe("keyed native subscription", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    __resetNativeEvents();
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "keyed-subscription" });
  });

  it("registers a handle's listener against its own key", () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    handle.on("downloadProgress", () => {});

    expect(__mockNm.onForCacheKey).toHaveBeenCalledWith(
      expect.any(Number),
      DOWNLOAD_PROGRESS,
      handle.cacheKey,
    );
    // Not the cache-wide method - that is what opened the gate for every key.
    expect(__mockNm.on).not.toHaveBeenCalled();
  });

  it("keeps cache-level subscriptions cache-wide", () => {
    cache.on("downloadProgress", () => {});
    expect(__mockNm.on).toHaveBeenCalledWith(expect.any(Number), DOWNLOAD_PROGRESS);
    expect(__mockNm.onForCacheKey).not.toHaveBeenCalled();
  });

  it("falls back to the cache-wide method on a native build without onForKey", () => {
    const nm = __mockNm as unknown as { onForCacheKey?: unknown };
    const saved = nm.onForCacheKey;
    delete nm.onForCacheKey;
    try {
      const handle = cache.get("https://cdn.test/hero.jpg");
      handle.on("downloadProgress", () => {});
      expect(__mockNm.on).toHaveBeenCalledWith(expect.any(Number), DOWNLOAD_PROGRESS);
    } finally {
      nm.onForCacheKey = saved;
    }
  });

  it("delivers only this key's events, keyed registration notwithstanding", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    const seen: string[] = [];
    handle.on("downloadProgress", (e) => seen.push(e.cacheKey));

    // One shared emitter: push this handle's key and a stranger's down it.
    // `NativeMediaCache.create` resolves instance id 42 in the mock.
    __emitNativeEvent("MediaCacheEvent", {
      instanceId: 42, type: DOWNLOAD_PROGRESS, cacheKey: handle.cacheKey, bytesReceived: 1,
    });
    __emitNativeEvent("MediaCacheEvent", {
      instanceId: 42, type: DOWNLOAD_PROGRESS, cacheKey: "someone/else", bytesReceived: 2,
    });

    expect(seen).toEqual([handle.cacheKey]);
  });

  it("removes the keyed listener on unsubscribe", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    handle.on("downloadProgress", () => {})();
    await vi.waitFor(() => expect(__mockNm.removeListener).toHaveBeenCalled());
  });
});
