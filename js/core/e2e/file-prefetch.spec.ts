import { test, expect, type Page } from "@playwright/test";

/**
 * File (batch) prefetch - `cache.prefetch(...)` on the web/JS core, exercised
 * end-to-end through a real CacheApi-backed cache against the e2e CDN origin.
 *
 * These cases prove the cross-platform prefetch contract at the network layer
 * (the per-SDK unit/integration suites cover the option-merge arithmetic):
 *  - the three call forms fan out one network fetch per URL,
 *  - warmed entries are then served cache-only (no re-fetch),
 *  - prefetch is idempotent over an already-fresh entry,
 *  - a per-item `cacheKey` stores a URL under a custom key,
 *  - a shared `cacheKey` is ignored (each URL keeps its own derived key),
 *  - fire-and-forget: one failing URL never rejects the batch.
 *
 * The default `/cdn/*` route returns a cacheable 200 for any path, so we use
 * distinct `/cdn/pf-*.bin` URLs as stand-in "files". The Vite dev middleware
 * logs every `/cdn/*` request; we read it back per-namespace via
 * `/__test-request-log?ns=`.
 */

const NS = "fileprefetch";

const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errs: string[] = [];
  pageErrors.set(page, errs);
  page.on("pageerror", (e) => errs.push(`pageerror: ${e.message}`));
});
test.afterEach(({ page }) => {
  const errs = pageErrors.get(page) ?? [];
  expect(errs, `uncaught page errors:\n${errs.join("\n")}`).toEqual([]);
});

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function resetLog(page: Page): Promise<void> {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    NS,
  );
}

