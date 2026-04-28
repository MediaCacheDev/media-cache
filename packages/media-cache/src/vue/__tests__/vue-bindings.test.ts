import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestCache, createMockNetwork } from "../../testing.js";
import { createCacheStore } from "../../state-store.js";
import {
  createCachePlugin,
  useCachedMedia,
  useCacheState,
} from "../index.js";

describe("Vue bindings", () => {
  let cache: ReturnType<typeof createTestCache>;
  let network: ReturnType<typeof createMockNetwork>;

  beforeEach(() => {
    network = createMockNetwork();
    cache = createTestCache({ request: network.fetch });
    network.onGet("https://cdn.example.com/photo.jpg")
      .respond({ body: "photo-data", headers: { "Content-Type": "image/jpeg", "Content-Length": "10" } });
  });

  describe("createCachePlugin", () => {
    it("creates a plugin that provides the cache instance", () => {
      const plugin = createCachePlugin(cache);
      const providedValues: Record<string | symbol, unknown> = {};
      const fakeApp = {
        provide: (key: string | symbol, value: unknown) => {
          providedValues[key] = value;
        },
      };

      plugin.install(fakeApp);

      const keys = Object.getOwnPropertySymbols(providedValues);
      expect(keys).toHaveLength(1);
      expect(providedValues[keys[0]]).toBe(cache);
    });
  });

  describe("useCachedMedia", () => {
    it("resolves a URL through the cache", async () => {
      const result = useCachedMedia(cache, "https://cdn.example.com/photo.jpg");
      expect(result.loading.value).toBe(true);
      expect(result.status.value).toBe("downloading");
      expect(result.version.value).toBeNull();

      await vi.waitFor(() => {
        expect(result.status.value).toBe("cached");
      }, { timeout: 1000 });

      expect(result.src.value).toBeTruthy();
      expect(result.error.value).toBeNull();
      expect(result.version.value).toBeTruthy();
    });

    it("exposes a CachedMedia entry with body methods after resolution", async () => {
      const result = useCachedMedia(cache, "https://cdn.example.com/photo.jpg");

      // Pre-resolution: entry is null and status is downloading.
      expect(result.entry.value).toBeNull();

      await vi.waitFor(() => {
        expect(result.status.value).toBe("cached");
      }, { timeout: 1000 });

      const entry = result.entry.value;
      expect(entry).not.toBeNull();
      expect(entry?.src).toBeTruthy();
      expect(typeof entry?.data).toBe("function");
      expect(typeof entry?.text).toBe("function");
      expect(typeof entry?.json).toBe("function");
      // Body method round-trip — confirms `entry.text()` reads the
      // actual cached bytes (not just a stub method placeholder).
      const text = await entry!.text();
      expect(text).toBe("photo-data");
    });

    it("exposes a refresh() function", () => {
      const result = useCachedMedia(cache, "https://cdn.example.com/photo.jpg");
      expect(typeof result.refresh).toBe("function");
      expect(() => result.refresh()).not.toThrow();
    });

    it("handles errors gracefully", async () => {
      network.onGet("https://cdn.example.com/missing.jpg")
        .respond({ status: 500, body: "" });

      const result = useCachedMedia(cache, "https://cdn.example.com/missing.jpg");

      await vi.waitFor(() => {
        expect(result.status.value).toBe("error");
      }, { timeout: 1000 });

      expect(result.error.value).toBeInstanceOf(Error);
    });

    it("accepts a Ref-like url", () => {
      const url = { value: "https://cdn.example.com/photo.jpg" };
      const result = useCachedMedia(cache, url);
      expect(result.status.value).toBe("downloading");
    });
  });

  describe("useCacheState", () => {
    it("returns a reactive ref of CacheSnapshot", async () => {
      const store = createCacheStore(cache);
      const state = useCacheState(store);

      expect(state.value).toBeDefined();
      expect(state.value.metrics).toBeDefined();
      expect(state.value.downloads).toBeDefined();

      await cache.get("https://cdn.example.com/photo.jpg");

      await vi.waitFor(() => {
        expect(state.value.metrics.totalRequests).toBeGreaterThan(0);
      }, { timeout: 1000 });

      store.destroy();
    });
  });
});
