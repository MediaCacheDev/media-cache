import { test, expect, type Page } from "@playwright/test";

/**
 * Integration tests: HTTP header-driven TTL behavior through the full
 * SW pipeline.
 *
 * The Vite test server returns configurable Cache-Control headers via
 * the ?cc= URL param. The SW bypass handler uses cache:'no-store' to
 * skip the browser HTTP cache, so the library always sees the original
 * response headers and computes TTL from them.
 *
 * resolveTtl priority:
 *   1. options.ttl (per-request) - highest
 *   2. config.defaultTTL (global)
 *   3. ignoreServerHeaders → null (cache forever)
 *   4. Cache-Control: immutable → null (cache forever)
 *   5. Cache-Control: no-cache / must-revalidate → stale (TTL from max-age or null)
 *   6. Cache-Control: no-store → intentionally ignored (cached like any other;
 *      any co-present max-age applies). Use `network-only` to opt out of storage.
 *   7. Cache-Control: max-age=N → N seconds
 *   8. Expires header → seconds until expiry
 *   9. No header → null (cache forever)
 */

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
  await page.evaluate(async () => {
    await (window as any).registerSW("/test-sw.ts");
  });
  expect(
    await page.evaluate(() => (window as any).isServiceWorkerControlling()),
  ).toBe(true);
}

async function resetLog(page: Page) {
  await page.evaluate(() => fetch("/__test-request-log?ns=ttl", { method: "DELETE" }));
}

async function getLog(
  page: Page,
): Promise<{ url: string; headers: Record<string, string> }[]> {
  return page.evaluate(async () => {
    const r = await fetch("/__test-request-log?ns=ttl");
    return r.json();
  });
}

function countFor(log: { url: string }[], substring: string): number {
  return log.filter((r) => r.url.includes(substring)).length;
}

test.describe("HTTP header-driven TTL", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("max-age=3600: entry is cached, second request served from cache", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/ttl-max-${Date.now()}.bin`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBe(3600);
    expect(log.length).toBe(1);
  });

  test("no-store: ignored, entry cached, second cache-first is a hit", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/ttl-ns-${Date.now()}.bin?cc=no-store`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBeNull();
    expect(countFor(log, "/cdn/ttl-ns-")).toBe(1);
  });

  test("explicit ttl overrides server no-store", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/ttl-override-${Date.now()}.bin?cc=no-store`;

      const r1 = await cache.get(url, { strategy: "cache-first", ttl: 3600 });
      const r2 = await cache.get(url, { strategy: "cache-first", ttl: 3600 });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBe(3600);
    expect(log.length).toBe(1);
  });

  test("per-request ignoreServerHeaders ignores no-store", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/ttl-ignore-${Date.now()}.bin?cc=no-store`;

      const r1 = await cache.get(url, {
        strategy: "cache-first",
        ignoreServerHeaders: true,
      });
      const r2 = await cache.get(url, {
        strategy: "cache-first",
        ignoreServerHeaders: true,
      });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBeNull();
    expect(log.length).toBe(1);
  });

  test("global ignoreServerHeaders ignores no-store", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
        ignoreServerHeaders: true,
      });
      const url = `${location.origin}/cdn/ttl-gignore-${Date.now()}.bin?cc=no-store`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBeNull();
    expect(log.length).toBe(1);
  });

  test("immutable: entry cached forever (TTL null)", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/ttl-immutable-${Date.now()}.bin?cc=immutable`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBeNull();
    expect(log.length).toBe(1);
  });

  test("defaultTTL config overrides server headers", async ({ page }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
        defaultTTL: 7200,
      });
      const url = `${location.origin}/cdn/ttl-default-${Date.now()}.bin?cc=no-store`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      const r2 = await cache.get(url, { strategy: "cache-first" });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    });

    const log = await getLog(page);

    expect(results.r1FromCache).toBe(false);
    expect(results.r2FromCache).toBe(true);
    expect(results.ttl).toBe(7200);
    expect(log.length).toBe(1);
  });

  test("server max-age preserved through SW bypass (response headers intact)", async ({
    page,
  }) => {
    await resetLog(page);

    const results = await page.evaluate(async () => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-test",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/ttl-hdrs-${Date.now()}.bin?cc=${encodeURIComponent("max-age=600")}`;

      const r1 = await cache.get(url, { strategy: "cache-first" });
      return {
        ttl: r1.metadata.ttl,
        headers: r1.metadata.headers,
      };
    });

    expect(results.ttl).toBe(600);
    expect(results.headers["Cache-Control"]).toBe("max-age=600");
  });
});

// ─────────────────────────────────────────────────────────────────
// Defensive / edge-case tests: malformed, conflicting, and unusual
// Cache-Control values. These document current behaviour and guard
// against regressions in the parsing logic.
// ─────────────────────────────────────────────────────────────────

/**
 * Helper: fetch a URL twice with cache-first and return TTL + origin hit count.
 * The `cc` param controls the server's Cache-Control header.
 */
