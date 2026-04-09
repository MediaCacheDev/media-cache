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
    stats: vi.fn().mockResolvedValue({ totalSize: 0, maxSize: 0, entryCount: 0, activeDownloads: 0, queuedDownloads: 0 }),
    metrics: vi.fn().mockResolvedValue({} as any),
    list: vi.fn().mockResolvedValue([]),
    getEntry: vi.fn().mockResolvedValue(null),
    on: vi.fn().mockReturnValue(() => {}),
    destroy: vi.fn(),
    _tag: tag,
  } as unknown as MediaCacheBackend;
}

function withGlobals(
  overrides: { window?: unknown; document?: unknown },
  fn: () => void,
): void {
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const hadWindow = "window" in globalThis;
  const hadDocument = "document" in globalThis;

  if ("window" in overrides) (globalThis as any).window = overrides.window;
  else delete (globalThis as any).window;
  if ("document" in overrides) (globalThis as any).document = overrides.document;
  else delete (globalThis as any).document;

  try {
    fn();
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

  describe("backend resolution", () => {
    it("returns web backend when platform is web", () => {
      withGlobals({ window: {}, document: {} }, () => {
        const web = createMockBackend("web");
        const result = createReactNativeCache({ backends: { web } });
        expect(result).toBe(web);
      });
    });

    it("prefers web over default when platform is web", () => {
      withGlobals({ window: {}, document: {} }, () => {
        const web = createMockBackend("web");
        const fallback = createMockBackend("default");
        const result = createReactNativeCache({ backends: { web, default: fallback } });
        expect(result).toBe(web);
      });
    });

    it("falls back to default when web backend not provided on web platform", () => {
      withGlobals({ window: {}, document: {} }, () => {
        const fallback = createMockBackend("default");
        const result = createReactNativeCache({ backends: { default: fallback } });
        expect(result).toBe(fallback);
      });
    });

    it("returns default backend when platform is unknown", () => {
      withGlobals({}, () => {
        const fallback = createMockBackend("default");
        const result = createReactNativeCache({ backends: { default: fallback } });
        expect(result).toBe(fallback);
      });
    });

    it("throws when no backend matches the platform", () => {
      withGlobals({}, () => {
        expect(() => createReactNativeCache({ backends: {} })).toThrow(
          /No backend configured/,
        );
      });
    });

    it("throws when no backends provided at all", () => {
      withGlobals({}, () => {
        expect(() => createReactNativeCache({})).toThrow(/No backend configured/);
      });
    });

    it("does not use native backends when platform is web", () => {
      withGlobals({ window: {}, document: {} }, () => {
        const ios = createMockBackend("ios");
        const android = createMockBackend("android");
        expect(() =>
          createReactNativeCache({ backends: { ios, android } }),
        ).toThrow(/No backend configured/);
      });
    });
  });

  describe("createStore option", () => {
    it("returns { backend, store } when createStore is true", () => {
      withGlobals({ window: {}, document: {} }, () => {
        const web = createMockBackend("web");
        const result = createReactNativeCache({
          backends: { web },
          createStore: true,
        });
        expect(result).toHaveProperty("backend");
        expect(result).toHaveProperty("store");
        expect((result as any).backend).toBe(web);
        expect(createBackendCacheStore).toHaveBeenCalledWith(web);
      });
    });

    it("returns backend directly when createStore is false/undefined", () => {
      withGlobals({ window: {}, document: {} }, () => {
        const web = createMockBackend("web");
        const result = createReactNativeCache({ backends: { web } });
        expect(result).toBe(web);
        expect(createBackendCacheStore).not.toHaveBeenCalled();
      });
    });
  });
});
