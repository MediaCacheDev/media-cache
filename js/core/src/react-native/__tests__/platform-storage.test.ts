/**
 * Platform storage resolver tests.
 *
 * `detectPlatform` answers from the global tag and the window/document
 * heuristic only - it never asks `react-native`, which would be fatal in a
 * release bundle (see `../../platform-tag.ts`). Only `detectPlatformAsync`
 * consults React Native, through a dynamic import.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { StorageAdapter } from "../../types.js";

// `detectPlatformAsync` imports this dynamically. Mocked so the branch that
// asks React Native for its platform reports something the real hoisted copy
// would not - Node resolves that to "ios" - and the tests below therefore
// prove the import happened rather than agreeing with Node by accident.
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

import {
  detectPlatform,
  detectPlatformAsync,
  resolvePlatformStorage,
} from "../platform-storage.js";

function createMockAdapter(tag?: string): StorageAdapter {
  return {
    read: vi.fn().mockResolvedValue(null),
    write: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(false),
    getSize: vi.fn().mockResolvedValue(null),
    listCacheKeys: vi.fn().mockResolvedValue([]),
    getTotalSize: vi.fn().mockResolvedValue(0),
    _tag: tag,
  } as unknown as StorageAdapter;
}

function withGlobals(
  overrides: { window?: unknown; document?: unknown; mcPlatform?: unknown },
  fn: () => void,
): void {
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origMc = (globalThis as any).__MEDIA_CACHE_PLATFORM__;
  const hadWindow = "window" in globalThis;
  const hadDocument = "document" in globalThis;
  const hadMc = "__MEDIA_CACHE_PLATFORM__" in globalThis;

  if ("window" in overrides) (globalThis as any).window = overrides.window;
  else delete (globalThis as any).window;
  if ("document" in overrides) (globalThis as any).document = overrides.document;
  else delete (globalThis as any).document;
  if ("mcPlatform" in overrides)
    (globalThis as any).__MEDIA_CACHE_PLATFORM__ = overrides.mcPlatform;
  else delete (globalThis as any).__MEDIA_CACHE_PLATFORM__;

  try {
    fn();
  } finally {
    if (hadWindow) (globalThis as any).window = origWindow;
    else delete (globalThis as any).window;
    if (hadDocument) (globalThis as any).document = origDocument;
    else delete (globalThis as any).document;
    if (hadMc) (globalThis as any).__MEDIA_CACHE_PLATFORM__ = origMc;
    else delete (globalThis as any).__MEDIA_CACHE_PLATFORM__;
  }
}

/** {@link withGlobals} for async bodies, with the React Native markers too. */
async function withGlobalsAsync(
  overrides: {
    window?: unknown;
    document?: unknown;
    mcPlatform?: unknown;
    navigator?: unknown;
    hermes?: unknown;
    bridgeConfig?: unknown;
  },
  fn: () => Promise<void>,
): Promise<void> {
  const cacheKeys = [
    ["window", "window"],
    ["document", "document"],
    ["mcPlatform", "__MEDIA_CACHE_PLATFORM__"],
    ["navigator", "navigator"],
    ["hermes", "HermesInternal"],
    ["bridgeConfig", "__fbBatchedBridgeConfig"],
  ] as const;

  const saved = cacheKeys.map(([, global]) => ({
    global,
    had: global in globalThis,
    value: (globalThis as any)[global],
  }));

  for (const [cacheKey, global] of cacheKeys) {
    if (cacheKey in overrides) (globalThis as any)[global] = (overrides as any)[cacheKey];
    else delete (globalThis as any)[global];
  }

  try {
    await fn();
  } finally {
    for (const { global, had, value } of saved) {
      if (had) (globalThis as any)[global] = value;
      else delete (globalThis as any)[global];
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// detectPlatform
// ═══════════════════════════════════════════════════════════════

describe("detectPlatform", () => {
  it('returns "web" when window and document globals exist', () => {
    withGlobals({ window: {}, document: {} }, () => {
      expect(detectPlatform()).toBe("web");
    });
  });

  // `react-native` is installed here and importable, so "unknown" is also the
  // assertion that this never reaches for it - a `require` of it by name takes
  // a release app down rather than throwing (see ../../platform-tag.ts).
  it('returns "unknown" without asking React Native', () => {
    withGlobals({}, () => {
      expect(detectPlatform()).toBe("unknown");
    });
  });

  it('returns "web" even if only partial globals exist alongside document', () => {
    withGlobals({ window: {}, document: {} }, () => {
      expect(detectPlatform()).toBe("web");
    });
  });

  // ── globalThis.__MEDIA_CACHE_PLATFORM__ override path ─────────────
  // This is the primary detection path for RN consumers under Metro
  // (set by `media-cache-react-native` at module init). Verify it
  // wins over the DOM heuristic.
  it("prefers __MEDIA_CACHE_PLATFORM__ over DOM heuristic", () => {
    withGlobals({ window: {}, document: {}, mcPlatform: "ios" }, () => {
      expect(detectPlatform()).toBe("ios");
    });
  });

  it("returns android when __MEDIA_CACHE_PLATFORM__ is android", () => {
    withGlobals({ mcPlatform: "android" }, () => {
      expect(detectPlatform()).toBe("android");
    });
  });

  it('returns "web" when __MEDIA_CACHE_PLATFORM__ is "web" (matches index.web.ts)', () => {
    withGlobals({ mcPlatform: "web" }, () => {
      expect(detectPlatform()).toBe("web");
    });
  });

  it("ignores non-string values in __MEDIA_CACHE_PLATFORM__", () => {
    withGlobals({ mcPlatform: 42 }, () => {
      // 42 is not a string, so we fall through. No window/document
      // either, so we end up at "unknown".
      expect(detectPlatform()).toBe("unknown");
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// detectPlatformAsync
// ═══════════════════════════════════════════════════════════════

describe("detectPlatformAsync", () => {
  it("takes the tagged global without asking React Native", async () => {
    await withGlobalsAsync({ mcPlatform: "android" }, async () => {
      expect(await detectPlatformAsync()).toBe("android");
    });
  });

  it("takes the DOM heuristic when there is one", async () => {
    await withGlobalsAsync({ window: {}, document: {} }, async () => {
      expect(await detectPlatformAsync()).toBe("web");
    });
  });

  // The case that sends the whole thing wrong if the import is unguarded:
  // `react-native` is installed here (hoisted by the workspace) and importing
  // it in Node resolves Platform.ios.js, so an unguarded import reports "ios"
  // and a server-rendered app would build an iOS backend.
  it('stays "unknown" in Node even with react-native installed', async () => {
    await withGlobalsAsync({}, async () => {
      expect(await detectPlatformAsync()).toBe("unknown");
    });
  });

  // The case this exists for: nothing has tagged the global, because the app
  // defers `require("media-cache-react-native")` into a backend factory, and
  // there is no DOM. Asking React Native is the only way to know.
  it("asks React Native when navigator says that is where we are", async () => {
    await withGlobalsAsync(
      { navigator: { product: "ReactNative" } },
      async () => {
        expect(await detectPlatformAsync()).toBe("android");
      },
    );
  });

  it("recognises a Hermes runtime whose navigator is not set up", async () => {
    await withGlobalsAsync({ hermes: {} }, async () => {
      expect(await detectPlatformAsync()).toBe("android");
    });
  });

  it("recognises the old architecture's bridge global", async () => {
    await withGlobalsAsync({ bridgeConfig: {} }, async () => {
      expect(await detectPlatformAsync()).toBe("android");
    });
  });

  // Otherwise the synchronous detector would keep saying "unknown" for the rest
  // of the app's life, and `resolvePlatformStorage` - which has no async form -
  // would contradict the backend that was just built on the async answer.
  it("tags the global so the synchronous detector agrees from then on", async () => {
    await withGlobalsAsync({ navigator: { product: "ReactNative" } }, async () => {
      const native = createMockAdapter("native");
      expect(detectPlatform()).toBe("unknown");
      await detectPlatformAsync();
      expect(detectPlatform()).toBe("android");
      expect(resolvePlatformStorage({ native })).toBe(native);
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// resolvePlatformStorage - "web" platform
// ═══════════════════════════════════════════════════════════════

describe("resolvePlatformStorage (web platform)", () => {
  it("returns web adapter when platform is web", () => {
    withGlobals({ window: {}, document: {} }, () => {
      const web = createMockAdapter("web");
      expect(resolvePlatformStorage({ web })).toBe(web);
    });
  });

  it("prefers web over default when platform is web", () => {
    withGlobals({ window: {}, document: {} }, () => {
      const web = createMockAdapter("web");
      const fallback = createMockAdapter("default");
      expect(resolvePlatformStorage({ web, default: fallback })).toBe(web);
    });
  });

  it("falls back to default when web adapter not provided", () => {
    withGlobals({ window: {}, document: {} }, () => {
      const fallback = createMockAdapter("default");
      expect(resolvePlatformStorage({ default: fallback })).toBe(fallback);
    });
  });

  it("throws PlatformError when no web or default adapter", () => {
    withGlobals({ window: {}, document: {} }, () => {
      expect(() => resolvePlatformStorage({})).toThrow("No storage adapter configured");
    });
  });

  it("does not use native adapter when platform is web", () => {
    withGlobals({ window: {}, document: {} }, () => {
      const native = createMockAdapter("native");
      expect(() => resolvePlatformStorage({ native })).toThrow("No storage adapter configured");
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// resolvePlatformStorage - "unknown" platform
// ═══════════════════════════════════════════════════════════════

describe("resolvePlatformStorage (unknown platform)", () => {
  it("returns default adapter when platform is unknown", () => {
    withGlobals({}, () => {
      const fallback = createMockAdapter("default");
      expect(resolvePlatformStorage({ default: fallback })).toBe(fallback);
    });
  });

  it("throws PlatformError with platform info when no adapter", () => {
    withGlobals({}, () => {
      try {
        resolvePlatformStorage({});
        expect.unreachable("should have thrown");
      } catch (e: any) {
        expect(e.name).toBe("PlatformError");
        expect(e.message).toContain("unknown");
      }
    });
  });

  it("does not use native adapter when platform is unknown", () => {
    withGlobals({}, () => {
      const native = createMockAdapter("native");
      expect(() => resolvePlatformStorage({ native })).toThrow();
    });
  });

  it("does not use web adapter when platform is unknown", () => {
    withGlobals({}, () => {
      const web = createMockAdapter("web");
      expect(() => resolvePlatformStorage({ web })).toThrow();
    });
  });
});
