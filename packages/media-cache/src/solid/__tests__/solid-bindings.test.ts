import { describe, it, expect, beforeEach } from "vitest";
import { createRoot } from "solid-js";
import { createTestCache, createMockNetwork } from "../../testing.js";
import { createCacheStore } from "../../state-store.js";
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
        const store = createCacheStore(cache);
        const snapshot = createCacheState(store);

        expect(snapshot()).toBeDefined();
        expect(snapshot().metrics).toBeDefined();
        expect(snapshot().downloads).toBeDefined();
        expect(snapshot().entries).toBeDefined();

        store.destroy();
        dispose();
      });
    });

    it("snapshot contains metrics with expected shape", () => {
      createRoot((dispose) => {
        const store = createCacheStore(cache);
        const snapshot = createCacheState(store);
        const m = snapshot().metrics;

        expect(typeof m.cacheHits).toBe("number");
        expect(typeof m.cacheMisses).toBe("number");
        expect(typeof m.totalRequests).toBe("number");

        store.destroy();
        dispose();
      });
    });
  });

  describe("createCacheDownload", () => {
    it("returns null for unknown download key", () => {
      createRoot((dispose) => {
        const store = createCacheStore(cache);
        const dl = createCacheDownload(store, () => "nonexistent");

        expect(dl()).toBeNull();

        store.destroy();
        dispose();
      });
    });

    it("returns null for empty key", () => {
      createRoot((dispose) => {
        const store = createCacheStore(cache);
        const dl = createCacheDownload(store, () => "");

        expect(dl()).toBeNull();

        store.destroy();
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
