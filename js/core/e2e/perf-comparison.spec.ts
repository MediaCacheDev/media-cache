import { test, expect, type Page } from "@playwright/test";

/**
 * Performance comparison: MediaCache vs native fetch across storage backends.
 *
 * Measures real browser latency for:
 *   1. Control: plain fetch() (no caching layer)
 *   2. MediaCache + Cache API (with SW — zero-copy serving)
 *   3. MediaCache + Cache API (no SW — blob URL path)
 *   4. MediaCache + OPFS (no SW — blob URL path)
 *   5. MediaCache + IndexedDB (no SW — blob URL path)
 *
 * Each test populates the cache (warm), then measures repeated cache-hit reads.
 * Network latency is excluded from cache-hit measurements — we're testing
 * the overhead of our caching layer + storage backend.
 *
 * Run: npx playwright test e2e/perf-comparison.spec.ts
 */

const ITERATIONS = 20;
const PAYLOAD_SIZES = [4096, 64 * 1024, 512 * 1024];

type PerfResult = {
  label: string;
  payloadBytes: number;
  coldMs: number;
  warmAvgMs: number;
  warmP95Ms: number;
  warmMinMs: number;
  warmMaxMs: number;
};

async function setupPage(page: Page, withSW: boolean) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  if (withSW) {
    await page.evaluate(async () => {
      await (window as any).registerSW("/test-sw.ts");
    });
    expect(
      await page.evaluate(() => (window as any).isServiceWorkerControlling()),
    ).toBe(true);
  }
}

/**
 * Time a function N times inside the browser, return timing array.
 */
async function benchInBrowser(
  page: Page,
  fnBody: string,
  iterations: number,
): Promise<number[]> {
  return page.evaluate(
    async ({ fnBody, iterations }) => {
      const fn = new Function("return " + fnBody)();
      const times: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        await fn();
        times.push(performance.now() - t0);
      }
      return times;
    },
    { fnBody, iterations },
  );
}

function summarize(times: number[]): {
  avg: number;
  p95: number;
  min: number;
  max: number;
} {
  const sorted = [...times].sort((a, b) => a - b);
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? sorted[sorted.length - 1];
  return { avg, p95, min: sorted[0], max: sorted[sorted.length - 1] };
}

// ─── Tests ──────────────────────────────────────────────────

