import { describe, it, expect, vi, beforeEach } from "vitest";
import type { MediaCacheBackend, BackendCacheEvent, BackendEventType } from "../backend.js";

// Platform detection imports this dynamically when the runtime looks like React
// Native. "android" rather than the "ios" the real hoisted copy reports in Node,
// so the detection tests below cannot pass by coincidence.
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

vi.mock("../backend-store.js", () => ({
  createBackendCacheStore: vi.fn(() => ({
    subscribe: vi.fn(),
    getSnapshot: vi.fn(),
    destroy: vi.fn(),
  })),
}));

import { createReactNativeCache } from "../factory.js";
import { createBackendCacheStore } from "../backend-store.js";

function createMockBackend(tag?: string): MediaCacheBackend {
  return {
    get: vi.fn() as any,
    has: vi.fn().mockResolvedValue(false),
    invalidate: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn().mockResolvedValue({ totalSizeBytes: 0, maxSizeBytes: 0, entryCount: 0, activeDownloads: 0, queuedDownloads: 0 }),
    metrics: vi.fn().mockResolvedValue({} as any),
    list: vi.fn().mockResolvedValue([]),
    getEntry: vi.fn().mockResolvedValue(null),
    getFailure: vi.fn(async () => null),
    clearFailure: vi.fn(async () => false),
    clearFailures: vi.fn(async () => 0),
    on: vi.fn().mockReturnValue(() => {}),
    destroy: vi.fn(),
    _tag: tag,
  } as unknown as MediaCacheBackend;
}

async function withGlobals(
  overrides: { window?: unknown; document?: unknown; navigator?: unknown },
  fn: () => unknown | Promise<unknown>,
): Promise<void> {
  // `__MEDIA_CACHE_PLATFORM__` is in here because detection *writes* it once it
  // has asked React Native, and a tag left behind would decide the platform for
  // every test after it.
  const names = ["window", "document", "navigator", "__MEDIA_CACHE_PLATFORM__"] as const;
  const saved = names.map((name) => ({
    name,
    had: name in globalThis,
    value: (globalThis as any)[name],
  }));

  for (const name of names) {
    if (name in overrides) (globalThis as any)[name] = (overrides as any)[name];
    else delete (globalThis as any)[name];
  }

  try {
    await fn();
  } finally {
    for (const { name, had, value } of saved) {
      if (had) (globalThis as any)[name] = value;
      else delete (globalThis as any)[name];
    }
  }
}

