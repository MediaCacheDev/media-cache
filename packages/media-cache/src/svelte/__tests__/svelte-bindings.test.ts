import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestCache, createMockNetwork } from "../../testing.js";
import { createCacheStore } from "../../state-store.js";
import {
  createCachedMediaStore,
  createCacheStateStore,
} from "../index.js";

describe("Svelte bindings", () => {
  let cache: ReturnType<typeof createTestCache>;
  let network: ReturnType<typeof createMockNetwork>;

  beforeEach(() => {
    network = createMockNetwork();
    cache = createTestCache({ request: network.fetch });
    network.onGet("https://cdn.example.com/photo.jpg")
      .respond({ body: "photo-data", headers: { "Content-Type": "image/jpeg", "Content-Length": "10" } });
  });

  describe("createCachedMediaStore", () => {
    it("emits initial loading state then resolves", async () => {
      const store = createCachedMediaStore(cache, "https://cdn.example.com/photo.jpg");
      const states: Array<{ status: string }> = [];

      const unsub = store.subscribe((s) => states.push({ status: s.status }));

      await vi.waitFor(() => {
        expect(states.some((s) => s.status === "cached")).toBe(true);
      }, { timeout: 1000 });

      expect(states[0].status).toBe("downloading");
      unsub();
    });

    it("handles errors and emits error state", async () => {
      network.onGet("https://cdn.example.com/broken.jpg")
        .respond({ status: 500, body: "" });

      const store = createCachedMediaStore(cache, "https://cdn.example.com/broken.jpg");
      const states: Array<{ status: string; error: Error | null }> = [];

      const unsub = store.subscribe((s) => states.push({ status: s.status, error: s.error }));

      await vi.waitFor(() => {
        expect(states.some((s) => s.status === "error")).toBe(true);
      }, { timeout: 1000 });

      const errorState = states.find((s) => s.status === "error")!;
      expect(errorState.error).toBeInstanceOf(Error);
      unsub();
    });

    it("auto-cancels when last subscriber unsubscribes", () => {
      const store = createCachedMediaStore(cache, "https://cdn.example.com/photo.jpg");
      const unsub = store.subscribe(() => {});
      unsub();
    });

    it("exposes `version` once resolved", async () => {
      const store = createCachedMediaStore(cache, "https://cdn.example.com/photo.jpg");
      const states: Array<{ status: string; version: string | null }> = [];

      const unsub = store.subscribe((s) =>
        states.push({ status: s.status, version: s.version }),
      );

      await vi.waitFor(() => {
        expect(states.some((s) => s.status === "cached")).toBe(true);
      }, { timeout: 1000 });

      const cached = states.find((s) => s.status === "cached")!;
      expect(cached.version).toBeTruthy();
      unsub();
    });

    it("exposes `refresh()` and `cancel()` on the store", () => {
      const store = createCachedMediaStore(cache, "https://cdn.example.com/photo.jpg");
      expect(typeof store.refresh).toBe("function");
      expect(typeof store.cancel).toBe("function");
      expect(() => store.refresh()).not.toThrow();
      expect(() => store.cancel()).not.toThrow();
    });

    it("exposes a CachedMedia entry with body methods after resolution", async () => {
      const store = createCachedMediaStore(cache, "https://cdn.example.com/photo.jpg");
      const states: any[] = [];
      const unsub = store.subscribe((s) => states.push(s));

      // Initial sync emission must surface a null entry while loading.
      expect(states[0].entry).toBeNull();

      await vi.waitFor(() => {
        expect(states.some((s) => s.status === "cached")).toBe(true);
      }, { timeout: 1000 });

      const cached = states.find((s) => s.status === "cached")!;
      expect(cached.entry).not.toBeNull();
      expect(cached.entry.src).toBeTruthy();
      expect(typeof cached.entry.data).toBe("function");
      expect(typeof cached.entry.text).toBe("function");
      expect(typeof cached.entry.json).toBe("function");
      // Round-trip read of cached bytes via the body method.
      const text = await cached.entry.text();
      expect(text).toBe("photo-data");
      unsub();
    });
  });

  describe("createCacheStateStore", () => {
    it("wraps CacheStore as a Svelte-compatible readable", async () => {
      const cacheStore = createCacheStore(cache);
      const store = createCacheStateStore(cacheStore);
      const snapshots: any[] = [];

      const unsub = store.subscribe((s) => snapshots.push(s));
      expect(snapshots.length).toBeGreaterThan(0);
      expect(snapshots[0].metrics).toBeDefined();

      await cache.get("https://cdn.example.com/photo.jpg");

      await vi.waitFor(() => {
        expect(snapshots.length).toBeGreaterThan(1);
      }, { timeout: 1000 });

      unsub();
      cacheStore.destroy();
    });
  });
});
