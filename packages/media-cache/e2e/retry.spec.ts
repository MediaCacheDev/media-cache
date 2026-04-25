import { test, expect, type Page } from "@playwright/test";

/**
 * End-to-end tests for the unified `RetryConfig` in a real browser against
 * a real (Vite-plugin) HTTP origin.
 *
 * What's exercised:
 *   1. HTTP lane — `maxRetries`, `backoff`, `backoffDelay`, final success
 *      after N server failures.
 *   2. HTTP-lane default (`maxRetries: 0`) — a 503 fails fast, no retries.
 *   3. `perStatusCode` override — cache-level `maxRetries: 0`, per-status
 *      override for 503 unlocks retries.
 *   4. Per-request `retry` overrides cache-level `retry` (shallow merge).
 *   5. `exhausted` — retries run out, final status surfaces as an error.
 *   6. Retry events observable on the public `cache.on('downloadFailed', …)`
 *      emitter (one emission per scheduled retry).
 *
 * These run against the in-memory storage adapter with no Service Worker —
 * retry lives entirely in the JS core between `createMediaCache` and fetch.
 * We count real server hits via the `X-Flaky-Attempt` response header and
 * the `/__test-request-log` namespaced log, so "retry happened" is asserted
 * on the wire, not just on the observable event.
 *
 * The origin uses the `/cdn/flaky/<key>?failUntil=N&status=S` endpoint
 * declared in `vite.config.ts`: the first N requests for a unique URL
 * return `status`, every subsequent request returns 200. `?always=1`
 * disables recovery. `?t=<timestamp>` in test URLs isolates per-test state.
 */

const NS = "retry";

async function setupPage(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => (window as any).HARNESS_READY === true);
}

async function resetLog(page: Page) {
  await page.evaluate(
    (ns) => fetch(`/__test-request-log?ns=${ns}`, { method: "DELETE" }),
    NS,
  );
}

async function getLog(page: Page): Promise<{ url: string }[]> {
  return page.evaluate(async (ns) => {
    const r = await fetch(`/__test-request-log?ns=${ns}`);
    return r.json();
  }, NS);
}

/** Unique per-test URL so the flaky counter never collides. */
function flakyUrl(
  tag: string,
  opts: { failUntil?: number; status?: number; always?: boolean } = {},
): string {
  const params = new URLSearchParams();
  params.set("t", String(Date.now()) + "-" + Math.random().toString(36).slice(2));
  params.set("tag", tag);
  if (opts.failUntil !== undefined) params.set("failUntil", String(opts.failUntil));
  if (opts.status !== undefined) params.set("status", String(opts.status));
  if (opts.always) params.set("always", "1");
  return `/cdn/flaky/${tag}?${params.toString()}`;
}

