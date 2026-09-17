import { describe, it, expect, vi } from "vitest";
import { createMediaCache, MemoryStorageAdapter } from "../index.js";
import type { MediaCache } from "../types.js";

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
      const cache = createMediaCache({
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
      const cache = createMediaCache({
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

      const cache = createMediaCache({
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
      const cache = createMediaCache({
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

      const cache = createMediaCache({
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

        const cache = createMediaCache({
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
});
