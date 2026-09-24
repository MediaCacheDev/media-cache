/**
 * `MediaCache.create` from the native entry: the binding's generated copy of
 * the core's picker, reading the platform the entry tags at load.
 */
import { describe, it, expect, expectTypeOf, vi } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`, whose
// `Platform.OS` is "ios" - the entry publishes it as the tag on import.
import { MediaCache, NativeMediaCache } from "../index";

describe("MediaCache.create (native entry)", () => {
  it("builds the entry for the platform the entry tagged, and only that one", async () => {
    const web = vi.fn(async () => {
      throw new Error("the web factory must not run on a device");
    });
    const cache = await MediaCache.create({
      ios: () => NativeMediaCache.create({ name: "create-ios" }),
      android: () => NativeMediaCache.create({ name: "create-android" }),
      web,
    });
    expect(cache).toBeInstanceOf(NativeMediaCache);
    expect(web).not.toHaveBeenCalled();
    await cache.destroy();
  });

  it("types the result as the engine the factories build", () => {
    const create = () =>
      MediaCache.create({
        ios: () => NativeMediaCache.create({ name: "typed" }),
        android: () => NativeMediaCache.create({ name: "typed" }),
      });
    expectTypeOf(create).returns.resolves.toEqualTypeOf<NativeMediaCache>();
    // So a native-only app reaches the native-only members without a cast.
    expectTypeOf<NativeMediaCache["cancelAllDownloads"]>().toBeFunction();
  });

  it("still honours an explicit platform over the tag", async () => {
    const ios = vi.fn(() => NativeMediaCache.create({ name: "not-this-one" }));
    const android = await NativeMediaCache.create({ name: "create-forced" });
    expect(await MediaCache.create({ ios, android, platform: "android" })).toBe(android);
    expect(ios).not.toHaveBeenCalled();
    await android.destroy();
  });
});
