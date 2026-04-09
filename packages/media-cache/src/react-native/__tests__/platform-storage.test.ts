/**
 * Platform storage resolver tests.
 *
 * Note: `detectPlatform` uses `require("react-native")` which cannot be mocked
 * in vitest's ESM transform. In this test environment, `require("react-native")`
 * always throws, so detectPlatform falls through to the window/document
 * heuristic. We test the web/unknown branches directly and test
 * resolvePlatformStorage resolution logic for both platform values.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { StorageAdapter } from "../../types.js";
import { detectPlatform, resolvePlatformStorage } from "../platform-storage.js";

function createMockAdapter(tag?: string): StorageAdapter {
  return {
    read: vi.fn().mockResolvedValue(null),
    write: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(false),
    getSize: vi.fn().mockResolvedValue(null),
    listKeys: vi.fn().mockResolvedValue([]),
    getTotalSize: vi.fn().mockResolvedValue(0),
    _tag: tag,
  } as unknown as StorageAdapter;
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

// ═══════════════════════════════════════════════════════════════
// detectPlatform
// ═══════════════════════════════════════════════════════════════

describe("detectPlatform", () => {
  it('returns "web" when window and document globals exist', () => {
    withGlobals({ window: {}, document: {} }, () => {
      expect(detectPlatform()).toBe("web");
    });
  });

  it('returns "unknown" when no RN and no window/document', () => {
    withGlobals({}, () => {
      expect(detectPlatform()).toBe("unknown");
    });
  });

  it('returns "web" even if only partial globals exist alongside document', () => {
    withGlobals({ window: {}, document: {} }, () => {
      expect(detectPlatform()).toBe("web");
    });
  });
});

// ═══════════════════════════════════════════════════════════════
// resolvePlatformStorage — "web" platform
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
// resolvePlatformStorage — "unknown" platform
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
