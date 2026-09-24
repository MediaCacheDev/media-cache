import { describe, it, expect, expectTypeOf, vi, afterEach } from "vitest";

import { MediaCache } from "../choose-media-cache.js";
import { JsMediaCache } from "../js-media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { unmockedMediaCache } from "./mock-media-cache.js";

const g = globalThis as { __MEDIA_CACHE_PLATFORM__?: string };

afterEach(() => {
  delete g.__MEDIA_CACHE_PLATFORM__;
});

/** A cache with a class of its own, standing in for `NativeMediaCache`. */
class OtherEngine {
  readonly nativeOnly = true;
}
function otherEngine(): MediaCache & OtherEngine {
  return Object.assign(new OtherEngine(), unmockedMediaCache());
}

describe("MediaCache.create", () => {
  it("builds only the entry for the stated platform", async () => {
    const ios = vi.fn(async () => otherEngine());
    const web = vi.fn(async () => otherEngine());
    const cache = await MediaCache.create({ ios, web, platform: "ios" });
    expect(ios).toHaveBeenCalledTimes(1);
    expect(web).not.toHaveBeenCalled();
    expect(cache).toBe(await ios.mock.results[0]!.value);
  });

  it("detects the platform from the tag the binding sets at load", async () => {
    g.__MEDIA_CACHE_PLATFORM__ = "android";
    const android = otherEngine();
    const ios = vi.fn(() => otherEngine());
    expect(await MediaCache.create({ ios, android })).toBe(android);
    expect(ios).not.toHaveBeenCalled();
  });

  it("falls back to default for a platform with no entry", async () => {
    const fallback = otherEngine();
    expect(await MediaCache.create({ ios: otherEngine, default: fallback, platform: "windows" })).toBe(
      fallback,
    );
  });

  it("accepts a sync factory and a prebuilt cache", async () => {
    const built = otherEngine();
    expect(await MediaCache.create({ web: () => built, platform: "web" })).toBe(built);
    expect(await MediaCache.create({ web: built, platform: "web" })).toBe(built);
  });

  it("names what was configured when nothing matches", async () => {
    await expect(MediaCache.create({ ios: otherEngine, platform: "android" })).rejects.toThrow(
      /No cache configured for platform "android".*configured: ios\)/s,
    );
  });

  it("says how to settle it when the platform cannot be detected", async () => {
    await expect(MediaCache.create({ ios: otherEngine })).rejects.toThrow(
      /Could not detect the platform.*Platform\.OS/s,
    );
  });

  it("rejects a factory that returns nothing", async () => {
    const empty = (() => undefined) as unknown as () => MediaCache;
    await expect(MediaCache.create({ web: empty, platform: "web" })).rejects.toThrow(
      /returned a falsy value/,
    );
  });

  it("builds a real JsMediaCache from its factory", async () => {
    const cache = await MediaCache.create({
      web: () => JsMediaCache.create({ name: "choose", storage: new MemoryStorageAdapter() }),
      platform: "web",
    });
    expect(cache).toBeInstanceOf(JsMediaCache);
    await cache.destroy();
  });

  describe("types", () => {
    it("resolves to the engine the factories build, so native-only members stay reachable", () => {
      const one = () =>
        MediaCache.create({ ios: async () => otherEngine(), android: async () => otherEngine() });
      expectTypeOf(one).returns.resolves.toEqualTypeOf<MediaCache & OtherEngine>();

      const mixed = () =>
        MediaCache.create({
          ios: async () => otherEngine(),
          web: () => JsMediaCache.create({ name: "m", storage: new MemoryStorageAdapter() }),
          platform: "web",
        });
      expectTypeOf(mixed).returns.resolves.toEqualTypeOf<(MediaCache & OtherEngine) | JsMediaCache>();
    });

    it("rejects a misspelt platform", () => {
      const typo = () =>
        // @ts-expect-error - `andriod` is not a platform.
        MediaCache.create({ ios: otherEngine, andriod: otherEngine });
      expect(typeof typo).toBe("function");
    });

    it("rejects a factory for something that is not a cache", () => {
      const wrong = () =>
        // @ts-expect-error - a config is not a cache or a factory for one.
        MediaCache.create({ ios: { name: "media" } });
      expect(typeof wrong).toBe("function");
    });
  });
});
