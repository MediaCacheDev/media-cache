/**
 * `backend.get()` must hand back the same handle on both cores.
 *
 * The React Native promise is that you write the call once and it routes to
 * the C++ core on device and to the JS core on web. That only holds if both
 * seams return the same thing - and for a while neither did: the contract said
 * `Promise & { cancel? }`, the JS seam returned a bare promise, and the native
 * seam declared `cancel` without ever assigning it, so `handle.cancel()` was
 * `undefined` on every platform while typechecking clean.
 *
 * These tests exercise the native seam. The JS seam is covered by the matching
 * suite in `js/core`; the two assert the same surface deliberately.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";
import type { MediaCache } from "../backend-contract";

describe("the native backend returns a real handle", () => {
  let backend: MediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    backend = await NativeMediaCache.create({ name: "handle-surface" });
  });

  it("carries the full set of controls", () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    expect(typeof handle.on).toBe("function");
    expect(typeof handle.once).toBe("function");
    expect(typeof handle.onChange).toBe("function");
    expect(typeof handle.cancel).toBe("function");
    expect(typeof handle.setPriority).toBe("function");
    expect(handle.url).toBe("https://cdn.test/hero.jpg");
    expect(typeof handle.cacheKey).toBe("string");
    expect(handle.status).toBe("loading");
  });

  it("is still a real promise, not just awaitable", async () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    // `.catch` / `.finally` exist only on a real promise - the native handle
    // is `PromiseLike`, so the seam has to adopt it rather than forward it.
    expect(typeof handle.catch).toBe("function");
    expect(typeof handle.finally).toBe("function");
    await expect(handle).resolves.toMatchObject({ cacheKey: expect.any(String) });
  });

  it("cancels for real - the control used to be typed but never assigned", async () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    handle.cancel();
    expect(handle.status).toBe("cancelled");
    // The native handle resolves `null` when cancelled; the unified contract
    // is non-nullable, so the seam rejects rather than handing back a
    // half-built entry (it used to throw a bare TypeError off the mapper).
    await expect(handle).rejects.toThrow(/cancelled/);
  });

  it("reports its status through to the caller", async () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    await handle;
    expect(handle.status).toBe("cached");
  });

  it("honours onProgress, which the native seam used to drop on the floor", () => {
    const onProgress = vi.fn();
    backend.get("https://cdn.test/hero.jpg", { onProgress });
    // Subscribing is the observable part here: the native mock never emits, so
    // asserting the callback fired would only test the mock. What matters is
    // that the option reaches a subscription at all - it previously did not.
    // Handle-scoped listeners register against the core's per-key index, so
    // the keyed bridge method is the one that should have been called.
    expect(
      (__mockNm.onForCacheKey as ReturnType<typeof vi.fn>).mock.calls.filter(
        (c) => c[1] === 2,
      ),
    ).toHaveLength(1);
  });
});
