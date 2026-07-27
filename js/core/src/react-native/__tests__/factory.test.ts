import { describe, it, expect, vi, beforeEach } from "vitest";
import type { MediaCacheBackend, BackendCacheEvent, BackendEventType } from "../backend.js";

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
    on: vi.fn().mockReturnValue(() => {}),
    destroy: vi.fn(),
    _tag: tag,
  } as unknown as MediaCacheBackend;
}

async function withGlobals(
  overrides: { window?: unknown; document?: unknown },
  fn: () => unknown | Promise<unknown>,
): Promise<void> {
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const hadWindow = "window" in globalThis;
  const hadDocument = "document" in globalThis;

  if ("window" in overrides) (globalThis as any).window = overrides.window;
  else delete (globalThis as any).window;
  if ("document" in overrides) (globalThis as any).document = overrides.document;
  else delete (globalThis as any).document;

  try {
    await fn();
  } finally {
    if (hadWindow) (globalThis as any).window = origWindow;
    else delete (globalThis as any).window;
    if (hadDocument) (globalThis as any).document = origDocument;
    else delete (globalThis as any).document;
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

    it("throws when no backend matches the platform", async () => {
      await withGlobals({}, async () => {
        await expect(createReactNativeCache({ backends: {} })).rejects.toThrow(
          /No backend configured/,
        );
      });
    });

    it("throws when no backends provided at all", async () => {
      await withGlobals({}, async () => {
        await expect(createReactNativeCache({})).rejects.toThrow(
          /No backend configured/,
        );
      });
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