async function ttlProbe(
  page: Page,
  tag: string,
  cc: string,
  extraOpts: Record<string, any> = {},
) {
  await resetLog(page);

  const results = await page.evaluate(
    async ({ tag, cc, extraOpts }) => {
      const cache = (window as any).createMediaCache({
        name: "e2e-ttl-edge",
        serviceWorkerControlled: true,
      });
      const url = `${location.origin}/cdn/edge-${tag}-${Date.now()}.bin?cc=${encodeURIComponent(cc)}`;

      const r1 = await cache.get(url, { strategy: "cache-first", ...extraOpts });
      const r2 = await cache.get(url, { strategy: "cache-first", ...extraOpts });

      return {
        r1FromCache: r1.fromCache,
        r2FromCache: r2.fromCache,
        ttl: r1.metadata.ttl,
      };
    },
    { tag, cc, extraOpts },
  );

  const log = await getLog(page);
  return { ...results, originHits: countFor(log, `/cdn/edge-${tag}-`) };
}

test.describe("TTL edge cases - malformed & unusual headers", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("max-age=abc (letters): regex fails, TTL null, entry cached", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "abc", "max-age=abc");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("max-age=-1 (negative): regex rejects sign, TTL null, entry cached", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "neg", "max-age=-1");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("max-age=0: TTL 0, entry expires immediately", async ({ page }) => {
    const r = await ttlProbe(page, "zero", "max-age=0");
    expect(r.ttl).toBe(0);
    expect(r.r2FromCache).toBe(false);
    expect(r.originHits).toBe(2);
  });

  test("max-age=1.5 (decimal): regex matches '1', TTL truncated to 1", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "dec", "max-age=1.5");
    expect(r.ttl).toBe(1);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("max-age= (no value): regex fails, TTL null, entry cached", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "noval", "max-age=");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("empty Cache-Control: falsy string, TTL null, entry cached", async ({
    page,
  }) => {
    // ?cc= sends empty string - "" is falsy, skips CC parsing entirely
    const r = await ttlProbe(page, "empty", "");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("totally-bogus-value: no directives match, TTL null, entry cached", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "bogus", "totally-bogus-value");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("no-cache (without no-store): cached but stale - revalidated on second access", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "nocache", "no-cache");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(false);
    expect(r.originHits).toBe(2);
  });

  test("no-store, max-age=3600: no-store ignored, max-age applies (TTL 3600, cached)", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "conflict1", "no-store, max-age=3600");
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("max-age=3600, no-store (reversed order): no-store ignored, max-age applies", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "conflict2", "max-age=3600, no-store");
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("immutable, no-store: immutable checked first, TTL null", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "immns", "immutable, no-store");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("max-age=99999999999 (huge): parsed as large finite TTL", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "huge", "max-age=99999999999");
    expect(r.ttl).toBe(99999999999);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("private, max-age=300: private ignored, max-age parsed normally", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "priv", "private, max-age=300");
    expect(r.ttl).toBe(300);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("max-age=0, must-revalidate: TTL 0, immediate expiry", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "mrev", "max-age=0, must-revalidate");
    expect(r.ttl).toBe(0);
    expect(r.r2FromCache).toBe(false);
    expect(r.originHits).toBe(2);
  });
});

test.describe("TTL edge cases - explicit client TTL values", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("explicit ttl: 0 overrides server max-age, expires immediately", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "cttl0", "max-age=3600", { ttl: 0 });
    expect(r.ttl).toBe(0);
    expect(r.r2FromCache).toBe(false);
    expect(r.originHits).toBe(2);
  });

  // Every negative means "not specified", the same as absent: -1 is the
  // sentinel the native bindings send for nil/null, and a caller who arrives at
  // a negative by subtracting two clocks means "don't know". So the request
  // falls through to the server's max-age rather than backdating the entry.
  test("explicit ttl: -1 (negative) means unset - the server's max-age applies", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "cttlneg", "max-age=3600", { ttl: -1 });
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("explicit ttl: null means unset - the server's max-age applies", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "cttlnull", "max-age=3600", { ttl: null });
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });
});

test.describe("TTL edge cases - directive casing (RFC 7234 case-insensitive)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
  });

  test("Max-Age=3600 (title case): parsed correctly", async ({ page }) => {
    const r = await ttlProbe(page, "tcma", "Max-Age=3600");
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("MAX-AGE=3600 (all caps): parsed correctly", async ({ page }) => {
    const r = await ttlProbe(page, "ucma", "MAX-AGE=3600");
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("No-Store (title case): ignored, TTL null, entry cached", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "tcns", "No-Store");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("NO-STORE (all caps): ignored, TTL null, entry cached", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "ucns", "NO-STORE");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("IMMUTABLE (all caps): recognized, TTL null, cached forever", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "ucimm", "IMMUTABLE");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("Immutable (title case): recognized, TTL null, cached forever", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "tcimm", "Immutable");
    expect(r.ttl).toBeNull();
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });

  test("mixed casing: No-Store, Max-Age=3600 - no-store ignored, max-age applies", async ({
    page,
  }) => {
    const r = await ttlProbe(page, "mxcase", "No-Store, Max-Age=3600");
    expect(r.ttl).toBe(3600);
    expect(r.r2FromCache).toBe(true);
    expect(r.originHits).toBe(1);
  });
});
