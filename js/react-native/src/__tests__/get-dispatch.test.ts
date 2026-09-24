/**
 * Dispatch tests for the `version` re-render stamp on `NativeMediaCache.get()`.
 *
 * `version` is a per-request change-detection stamp that is valid on BOTH
 * `get()` and `put()` (full native parity). It is NOT a cache-key
 * discriminator and never deletes / re-downloads - the native core writes it
 * onto the entry and the read side derives a `#v=` fragment (ETag → version →
 * size) so the platform image loader re-decodes when the bytes change.
 *
 * These guard the JS → native bridge marshalling: a `version` supplied to
 * `cache.get(url, opts)` must reach `NativeBridge.get`'s serialised options
 * (arg index 2), and must be absent when the caller omits it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> })
  .__mockNm;

import { NativeMediaCache } from "../native-media-cache";

describe("NativeMediaCache.get - version re-render stamp dispatch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    // Force the bridge path (JSI host fns are never installed by the mock)
    // so the serialised opts object is observable on `nm.get`.
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "get-dispatch" });
  });

  function nativeGetOpts(): Record<string, unknown> {
    const getMock = __mockNm.get as ReturnType<typeof vi.fn>;
    expect(getMock).toHaveBeenCalledTimes(1);
    return getMock.mock.calls[0][2] as Record<string, unknown>;
  }

  it("forwards version through cache.get to the native bridge", async () => {
    await cache.get("https://cdn.test/hero.jpg", { version: "v3" });
    expect(nativeGetOpts().version).toBe("v3");
  });

  it("omits version from the wire when the caller does not supply one", async () => {
    await cache.get("https://cdn.test/hero.jpg");
    expect(nativeGetOpts()).not.toHaveProperty("version");
  });

  it("forwards version alongside cacheKey (version is not the key)", async () => {
    await cache.get("https://cdn.test/hero.jpg", { version: "v9", cacheKey: "hero" });
    const opts = nativeGetOpts();
    expect(opts.version).toBe("v9");
    expect(opts.cacheKey).toBe("hero");
  });
});
