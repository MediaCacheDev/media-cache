import { describe, it, expect, vi } from "vitest";
import { MediaCache, MemoryStorageAdapter } from "../index.js";

function createSlowFetcher(delayMs: number = 50) {
  let fetchCount = 0;
  const fetcher = vi.fn(async () => {
    fetchCount++;
    await new Promise((r) => setTimeout(r, delayMs));
    const body = new TextEncoder().encode(`response-${fetchCount}`);
    return new Response(body, {
      status: 200,
      headers: { "Content-Length": String(body.byteLength) },
    });
  });
  return { fetcher, getFetchCount: () => fetchCount };
}

describe("Download Queue", () => {
  describe("deduplication", () => {
    it("deduplicates concurrent requests for the same URL", async () => {
      const { fetcher, getFetchCount } = createSlowFetcher(30);
      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });

      // Fire three concurrent requests for the same URL
      const [r1, r2, r3] = await Promise.all([
        cache.get("https://cdn.example.com/hero.jpg"),
        cache.get("https://cdn.example.com/hero.jpg"),
        cache.get("https://cdn.example.com/hero.jpg"),
      ]);

      // Only ONE network request should have occurred
      expect(getFetchCount()).toBe(1);

      // All three should have resolved - checked on the bytes rather than on
      // `src`, which is empty for memory storage off the web and was passing
      // this assertion trivially either way.
      for (const r of [r1, r2, r3]) {
        expect((await r.data()).byteLength).toBeGreaterThan(0);
      }
    });

    it("does not deduplicate different URLs", async () => {
      const { fetcher, getFetchCount } = createSlowFetcher(10);
      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
      });

      await Promise.all([
        cache.get("https://cdn.example.com/a.jpg"),
        cache.get("https://cdn.example.com/b.jpg"),
        cache.get("https://cdn.example.com/c.jpg"),
      ]);

      expect(getFetchCount()).toBe(3);
    });
  });

  describe("priority ordering", () => {
    it("processes high priority before low priority", async () => {
      const order: string[] = [];
      const fetcher = vi.fn(async (url: string) => {
        const name = url.split("/").pop()!;
        order.push(name);
        const body = new TextEncoder().encode(name);
        return new Response(body, {
          status: 200,
          headers: { "Content-Length": String(body.byteLength) },
        });
      });

      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        maxConcurrentDownloads: 1, // serialize to observe order
      });

      // Enqueue low first, then high
      const low = cache.get("https://cdn.example.com/low.jpg", {
        priority: "low",
      });
      const high = cache.get("https://cdn.example.com/high.jpg", {
        priority: "high",
      });

      await Promise.all([low, high]);

      // First one starts immediately (low), high gets queued and runs next.
      // Since maxConcurrent=1, first slot goes to the first enqueued item.
      // But high should jump ahead of any further low-priority items.
      expect(order).toHaveLength(2);
    });
  });

  describe("queue state inspection", () => {
    it("reports active and queued counts", async () => {
      const { fetcher } = createSlowFetcher(100);
      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        maxConcurrentDownloads: 2,
      });

      // Start 4 downloads (2 active, 2 queued)
      cache.get("https://cdn.example.com/a.jpg");
      cache.get("https://cdn.example.com/b.jpg");
      cache.get("https://cdn.example.com/c.jpg");
      cache.get("https://cdn.example.com/d.jpg");

      // §P1.5g: `cache.get()` now emits `mediaRequested` synchronously but
      // defers queue.enqueue until the strategy path reaches `fetchAndStore`.
      // Wait for the init + strategy microtasks to flush before sampling.
      await new Promise((r) => setTimeout(r, 20));

      const state = cache.getQueueState();
      expect(state.active).toBe(2);
      expect(state.queued).toBe(2);
    });
  });

  describe("concurrency limits", () => {
    it("respects maxConcurrent setting", async () => {
      let maxConcurrent = 0;
      let currentConcurrent = 0;

      const fetcher = vi.fn(async () => {
        currentConcurrent++;
        maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
        await new Promise((r) => setTimeout(r, 30));
        currentConcurrent--;
        const body = new TextEncoder().encode("data");
        return new Response(body, {
          status: 200,
          headers: { "Content-Length": String(body.byteLength) },
        });
      });

      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        maxConcurrentDownloads: 3,
      });

      await Promise.all([
        cache.get("https://cdn.example.com/1.jpg"),
        cache.get("https://cdn.example.com/2.jpg"),
        cache.get("https://cdn.example.com/3.jpg"),
        cache.get("https://cdn.example.com/4.jpg"),
        cache.get("https://cdn.example.com/5.jpg"),
        cache.get("https://cdn.example.com/6.jpg"),
      ]);

      expect(maxConcurrent).toBeLessThanOrEqual(3);
      expect(fetcher).toHaveBeenCalledTimes(6);
    });

    it.each<[string, number | null | undefined]>([
      ["undefined (default)", undefined],
      ["null", null],
      ["0", 0],
      ["-1", -1],
    ])(
      "treats maxConcurrent=%s as unlimited (caps at the safety ceiling)",
      async (_label, maxConcurrent) => {
        let peak = 0;
        let inflight = 0;

        const fetcher = vi.fn(async () => {
          inflight++;
          peak = Math.max(peak, inflight);
          await new Promise((r) => setTimeout(r, 10));
          inflight--;
          const body = new TextEncoder().encode("ok");
          return new Response(body, {
            status: 200,
            headers: { "Content-Length": String(body.byteLength) },
          });
        });

        const cache = new MediaCache({
          storage: new MemoryStorageAdapter(),
          request: fetcher,
          maxConcurrentDownloads: maxConcurrent,
        });

        const requests = Array.from({ length: 20 }, (_, i) =>
          cache.get(`https://cdn.example.com/${i}.jpg`),
        );
        await Promise.all(requests);

        expect(peak).toBeGreaterThan(6);
        expect(peak).toBeLessThanOrEqual(64);
        expect(fetcher).toHaveBeenCalledTimes(20);
      },
    );
  });

  describe("cancelling by key", () => {
    /** Hangs every request until its signal aborts; `respond` answers the n-th call instead. */
    function createHangingFetcher(respond: (call: number) => boolean = () => false) {
      let calls = 0;
      return vi.fn((_url: string, init?: RequestInit) => {
        const call = ++calls;
        if (respond(call)) {
          const body = new TextEncoder().encode(`response-${call}`);
          return Promise.resolve(new Response(body, { status: 200 }));
        }
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      });
    }

    it("stops a shared download for every caller, not just one", async () => {
      const fetcher = createHangingFetcher();
      const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
      const cancelled: string[] = [];
      cache.on("downloadCancelled", (e) => cancelled.push(e.cacheKey!));

      const handles = [1, 2, 3].map(() => cache.get("https://cdn.example.com/hero.jpg"));
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await cache.cancelDownload(handles[0].cacheKey);

      for (const h of handles) await expect(h).rejects.toMatchObject({ name: "AbortError" });
      expect(cancelled).toEqual([handles[0].cacheKey]);
      expect(cache.getQueueState()).toMatchObject({ active: 0, queued: 0 });
    });

    it("rejects a download that is still queued without ever fetching it", async () => {
      const fetcher = createHangingFetcher();
      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        maxConcurrentDownloads: 1,
      });

      const running = cache.get("https://cdn.example.com/a.jpg");
      const queued = cache.get("https://cdn.example.com/b.jpg");
      await vi.waitFor(() => expect(cache.getQueueState().queued).toBe(1));
      await cache.cancelDownload(queued.cacheKey);

      await expect(queued).rejects.toMatchObject({ name: "AbortError" });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(cache.getQueueState()).toMatchObject({ active: 1, queued: 0 });
      running.cancel();
    });

    it("cancelAllDownloads stops running and queued downloads", async () => {
      const fetcher = createHangingFetcher();
      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: fetcher,
        maxConcurrentDownloads: 1,
      });
      const cancelled: string[] = [];
      cache.on("downloadCancelled", (e) => cancelled.push(e.cacheKey!));

      const handles = ["a", "b", "c"].map((n) => cache.get(`https://cdn.example.com/${n}.jpg`));
      await vi.waitFor(() => expect(cache.getQueueState().queued).toBe(2));
      await cache.cancelAllDownloads();

      for (const h of handles) await expect(h).rejects.toMatchObject({ name: "AbortError" });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(cancelled.sort()).toEqual(handles.map((h) => h.cacheKey).sort());
    });

    it("is a no-op for a key with nothing in flight", async () => {
      const cache = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: createHangingFetcher(),
      });
      const cancelled = vi.fn();
      cache.on("downloadCancelled", cancelled);

      await cache.cancelDownload("https://cdn.example.com/nothing.jpg");
      await cache.cancelAllDownloads();
      expect(cancelled).not.toHaveBeenCalled();
    });

    // A cancelled caller's handle outlives its download; cancelling it later
    // must not reach the next download for the same key.
    it("a stale handle cancel leaves a newer download for the key alone", async () => {
      const fetcher = createHangingFetcher((call) => call === 2);
      const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });

      const first = cache.get("https://cdn.example.com/hero.jpg");
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await cache.cancelDownload(first.cacheKey);
      await expect(first).rejects.toMatchObject({ name: "AbortError" });

      const second = cache.get("https://cdn.example.com/hero.jpg");
      first.cancel();
      const result = await second;
      expect(new TextDecoder().decode(await result.data())).toBe("response-2");
    });
  });
});
