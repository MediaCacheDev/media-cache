/**
 * `downloadProgress` must stay subscriber-gated on the native path.
 *
 * The C++ core only computes a progress event when `hasListenersFor` says
 * someone wants one (see the emit site in `download_manager.cpp`), and the
 * design rule is "no subscriber → no work, no allocation, no emit". A JS-side
 * subscription is what satisfies that gate, so anything the Handle subscribes
 * to on its own behalf is a cost every caller pays whether they asked or not.
 *
 * The Handle used to subscribe in its constructor so that `state.bytesReceived`
 * was always populated: every `await cache.get(url)` held the gate open for the
 * life of the download and paid a bridge crossing per cadence tick for numbers
 * nobody read. The byte counts are gone from `HandleState` - the JS core and
 * the Swift SDK never had them - so the Handle now has no reason to touch
 * progress at all, and progress is reached only through an explicit
 * `handle.on('downloadProgress', …)`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";

/** `EVENT_TYPE_MAP.downloadProgress` in `native-media-cache.ts`. */
const DOWNLOAD_PROGRESS = 2;

describe("downloadProgress stays gated behind an explicit subscription", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "progress-gating" });
  });

  /**
   * Native progress subscriptions registered so far, by either route. Handle
   * listeners go through the keyed method and cache-level ones through the
   * cache-wide method; what this asserts is whether *anything* asked the core
   * for progress, which is what opens the gate.
   */
  function progressSubscriptions(): unknown[][] {
    const wide = (__mockNm.on as ReturnType<typeof vi.fn>).mock.calls;
    const keyed = (__mockNm.onForCacheKey as ReturnType<typeof vi.fn>).mock.calls;
    return [...wide, ...keyed].filter((c) => c[1] === DOWNLOAD_PROGRESS);
  }

  it("does not subscribe for a handle that is merely awaited", async () => {
    await cache.get("https://cdn.test/hero.jpg");
    expect(progressSubscriptions()).toHaveLength(0);
  });

  it("does not subscribe for a handle nobody touches at all", () => {
    cache.get("https://cdn.test/hero.jpg");
    expect(progressSubscriptions()).toHaveLength(0);
  });

  it("does not subscribe for an observed handle either", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    handle.onChange(() => {});
    await handle;
    // `onChange` reports lifecycle only - status, src, entry, error - all of
    // which come off the settling promise. No event subscription is involved,
    // so watching a handle costs nothing on the wire.
    expect(progressSubscriptions()).toHaveLength(0);
  });

  it("reports lifecycle to observers without any subscription", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    const seen: string[] = [];
    handle.onChange((s) => seen.push(s.status));
    await handle;
    expect(seen).toContain("loading");
    expect(seen).toContain("cached");
    expect(__mockNm.on).not.toHaveBeenCalled();
    expect(__mockNm.onForCacheKey).not.toHaveBeenCalled();
  });

  it("subscribes only when progress is asked for explicitly", () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    handle.on("downloadProgress", () => {});
    expect(progressSubscriptions()).toHaveLength(1);
  });

  it("removes a native listener withdrawn before its id came back", async () => {
    const handle = cache.get("https://cdn.test/hero.jpg");
    // The native listener id arrives a tick after subscribing; the disposer
    // used to skip removal while it was still undefined, leaking the listener
    // - and for a gated event, leaking a listener means the producer keeps
    // emitting to nobody.
    handle.on("downloadProgress", () => {})();
    await vi.waitFor(() => expect(__mockNm.removeListener).toHaveBeenCalled());
  });
});