describe("createReactNativeCache", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("backend resolution (resolved instances)", () => {
    it("returns web backend when platform is web", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const result = await createReactNativeCache({ backends: { web } });
        expect(result).toBe(web);
      });
    });

    it("prefers web over default when platform is web", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const fallback = createMockBackend("default");
        const result = await createReactNativeCache({
          backends: { web, default: fallback },
        });
        expect(result).toBe(web);
      });
    });

    it("falls back to default when web backend not provided on web platform", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const fallback = createMockBackend("default");
        const result = await createReactNativeCache({
          backends: { default: fallback },
        });
        expect(result).toBe(fallback);
      });
    });

    it("returns default backend when platform is unknown", async () => {
      await withGlobals({}, async () => {
        const fallback = createMockBackend("default");
        const result = await createReactNativeCache({
          backends: { default: fallback },
        });
        expect(result).toBe(fallback);
      });
    });

    // Nothing to go on here - no DOM, no tagged global, and Node is not a
    // React Native runtime - so the error names that rather than an unhelpful
    // platform called "unknown", and says how to settle it.
    it("throws when no backend matches the platform", async () => {
      await withGlobals({}, async () => {
        await expect(createReactNativeCache({ backends: {} })).rejects.toThrow(
          /Could not detect the platform/,
        );
      });
    });

    it("throws when no backends provided at all", async () => {
      await withGlobals({}, async () => {
        await expect(createReactNativeCache({})).rejects.toThrow(
          /Could not detect the platform/,
        );
      });
    });

    it("lists what was configured when the platform is known", async () => {
      const ios = createMockBackend("ios");
      await expect(
        createReactNativeCache({ platform: "android", backends: { ios } }),
      ).rejects.toThrow(/No backend configured for platform "android".*ios/s);
    });

    it("does not use native backends when platform is web", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const ios = createMockBackend("ios");
        const android = createMockBackend("android");
        await expect(
          createReactNativeCache({ backends: { ios, android } }),
        ).rejects.toThrow(/No backend configured/);
      });
    });

    // The arrangement this package recommends: `media-cache-react-native` is
    // required inside the platform factory, not at module scope, so the engine
    // stays out of a bundle that will not run it. Nothing has tagged
    // `__MEDIA_CACHE_PLATFORM__` by the time detection runs, and Metro cannot
    // see through the synchronous `require("react-native")` either, so this used
    // to be the whole reason a device build reported platform "unknown".
    it("resolves a device platform with the binding imported lazily", async () => {
      await withGlobals(
        { navigator: { product: "ReactNative" } },
        async () => {
          const android = createMockBackend("android");
          const androidFactory = vi.fn(() => android);
          const web = createMockBackend("web");

          const result = await createReactNativeCache({
            backends: { android: androidFactory, web },
          });

          expect(result).toBe(android);
          expect(androidFactory).toHaveBeenCalledOnce();
        },
      );
    });
  });

  describe("explicit platform", () => {
    it("uses the given platform instead of detecting one", async () => {
      // A DOM says "web"; the caller says otherwise and wins.
      await withGlobals({ window: {}, document: {} }, async () => {
        const ios = createMockBackend("ios");
        const web = createMockBackend("web");
        const result = await createReactNativeCache({
          platform: "ios",
          backends: { ios, web },
        });
        expect(result).toBe(ios);
      });
    });

    it("skips detection entirely, so an undetectable runtime still resolves", async () => {
      await withGlobals({}, async () => {
        const ios = createMockBackend("ios");
        const result = await createReactNativeCache({
          platform: "ios",
          backends: { ios },
        });
        expect(result).toBe(ios);
      });
    });
  });

  describe("backend resolution (factory functions)", () => {
    it("invokes only the matching platform's factory", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const ios = createMockBackend("ios");
        const android = createMockBackend("android");
        const webFactory = vi.fn(() => web);
        const iosFactory = vi.fn(() => ios);
        const androidFactory = vi.fn(() => android);

        const result = await createReactNativeCache({
          backends: {
            ios: iosFactory,
            android: androidFactory,
            web: webFactory,
          },
        });

        expect(result).toBe(web);
        expect(webFactory).toHaveBeenCalledTimes(1);
        expect(iosFactory).not.toHaveBeenCalled();
        expect(androidFactory).not.toHaveBeenCalled();
      });
    });

    it("supports async factories", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const factory = vi.fn(async () => {
          await new Promise((r) => setTimeout(r, 10));
          return web;
        });

        const result = await createReactNativeCache({
          backends: { web: factory },
        });

        expect(result).toBe(web);
        expect(factory).toHaveBeenCalledTimes(1);
      });
    });

    it("does not call non-matching factories even if they would throw", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const native = vi.fn(() => {
          throw new Error("native code path was reached on web!");
        });

        const result = await createReactNativeCache({
          backends: {
            ios: native,
            android: native,
            web: () => web,
          },
        });

        expect(result).toBe(web);
        expect(native).not.toHaveBeenCalled();
      });
    });

    it("falls back to default factory when platform key is missing", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const fallback = createMockBackend("default");
        const result = await createReactNativeCache({
          backends: { default: () => fallback },
        });
        expect(result).toBe(fallback);
      });
    });

    it("mixes resolved instances and factories", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const fallback = createMockBackend("default");
        const result = await createReactNativeCache({
          backends: { web, default: () => fallback },
        });
        expect(result).toBe(web);
      });
    });

    it("throws if a factory returns falsy", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        await expect(
          createReactNativeCache({
            backends: { web: () => null as any },
          }),
        ).rejects.toThrow(/returned a falsy value/);
      });
    });

    it("propagates errors from the factory", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        await expect(
          createReactNativeCache({
            backends: {
              web: () => {
                throw new Error("backend init failed");
              },
            },
          }),
        ).rejects.toThrow(/backend init failed/);
      });
    });
  });

  describe("createStore option", () => {
    it("returns { backend, store } when createStore is true", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const result = await createReactNativeCache({
          backends: { web },
          createStore: true,
        });
        expect(result).toHaveProperty("backend");
        expect(result).toHaveProperty("store");
        expect((result as any).backend).toBe(web);
        expect(createBackendCacheStore).toHaveBeenCalledWith(web, undefined);
      });
    });

    it("returns backend directly when createStore is false/undefined", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const result = await createReactNativeCache({ backends: { web } });
        expect(result).toBe(web);
        expect(createBackendCacheStore).not.toHaveBeenCalled();
      });
    });

    it("works with factory + createStore", async () => {
      await withGlobals({ window: {}, document: {} }, async () => {
        const web = createMockBackend("web");
        const result = await createReactNativeCache({
          createStore: true,
          backends: { web: () => web },
        });
        expect((result as any).backend).toBe(web);
        expect(createBackendCacheStore).toHaveBeenCalledWith(web, undefined);
      });
    });
  });
});