test.describe("Performance comparison", () => {
  const allResults: PerfResult[] = [];

  for (const size of PAYLOAD_SIZES) {
    const label = size >= 1024 * 1024
      ? `${(size / (1024 * 1024)).toFixed(0)}MB`
      : size >= 1024
        ? `${(size / 1024).toFixed(0)}KB`
        : `${size}B`;

    test(`Control: plain fetch() — ${label}`, async ({ page }) => {
      await setupPage(page, false);

      const result = await page.evaluate(
        async ({ size, iterations }) => {
          const url = `${location.origin}/cdn/bench/ctrl-${Date.now()}.bin?size=${size}`;

          // Cold fetch
          const t0 = performance.now();
          const r = await fetch(url);
          await r.arrayBuffer();
          const coldMs = performance.now() - t0;

          // Warm fetches (browser HTTP cache may help, that's the point)
          const times: number[] = [];
          for (let i = 0; i < iterations; i++) {
            const t1 = performance.now();
            const resp = await fetch(url);
            await resp.arrayBuffer();
            times.push(performance.now() - t1);
          }

          return { coldMs, times };
        },
        { size, iterations: ITERATIONS },
      );

      const s = summarize(result.times);
      const entry: PerfResult = {
        label: `fetch() ${label}`,
        payloadBytes: size,
        coldMs: result.coldMs,
        warmAvgMs: s.avg,
        warmP95Ms: s.p95,
        warmMinMs: s.min,
        warmMaxMs: s.max,
      };
      console.log(
        `[PERF] ${entry.label}: cold=${entry.coldMs.toFixed(2)}ms, ` +
        `warm avg=${s.avg.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms ` +
        `min=${s.min.toFixed(2)}ms max=${s.max.toFixed(2)}ms`,
      );
      expect(s.avg).toBeLessThan(500);
    });

    test(`SW + Cache API — ${label}`, async ({ page }) => {
      await setupPage(page, true);

      const result = await page.evaluate(
        async ({ size, iterations }) => {
          const w = window as any;
          const cache = w.createMediaCache({
            name: `perf-sw-capi-${size}-${Date.now()}`,
            serviceWorkerControlled: true,
          });
          const url = `${location.origin}/cdn/bench/sw-capi-${Date.now()}.bin?size=${size}`;

          // Cold (network fetch + cache write)
          const t0 = performance.now();
          await cache.get(url, { strategy: "cache-first" });
          const coldMs = performance.now() - t0;

          // Warm cache hits — SW serves from Cache API (zero-copy)
          const times: number[] = [];
          for (let i = 0; i < iterations; i++) {
            const t1 = performance.now();
            await cache.get(url, { strategy: "cache-first" });
            times.push(performance.now() - t1);
          }

          return { coldMs, times };
        },
        { size, iterations: ITERATIONS },
      );

      const s = summarize(result.times);
      console.log(
        `[PERF] SW+CacheAPI ${label}: cold=${result.coldMs.toFixed(2)}ms, ` +
        `warm avg=${s.avg.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms ` +
        `min=${s.min.toFixed(2)}ms max=${s.max.toFixed(2)}ms`,
      );
      expect(s.avg).toBeLessThan(500);
    });

    test(`No-SW + Cache API (blob URL) — ${label}`, async ({ page }) => {
      await setupPage(page, false);

      const result = await page.evaluate(
        async ({ size, iterations }) => {
          const w = window as any;
          const storage = new w.CacheApiStorageAdapter({
            cacheName: `perf-nosw-capi-${size}-${Date.now()}`,
          });
          const cache = w.createMediaCache({
            name: `perf-nosw-capi-${size}-${Date.now()}`,
            storage,
            serviceWorkerControlled: false,
          });
          const url = `${location.origin}/cdn/bench/nosw-capi-${Date.now()}.bin?size=${size}`;

          const t0 = performance.now();
          await cache.get(url, { strategy: "cache-first" });
          const coldMs = performance.now() - t0;

          const times: number[] = [];
          for (let i = 0; i < iterations; i++) {
            const t1 = performance.now();
            await cache.get(url, { strategy: "cache-first" });
            times.push(performance.now() - t1);
          }

          return { coldMs, times };
        },
        { size, iterations: ITERATIONS },
      );

      const s = summarize(result.times);
      console.log(
        `[PERF] NoSW+CacheAPI(blob) ${label}: cold=${result.coldMs.toFixed(2)}ms, ` +
        `warm avg=${s.avg.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms ` +
        `min=${s.min.toFixed(2)}ms max=${s.max.toFixed(2)}ms`,
      );
      expect(s.avg).toBeLessThan(500);
    });

    test(`No-SW + OPFS (blob URL) — ${label}`, async ({ page }) => {
      await setupPage(page, false);

      const result = await page.evaluate(
        async ({ size, iterations }) => {
          const w = window as any;
          const storage = new w.OPFSStorageAdapter({
            directoryName: `perf-opfs-${size}-${Date.now()}`,
          });
          const cache = w.createMediaCache({
            name: `perf-opfs-${size}-${Date.now()}`,
            storage,
            serviceWorkerControlled: false,
          });
          const url = `${location.origin}/cdn/bench/opfs-${Date.now()}.bin?size=${size}`;

          const t0 = performance.now();
          await cache.get(url, { strategy: "cache-first" });
          const coldMs = performance.now() - t0;

          const times: number[] = [];
          for (let i = 0; i < iterations; i++) {
            const t1 = performance.now();
            await cache.get(url, { strategy: "cache-first" });
            times.push(performance.now() - t1);
          }

          return { coldMs, times };
        },
        { size, iterations: ITERATIONS },
      );

      const s = summarize(result.times);
      console.log(
        `[PERF] NoSW+OPFS(blob) ${label}: cold=${result.coldMs.toFixed(2)}ms, ` +
        `warm avg=${s.avg.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms ` +
        `min=${s.min.toFixed(2)}ms max=${s.max.toFixed(2)}ms`,
      );
      expect(s.avg).toBeLessThan(500);
    });

    test(`No-SW + IndexedDB (blob URL) — ${label}`, async ({ page }) => {
      await setupPage(page, false);

      const result = await page.evaluate(
        async ({ size, iterations }) => {
          const w = window as any;
          const storage = new w.IndexedDBStorageAdapter({
            dbName: `perf-idb-${size}-${Date.now()}`,
          });
          const cache = w.createMediaCache({
            name: `perf-idb-${size}-${Date.now()}`,
            storage,
            serviceWorkerControlled: false,
          });
          const url = `${location.origin}/cdn/bench/idb-${Date.now()}.bin?size=${size}`;

          const t0 = performance.now();
          await cache.get(url, { strategy: "cache-first" });
          const coldMs = performance.now() - t0;

          const times: number[] = [];
          for (let i = 0; i < iterations; i++) {
            const t1 = performance.now();
            await cache.get(url, { strategy: "cache-first" });
            times.push(performance.now() - t1);
          }

          return { coldMs, times };
        },
        { size, iterations: ITERATIONS },
      );

      const s = summarize(result.times);
      console.log(
        `[PERF] NoSW+IDB(blob) ${label}: cold=${result.coldMs.toFixed(2)}ms, ` +
        `warm avg=${s.avg.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms ` +
        `min=${s.min.toFixed(2)}ms max=${s.max.toFixed(2)}ms`,
      );
      expect(s.avg).toBeLessThan(500);
    });
  }

  // ─── Blob URL overhead isolation ──────────────────────────

  test("Blob URL creation overhead (isolated)", async ({ page }) => {
    await setupPage(page, false);

    const result = await page.evaluate(async () => {
      const sizes = [4096, 64 * 1024, 512 * 1024];
      const results: Record<string, { avg: number; p95: number }> = {};

      for (const size of sizes) {
        const data = new ArrayBuffer(size);
        const times: number[] = [];
        for (let i = 0; i < 100; i++) {
          const t0 = performance.now();
          const blob = new Blob([data], { type: "application/octet-stream" });
          const url = URL.createObjectURL(blob);
          times.push(performance.now() - t0);
          URL.revokeObjectURL(url);
        }
        const sorted = [...times].sort((a, b) => a - b);
        const avg = times.reduce((a, b) => a + b, 0) / times.length;
        const p95 = sorted[Math.floor(sorted.length * 0.95)];
        const label = size >= 1024 ? `${size / 1024}KB` : `${size}B`;
        results[label] = { avg, p95 };
      }
      return results;
    });

    for (const [label, { avg, p95 }] of Object.entries(result)) {
      console.log(
        `[PERF] Blob URL create ${label}: avg=${avg.toFixed(3)}ms p95=${p95.toFixed(3)}ms`,
      );
    }
    expect(result["4KB"].avg).toBeLessThan(5);
  });

  // ─── SW interception overhead (same URL, SW vs no-SW) ────

  test("SW interception overhead (same Cache API, with vs without SW)", async ({
    page,
  }) => {
    // Phase 1: No SW — populate cache, measure reads
    await setupPage(page, false);

    const noSwTimes = await page.evaluate(async () => {
      const w = window as any;
      const cacheName = `perf-sw-overhead-${Date.now()}`;
      const storage = new w.CacheApiStorageAdapter({ cacheName });
      const cache = w.createMediaCache({
        name: cacheName,
        storage,
        serviceWorkerControlled: false,
      });
      const url = `${location.origin}/cdn/bench/sw-overhead-${Date.now()}.bin?size=65536`;

      await cache.get(url, { strategy: "cache-first" });

      const times: number[] = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        await cache.get(url, { strategy: "cache-first" });
        times.push(performance.now() - t0);
      }
      return times;
    });

    // Phase 2: With SW — new context, populate cache, measure reads
    const page2 = await page.context().newPage();
    await setupPage(page2, true);

    const swTimes = await page2.evaluate(async () => {
      const w = window as any;
      const cache = w.createMediaCache({
        name: `perf-sw-overhead-sw-${Date.now()}`,
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/bench/sw-overhead2-${Date.now()}.bin?size=65536`;

      await cache.get(url, { strategy: "cache-first" });

      const times: number[] = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        await cache.get(url, { strategy: "cache-first" });
        times.push(performance.now() - t0);
      }
      return times;
    });

    await page2.close();

    const noSwAvg = noSwTimes.reduce((a, b) => a + b, 0) / noSwTimes.length;
    const swAvg = swTimes.reduce((a, b) => a + b, 0) / swTimes.length;
    const overhead = swAvg - noSwAvg;

    console.log(
      `[PERF] SW overhead: noSW avg=${noSwAvg.toFixed(2)}ms, ` +
      `SW avg=${swAvg.toFixed(2)}ms, delta=${overhead.toFixed(2)}ms`,
    );

    // SW should add minimal overhead — less than 50ms on average
    expect(Math.abs(overhead)).toBeLessThan(50);
  });
});
