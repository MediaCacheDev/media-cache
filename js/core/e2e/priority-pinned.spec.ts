import { test, expect, type Page } from "@playwright/test";

/**
 * E2E parity tests for the per-request `GetOptions.priority` and
 * `GetOptions.pinned` fields, run inside a real browser against the Vite
 * `/cdn/*` origin. Mirrors the native-binding suites added in the same
 * change set:
 *
 *   - `test-app-rn/e2e/cache-integration.test.ts` (Detox)
 *   - `test-app-ionic/.maestro/57-/58-` (Maestro)
 *   - `MediaCacheKit/Tests/.../MediaCacheTests.swift` (XCTest)
 *   - `media-cache-android/.../MediaCacheInstrumentedTest.kt` (Espresso)
 *   - `test-app-flutter/integration_test/get_options_test.dart`
 *
 * The web/JS engine's `DownloadQueue` (`src/queue.ts`) sorts by the same
 * `PRIORITY_ORDER` mapping the C++ engine uses — `high=0`, `normal=1`,
 * `low=2`, `background=3`, smallest pops first — so the assertions are
 * identical across all six bindings. The earlier `__tests__/queue.test.ts`
 * priority test only checked `length === 2` (effectively a smoke test);
 * this spec asserts the actual completion order on a real worker queue.
 *
 * Pinned coverage closes the same gap on the JS side: the existing
 * `pin-unpin.test.ts` only asserts the metadata flag is set, never that
 * a `{pinned: true}` entry survives forced eviction. Here we overflow
 * `maxSizeBytes` and assert the pinned entry remains while at least one
 * unpinned entry is evicted.
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

test.describe("GetOptions.priority (web/JS engine)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("high → normal → low completion order under maxConcurrentDownloads=1", async ({
    page,
  }) => {
    // Unique tag isolates this test from any other run that may have
    // populated the shared in-process Cache API store on the same origin.
    const tag = "prio-" + Date.now() + "-" + Math.random().toString(36).slice(2);

    const order = await page.evaluate(async (t) => {
      const origin = location.origin;
      // Slow blocker (1500 ms server-side delay) holds the single worker
      // while we enqueue the three contestants. 4 KB body each so size is
      // tiny but distinct from the other URLs (size + delay disambiguate
      // the cache key).
      const blockerUrl = `${origin}/cdn/bench/${t}-blocker?size=4096&delay=1500`;
      const lowUrl = `${origin}/cdn/bench/${t}-low?size=4096`;
      const normalUrl = `${origin}/cdn/bench/${t}-normal?size=4096`;
      const highUrl = `${origin}/cdn/bench/${t}-high?size=4096`;

      const cache = (window as any).createMediaCache({
        name: "prio-" + t,
        // Strict cap so the blocker actually blocks. Without this the
        // browser HTTP/2 stack would race all four to completion in
        // network order, which has nothing to do with our queue's
        // priority comparator.
        maxConcurrentDownloads: 1,
      });

      const completions: string[] = [];
      const blocker = cache.get(blockerUrl, { priority: "normal" });

      // Yield long enough for the blocker to actually start (i.e. occupy
      // the single slot) before we enqueue the three contestants.
      await new Promise((res) => setTimeout(res, 50));

      // Submit in inverse priority order on purpose — if the engine were
      // FIFO instead of priority-aware, the recorded order would be
      // ["low","normal","high"] and the assertion below would fail loudly.
      const lowP = cache.get(lowUrl, { priority: "low" }).then(() => {
        completions.push("low");
      });
      const normalP = cache.get(normalUrl, { priority: "normal" }).then(() => {
        completions.push("normal");
      });
      const highP = cache.get(highUrl, { priority: "high" }).then(() => {
        completions.push("high");
      });

      await Promise.all([blocker, lowP, normalP, highP]);
      return completions;
    }, tag);

    // The blocker drains first (already running when we arrive), then the
    // worker pops by ascending priority value: high (0) → normal (1) → low (2).
    // The blocker itself is intentionally NOT in `order` — we only record
    // the three contestants we care about ranking.
    expect(order).toEqual(["high", "normal", "low"]);
  });
});

test.describe("GetOptions.pinned (web/JS engine)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("fetch-time pinned entry survives forced eviction", async ({ page }) => {
    const tag = "pin-" + Date.now() + "-" + Math.random().toString(36).slice(2);

    const result = await page.evaluate(async (t) => {
      const origin = location.origin;
      // Cache budget = 8 KB; entries are ~2 KB each. Fetching the pinned
      // entry plus 6 unpinned ones exceeds the budget and forces the LRU
      // policy to start evicting. The pinned bit is the only thing that
      // should keep `pinnedUrl` alive — every other entry is fair game.
      const cache = (window as any).createMediaCache({
        name: "pinned-" + t,
        maxSizeBytes: 8000,
        evictionPolicy: "lru",
      });

      const pinnedUrl = `${origin}/cdn/bench/${t}-pinned?size=2048`;
      // Pin at fetch time via the per-request option — this is the
      // contract under test; `cache.pin(...)` after the fact is covered
      // separately by `pin-unpin.test.ts`.
      await cache.get(pinnedUrl, { pinned: true });

      const pinnedAfterFetch = cache.getMetadataSync(pinnedUrl);

      // Now overflow the cache with unpinned entries. Six entries × ~2 KB
      // each = 12 KB requested; the cache should hold ~8 KB. We submit
      // sequentially so each `get` triggers an evict-on-write check
      // against the previous entries.
      const filler: string[] = [];
      for (let i = 0; i < 6; i++) {
        const url = `${origin}/cdn/bench/${t}-free-${i}?size=2048`;
        filler.push(url);
        await cache.get(url);
      }

      // Assert the pinned entry is still present (metadata + storage),
      // and that at least one of the unpinned `free-*` entries was
      // evicted — that proves eviction actually ran (otherwise the test
      // would silently pass even if pinning was a no-op and the budget
      // was simply ignored).
      const pinnedHas = await cache.has(pinnedUrl);
      const pinnedMeta = cache.getMetadataSync(pinnedUrl);
      let evictedUnpinned = 0;
      for (const url of filler) {
        const has = await cache.has(url);
        if (!has) evictedUnpinned++;
      }

      return {
        pinnedAfterFetch: pinnedAfterFetch?.pinned === true,
        pinnedStillPresent: pinnedHas,
        pinnedFlagPersists: pinnedMeta?.pinned === true,
        evictedUnpinned,
        totalFiller: filler.length,
      };
    }, tag);

    expect(result.pinnedAfterFetch).toBe(true);
    expect(result.pinnedStillPresent).toBe(true);
    expect(result.pinnedFlagPersists).toBe(true);
    // At least one unpinned entry must have been evicted, otherwise the
    // assertion above would be vacuous (pinning is meaningless without
    // pressure on the budget).
    expect(result.evictedUnpinned).toBeGreaterThanOrEqual(1);
  });
});