test.describe("Retry (HTTP lane)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("fails 2×, succeeds on the 3rd attempt", async ({ page }) => {
    const url = flakyUrl("http-3-attempts", { failUntil: 2, status: 503 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "retry-http-ok",
      });
      const events: string[] = [];
      cache.on("downloadFailed", (e: any) => events.push(`failed:${e.url}`));
      const start = performance.now();
      const r = await cache.get(location.origin + u, {
        strategy: "network-first",
        retry: {
          enabled: true,
          maxRetries: 3,
          backoff: "fixed",
          backoffDelay: 20,
        },
      });
      return {
        uri: r.uri,
        elapsedMs: performance.now() - start,
        failedEvents: events.length,
      };
    }, url);

    expect(result.uri).toBeTruthy();
    // Two retries × 20 ms ≥ 40 ms of real backoff time.
    expect(result.elapsedMs).toBeGreaterThanOrEqual(40);
    // Exactly 2 retry events (attempts 1 & 2 failed; attempt 3 succeeded).
    expect(result.failedEvents).toBe(2);

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("http-3-attempts"));
    expect(hits).toHaveLength(3);
  });

  test("default (maxRetries: 0) does NOT retry on 503", async ({ page }) => {
    const url = flakyUrl("http-default", { failUntil: 5, status: 503 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "retry-http-default",
      });
      // No `retry` at cache level → engine default kicks in (maxRetries: 0).
      try {
        await cache.get(location.origin + u, { strategy: "network-first" });
        return { ok: true };
      } catch (e: any) {
        return { ok: false, msg: String(e?.message ?? e) };
      }
    }, url);

    expect(result.ok).toBe(false);
    expect(result.msg).toMatch(/503/);

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("http-default"));
    expect(hits).toHaveLength(1);
  });

  test("perStatusCode unlocks retries for a specific status only", async ({
    page,
  }) => {
    const url429 = flakyUrl("ps-429", { failUntil: 2, status: 429 });

    const r429 = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "retry-ps-429",
        retry: {
          // HTTP-lane cap stays 0 (the cautious default)…
          maxRetries: 0,
          backoff: "fixed",
          backoffDelay: 10,
          // …but 429 specifically opts in.
          perStatusCode: {
            429: { retry: true, maxRetries: 3, backoffMs: 10 },
          },
        },
      });
      const r = await cache.get(location.origin + u, {
        strategy: "network-first",
      });
      return { uri: r.uri };
    }, url429);
    expect(r429.uri).toBeTruthy();

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("ps-429"));
    // 1 initial + 2 retries = 3 hits (recovers on the 3rd).
    expect(hits).toHaveLength(3);
  });

  test("per-request retry overrides cache-level retry", async ({ page }) => {
    const url = flakyUrl("override", { failUntil: 1, status: 503 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "retry-override",
        // Cache default: don't retry anything.
        retry: { enabled: true, maxRetries: 0, backoff: "fixed", backoffDelay: 10 },
      });
      // Per-request override re-enables retry for THIS call.
      const r = await cache.get(location.origin + u, {
        strategy: "network-first",
        retry: { maxRetries: 2, backoff: "fixed", backoffDelay: 10 },
      });
      return { uri: r.uri };
    }, url);

    expect(result.uri).toBeTruthy();

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("override"));
    // 1 initial + 1 retry = 2 hits (recovers on attempt 2).
    expect(hits).toHaveLength(2);
  });

  test("exhausted retries surface the final HTTP error", async ({ page }) => {
    const url = flakyUrl("exhausted", { always: true, status: 503 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "retry-exhausted",
      });
      const events: string[] = [];
      cache.on("downloadFailed", (e: any) => events.push(`failed:${e.url}`));
      try {
        await cache.get(location.origin + u, {
          strategy: "network-first",
          retry: {
            enabled: true,
            maxRetries: 2,
            backoff: "fixed",
            backoffDelay: 5,
          },
        });
        return { ok: true, events };
      } catch (e: any) {
        return { ok: false, msg: String(e?.message ?? e), events };
      }
    }, url);

    expect(result.ok).toBe(false);
    expect(result.msg).toMatch(/503/);
    // With maxRetries: 2 the engine schedules retry #1 and #2 (2 emissions),
    // then gives up → strategies.ts emits one final `downloadFailed` from
    // its outer catch when the error propagates. Total: 3.
    expect(result.events.length).toBe(3);

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("exhausted"));
    // 1 initial + 2 retries = 3 total attempts.
    expect(hits).toHaveLength(3);
  });
});

test.describe("Retry (fast-fail sanity)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  // Sanity: `enabled: false` disables the HTTP lane entirely regardless of
  // per-status config. Protects against a regression where `perStatusCode`
  // could slip past the master switch.
  test("enabled: false disables retries even with perStatusCode", async ({
    page,
  }) => {
    const url = flakyUrl("disabled-master", { failUntil: 3, status: 429 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "retry-disabled-master",
      });
      try {
        await cache.get(location.origin + u, {
          strategy: "network-first",
          retry: {
            enabled: false,
            maxRetries: 10,
            perStatusCode: {
              429: { retry: true, maxRetries: 10, backoffMs: 10 },
            },
          },
        });
        return { ok: true };
      } catch (e: any) {
        return { ok: false, msg: String(e?.message ?? e) };
      }
    }, url);

    expect(result.ok).toBe(false);

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("disabled-master"));
    expect(hits).toHaveLength(1);
  });
});