/** How many times the origin was hit for a given `/cdn/...` path. */
async function hitCount(page: Page, cdnPath: string): Promise<number> {
  const log: Array<{ url: string }> = await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`).then((r) => r.json()),
    NS,
  );
  return log.filter((e) => e.url === cdnPath).length;
}

/**
 * Create a fresh CacheApi-backed cache in the page and run `prefetch(input,
 * shared)` on it. Stashes the cache on `window.__pf` so follow-up cache-only
 * gets can probe what was warmed.
 */
async function prefetchInPage(
  page: Page,
  input: unknown,
  shared: Record<string, unknown> | undefined,
  dir: string,
): Promise<void> {
  await page.evaluate(
    async ({ input, shared, dir }) => {
      const w = window as any;
      const cache = w.createMediaCache({ name: dir });
      w.__pf = { cache };
      await cache.prefetch(input, shared);
    },
    { input, shared, dir },
  );
}

/**
 * Resolve a URL against the cache created by {@link prefetchInPage} using
 * `cache-only` (never touches the network). Returns whether it was a hit under
 * the given (url, cacheKey) - the clean way to probe what prefetch stored.
 */
async function cachedUnderKey(
  page: Page,
  url: string,
  cacheKey?: string,
): Promise<boolean> {
  return page.evaluate(
    async ({ url, cacheKey }) => {
      const w = window as any;
      try {
        // `cache-only` never touches the network: a hit resolves, a miss
        // throws `CacheOnlyMissError` (or soft-misses to null on some paths).
        const res = await w.__pf.cache.get(url, {
          strategy: "cache-only",
          ...(cacheKey ? { cacheKey } : {}),
        });
        return res != null;
      } catch {
        return false;
      }
    },
    { url, cacheKey },
  );
}

test.describe("file prefetch - cache.prefetch()", () => {
  test("URL-array form warms every URL once, then serves cache-only with no re-fetch", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    const origin = await page.evaluate(() => location.origin);

    const paths = ["/cdn/pf-a.bin", "/cdn/pf-b.bin", "/cdn/pf-c.bin"];
    const urls = paths.map((p) => `${origin}${p}`);
    await prefetchInPage(page, urls, { tags: ["feed"] }, `pf-array-${Date.now()}`);

    // Exactly one network hit per URL.
    for (const p of paths) expect(await hitCount(page, p)).toBe(1);

    // All three are now cache-only hits, and probing them adds no new request.
    await resetLog(page);
    for (const url of urls) expect(await cachedUnderKey(page, url)).toBe(true);
    for (const p of paths) expect(await hitCount(page, p)).toBe(0);
  });

  test("single-URL form warms one entry", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    const origin = await page.evaluate(() => location.origin);
    const url = `${origin}/cdn/pf-single.bin`;

    await prefetchInPage(page, url, {}, `pf-single-${Date.now()}`);

    expect(await hitCount(page, "/cdn/pf-single.bin")).toBe(1);
    expect(await cachedUnderKey(page, url)).toBe(true);
  });

  test("is idempotent over an already-fresh entry (no second fetch)", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    const origin = await page.evaluate(() => location.origin);
    const url = `${origin}/cdn/pf-idem.bin`;

    // First prefetch warms it (1 hit); a second prefetch over the fresh entry
    // is a no-op.
    await prefetchInPage(page, [url], {}, `pf-idem-${Date.now()}`);
    expect(await hitCount(page, "/cdn/pf-idem.bin")).toBe(1);

    await page.evaluate((u) => (window as any).__pf.cache.prefetch([u]), url);
    expect(await hitCount(page, "/cdn/pf-idem.bin")).toBe(1);
  });

  test("per-item cacheKey stores the URL under a custom key", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    const origin = await page.evaluate(() => location.origin);
    const url = `${origin}/cdn/pf-keyed.bin`;

    await prefetchInPage(
      page,
      [{ url, options: { cacheKey: "custom-key" } }],
      undefined,
      `pf-keyed-${Date.now()}`,
    );

    // Present under the custom key…
    expect(await cachedUnderKey(page, url, "custom-key")).toBe(true);
    // …but NOT under the URL-derived key (proves the cacheKey took effect).
    expect(await cachedUnderKey(page, url)).toBe(false);
  });

  test("a shared cacheKey is ignored - each URL keeps its own derived key", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    const origin = await page.evaluate(() => location.origin);
    const a = `${origin}/cdn/pf-shared-a.bin`;
    const b = `${origin}/cdn/pf-shared-b.bin`;

    // Capture the dev-mode warning the core logs for a shared cacheKey.
    const warnings: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "warning") warnings.push(m.text());
    });

    await prefetchInPage(
      page,
      [{ url: a }, { url: b }],
      { cacheKey: "shared-key" },
      `pf-shared-${Date.now()}`,
    );

    // Both URLs cached under their own derived keys; nothing under "shared-key".
    expect(await cachedUnderKey(page, a)).toBe(true);
    expect(await cachedUnderKey(page, b)).toBe(true);
    expect(await cachedUnderKey(page, a, "shared-key")).toBe(false);
    expect(warnings.some((w) => /cacheKey/.test(w))).toBe(true);
  });

  test("fire-and-forget: one failing URL does not reject the batch", async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
    const origin = await page.evaluate(() => location.origin);
    const ok = `${origin}/cdn/pf-ok.bin`;
    // 500 forever - the get for this URL rejects, but prefetch swallows it.
    const bad = `${origin}/cdn/flaky/pf-bad?always=1&status=500&t=${Date.now()}`;

    const settled = await page.evaluate(
      async ({ ok, bad, dir }) => {
        const w = window as any;
        const cache = w.createMediaCache({ name: dir });
        w.__pf = { cache };
        try {
          await cache.prefetch([ok, bad]);
          return "resolved";
        } catch (e) {
          return `rejected: ${(e as Error).message}`;
        }
      },
      { ok, bad, dir: `pf-ff-${Date.now()}` },
    );

    expect(settled).toBe("resolved");
    // The healthy URL still got warmed despite its sibling failing.
    expect(await cachedUnderKey(page, ok)).toBe(true);
  });
});
