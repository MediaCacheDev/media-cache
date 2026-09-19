import { describe, it, expect, beforeEach } from "vitest";
import { createRoot } from "solid-js";
import { createTestCache, createMockNetwork } from "../../testing.js";
import {
  MediaCacheContext,
  useMediaCacheContext,
  CacheProvider,
  createCachedMedia,
  createCachedSrc,
  createCachedVideo,
  createCacheState,
  createCacheDownload,
} from "../index.js";
import type { MediaCache } from "../../media-cache.js";

/**
 * Run `fn` inside a `MediaCacheContext` Provider so that
 * context-aware primitives resolve the cache. We invoke the
 * Provider as a plain component function - Solid's Provider is a
 * thin wrapper that pushes the value onto the owner's context map
 * before rendering children.
 */
function withCache<T>(cache: MediaCache, fn: () => T): T {
  let result!: T;
  // `Provider` is a Component<{ value, children }> in Solid; calling
  // it as a function inside the active owner pushes `cache` onto the
  // owner's context map for the duration of `children` rendering.
  CacheProvider({
    value: cache,
    children: (() => {
      result = fn();
      return null;
    }) as unknown as never,
  });
  return result;
}

describe("Solid bindings", () => {
  let cache: ReturnType<typeof createTestCache>;
  let network: ReturnType<typeof createMockNetwork>;

  beforeEach(() => {
    network = createMockNetwork();
    cache = createTestCache({ request: network.fetch });
    network
      .onGet("https://cdn.example.com/photo.jpg")
      .respond({ body: "photo-data", headers: { "Content-Type": "image/jpeg", "Content-Length": "10" } });
  });

  describe("context", () => {
    it("useMediaCacheContext throws without a provider", () => {
      expect(() => {
        createRoot(() => useMediaCacheContext());
      }).toThrow(/No CacheProvider found/);
    });

    it("exports CacheProvider as MediaCacheContext.Provider", () => {
      expect(CacheProvider).toBeDefined();
      expect(MediaCacheContext).toBeDefined();
    });
  });

  describe("createCachedMedia (requires context)", () => {
    it("throws without context", () => {
      expect(() => {
        createRoot(() => createCachedMedia(() => "https://cdn.example.com/photo.jpg"));
      }).toThrow(/No CacheProvider found/);
    });
  });

  describe("createCachedSrc (requires context)", () => {
    it("throws without context", () => {
      expect(() => {
        createRoot(() => createCachedSrc(() => "https://cdn.example.com/photo.jpg"));
      }).toThrow(/No CacheProvider found/);
    });
  });

  describe("createCachedVideo (requires context)", () => {
    it("throws without context", () => {
      expect(() => {
        createRoot(() => createCachedVideo(() => "https://cdn.example.com/photo.jpg"));
      }).toThrow(/No CacheProvider found/);
    });
  });

  describe("createCacheState", () => {
    it("subscribes to CacheStore and returns snapshot accessor", () => {
      createRoot((dispose) => {
        withCache(cache, () => {
          const snapshot = createCacheState();
          expect(snapshot()).toBeDefined();
          expect(snapshot().metrics).toBeDefined();
          expect(snapshot().downloads).toBeDefined();
          expect(snapshot().entries).toBeDefined();
        });
        dispose();
      });
    });

    it("snapshot contains metrics with expected shape", () => {
      createRoot((dispose) => {
        withCache(cache, () => {
          const snapshot = createCacheState();
          const m = snapshot().metrics;
          expect(typeof m.cacheHits).toBe("number");
          expect(typeof m.cacheMisses).toBe("number");
          expect(typeof m.totalRequests).toBe("number");
        });
        dispose();
      });
    });
  });

  describe("createCacheDownload", () => {
    it("returns null for unknown download key", () => {
      createRoot((dispose) => {
        withCache(cache, () => {
          const dl = createCacheDownload(() => "nonexistent");
          expect(dl()).toBeNull();
        });
        dispose();
      });
    });

    it("returns null for empty key", () => {
      createRoot((dispose) => {
        withCache(cache, () => {
          const dl = createCacheDownload(() => "");
          expect(dl()).toBeNull();
        });
        dispose();
      });
    });
  });

  describe("exports", () => {
    it("exports all expected public APIs", () => {
      expect(typeof createCachedMedia).toBe("function");
      expect(typeof createCachedSrc).toBe("function");
      expect(typeof createCachedVideo).toBe("function");
      expect(typeof createCacheState).toBe("function");
      expect(typeof createCacheDownload).toBe("function");
      expect(typeof useMediaCacheContext).toBe("function");
      expect(typeof CacheProvider).toBe("function");
    });

    it("re-exports type-compatible interfaces", async () => {
      const mod = await import("../index.js");
      const exportNames = Object.keys(mod);
      expect(exportNames).toContain("createCachedMedia");
      expect(exportNames).toContain("createCachedSrc");
      expect(exportNames).toContain("createCachedVideo");
      expect(exportNames).toContain("createVideoStream");
      expect(exportNames).toContain("CachedImage");
      expect(exportNames).toContain("CachedVideo");
      expect(exportNames).toContain("CacheBufferBar");
      expect(exportNames).toContain("createCacheState");
      expect(exportNames).toContain("createCacheDownload");
      expect(exportNames).toContain("CacheProvider");
      expect(exportNames).toContain("useMediaCacheContext");
      expect(exportNames).toContain("MediaCacheContext");
    });
  });
});
