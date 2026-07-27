import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCacheService, CacheObservable, provideMediaCache, MEDIA_CACHE_TOKEN } from "../index.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createMediaCache } from "../../media-cache.js";
import type { MediaCache } from "../../types.js";

function createTestCache(): MediaCache {
  return createMediaCache({
    storage: new MemoryStorageAdapter(),
  });
}

describe("Angular binding", () => {
  let cache: MediaCache;
  let service: MediaCacheService;

  beforeEach(() => {
    cache = createTestCache();
    service = new MediaCacheService(cache);
  });

  describe("MediaCacheService", () => {
    it("exposes get() that returns a CacheObservable", () => {
      const obs = service.get("https://cdn.example.com/test.jpg");
      expect(obs).toBeInstanceOf(CacheObservable);
    });

    it("get() resolves with CachedMedia on subscribe", async () => {
      const storage = new MemoryStorageAdapter();
      const c = createMediaCache({
        storage,
        request: async () => new Response(new ArrayBuffer(100), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      });
      const svc = new MediaCacheService(c);

      const result = await new Promise((resolve, reject) => {
        svc.get("https://cdn.example.com/test.jpg").subscribe({
          next: resolve,
          error: reject,
        });
      });

      expect(result).toHaveProperty("src");
      expect(result).toHaveProperty("status");
      expect(result).toHaveProperty("fromCache");
      svc.destroy();
    });

    it("get() errors with CacheOnlyMissError on cache-only miss", async () => {
      const err = await new Promise<unknown>((resolve) => {
        service.get("nonexistent", { strategy: "cache-only" }).subscribe({
          error: resolve,
        });
      });

      expect(err).toMatchObject({ code: "CACHE_ONLY_MISS" });
    });

    it("has() returns boolean observable", async () => {
      const exists = await new Promise<boolean>((resolve, reject) => {
        service.has("nonexistent").subscribe({
          next: resolve,
          error: reject,
        });
      });

      expect(exists).toBe(false);
    });

    it("stats() returns cache stats", async () => {
      const stats = await new Promise((resolve, reject) => {
        service.stats().subscribe({
          next: resolve,
          error: reject,
        });
      });

      expect(stats).toHaveProperty("totalFiles");
      expect(stats).toHaveProperty("totalSizeBytes");
    });

    it("state() emits snapshots", async () => {
      const snapshots: any[] = [];
      const sub = service.state().subscribe({
        next: (snap) => snapshots.push(snap),
      });

      expect(snapshots.length).toBe(1);
      expect(snapshots[0]).toHaveProperty("metrics");
      expect(snapshots[0]).toHaveProperty("downloads");

      sub.unsubscribe();
    });

    it("on() subscribes to cache events", () => {
      const events: any[] = [];
      const sub = service.on("downloadStarted").subscribe({
        next: (e) => events.push(e),
      });

      expect(sub).toHaveProperty("unsubscribe");
      sub.unsubscribe();
    });

    it("getDownload() returns null for unknown keys", () => {
      expect(service.getDownload("unknown")).toBeNull();
    });

    describe("watchMedia()", () => {
      it("returns a CacheObservable", () => {
        const obs = service.watchMedia("https://cdn.example.com/test.jpg");
        expect(obs).toBeInstanceOf(CacheObservable);
      });

      it("emits an initial HandleState snapshot synchronously", () => {
        const states: any[] = [];
        const sub = service
          .watchMedia("https://cdn.example.com/test.jpg")
          .subscribe({ next: (s) => states.push(s) });

        expect(states.length).toBe(1);
        expect(states[0]).toHaveProperty("src");
        expect(states[0]).toHaveProperty("version");
        expect(states[0]).toHaveProperty("status");
        expect(states[0]).toHaveProperty("loading");
        expect(states[0]).toHaveProperty("error");
        expect(states[0]).toHaveProperty("entry");
        sub.unsubscribe();
      });

      it("does NOT complete after first non-loading emission (long-lived)", async () => {
        const c = createMediaCache({
          storage: new MemoryStorageAdapter(),
          request: async () =>
            new Response(new ArrayBuffer(50), {
              status: 200,
              headers: { "content-type": "image/jpeg" },
            }),
        });
        const svc = new MediaCacheService(c);

        let completed = false;
        const states: any[] = [];
        const sub = svc.watchMedia("https://cdn.example.com/test.jpg").subscribe({
          next: (s) => states.push(s),
          complete: () => {
            completed = true;
          },
        });

        // Wait long enough for the cache resolution to land + a few
        // microtasks. `getLive` would have completed by now; `watchMedia`
        // must stay open.
        await new Promise((r) => setTimeout(r, 50));

        expect(completed).toBe(false);
        expect(states.length).toBeGreaterThanOrEqual(1);
        sub.unsubscribe();
        svc.destroy();
      });

      it("unsubscribe stops emissions", async () => {
        const c = createMediaCache({
          storage: new MemoryStorageAdapter(),
          request: async () =>
            new Response(new ArrayBuffer(50), {
              status: 200,
              headers: { "content-type": "image/jpeg" },
            }),
        });
        const svc = new MediaCacheService(c);

        const beforeUnsub: any[] = [];
        const afterUnsub: any[] = [];
        const sub = svc
          .watchMedia("https://cdn.example.com/test.jpg")
          .subscribe({ next: (s) => beforeUnsub.push(s) });

        // Wait for the initial sync emission to land in beforeUnsub.
        expect(beforeUnsub.length).toBeGreaterThanOrEqual(1);

        sub.unsubscribe();

        // Re-subscribe with a fresh array to confirm the stream is dead
        // for the *previous* subscriber. Allow microtasks to flush.
        await new Promise((r) => setTimeout(r, 30));
        const beforeCount = beforeUnsub.length;

        // Explicit second subscribe just demonstrates the observable is
        // re-subscribable; we expect afterUnsub to receive at least the
        // initial snapshot, but beforeUnsub must NOT grow further.
        const sub2 = svc
          .watchMedia("https://cdn.example.com/test.jpg")
          .subscribe({ next: (s) => afterUnsub.push(s) });
        await new Promise((r) => setTimeout(r, 30));

        expect(beforeUnsub.length).toBe(beforeCount);
        expect(afterUnsub.length).toBeGreaterThanOrEqual(1);

        sub2.unsubscribe();
        svc.destroy();
      });
    });
  });

  describe("CacheObservable", () => {
    it("supports function-style subscribe", async () => {
      const obs = new CacheObservable<number>((observer) => {
        observer.next?.(42);
        observer.complete?.();
        return { unsubscribe: () => {} };
      });

      const values: number[] = [];
      obs.subscribe((v) => values.push(v));
      expect(values).toEqual([42]);
    });

    it("supports unsubscribe from function teardown", () => {
      const teardown = vi.fn();
      const obs = new CacheObservable<number>((observer) => {
        return teardown;
      });

      const sub = obs.subscribe(() => {});
      sub.unsubscribe();
      expect(teardown).toHaveBeenCalled();
    });
  });

  describe("provideMediaCache", () => {
    it("returns provider array with token and service", () => {
      const providers = provideMediaCache({
        storage: new MemoryStorageAdapter(),
      });

      expect(providers).toHaveLength(2);
      expect(providers[0].provide).toBe(MEDIA_CACHE_TOKEN);
      expect(providers[0].useValue).toBeTruthy();
      expect(providers[1].provide).toBe(MediaCacheService);
      expect(providers[1].useFactory).toBeInstanceOf(Function);
    });

    it("factory creates working service", () => {
      const providers = provideMediaCache({
        storage: new MemoryStorageAdapter(),
      });

      const factory = providers[1].useFactory!;
      const svc = factory();
      expect(svc).toBeInstanceOf(MediaCacheService);
      svc.destroy();
    });
  });
});
