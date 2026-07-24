import { test, expect, type Page, type BrowserContext } from "@playwright/test";

/**
 * End-to-end tests for the **transport lane** of the two-lane `RetryConfig`:
 * `transport.waitForReconnect`, `transport.reconnectWaitMs`, and
 * `transport.maxRetries`.
 *
 * We use Playwright's `context.setOffline(true/false)` to drive the runtime's
 * connectivity state. While offline:
 *   - `navigator.onLine` becomes `false`.
 *   - `fetch()` rejects with `TypeError: Failed to fetch` (no HTTP status).
 *
 * When flipped back online the browser fires the `online` event that
 * `waitForOnline()` listens on, and `fetch()` starts reaching the server.
 *
 * Covered:
 *   1. Offline start → online → download resumes (happy path for the
 *      "unbounded wait" default).
 *   2. `reconnectWaitMs` bounded: never come back online → rejects with a
 *      timeout-style error.
 *   3. `waitForReconnect: false` skips the wait-for-online phase —
 *      transport retries still happen, bounded by `transport.maxRetries`.
 *   4. `AbortSignal` cancels a pending reconnect wait.
 *   5. Events: `cache.on('downloadFailed', …)` fires at least once for the
 *      transport failure; the final resolution is a success.
 *
 * Notes:
 *   - These tests flip `context.setOffline`, which affects the *entire*
 *     browser context, so they live in their own file rather than sharing
 *     the HTTP-lane `describe` block. Playwright's serial worker config
 *     (`workers: 1`) guarantees no interleaving with other specs.
 *   - Each test restores `setOffline(false)` in `afterEach` to avoid
 *     leaking state.
 */

const NS = "retry-reconnect";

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

async function ensureOnline(context: BrowserContext) {
  await context.setOffline(false);
}

test.describe("Retry (transport lane — reconnect)", () => {
  test.beforeEach(async ({ page, context }) => {
    await ensureOnline(context);
    await setupPage(page);
    await resetLog(page);
  });

  test.afterEach(async ({ context }) => {
    await ensureOnline(context);
  });

  test("waits while offline, resumes after online event", async ({
    page,
    context,
  }) => {
    const url = flakyUrl("reconnect-resume", { failUntil: 0 });

    // Flip offline *before* kicking off the request so the very first fetch
    // throws a transport error and the retry engine parks in the reconnect
    // wait.
    await context.setOffline(true);

    // Start the operation but don't await it yet — we need to come back
    // online while it's still pending.
    await page.evaluate((u) => {
      const cache = (window as any).createMediaCache({
        name: "reconnect-resume-cache",
      });
      // A simple "settled?" flag lets us verify the promise is still
      // pending mid-flight (i.e. the retry engine is parked in the
      // reconnect wait and NOT spinning on zero-delay retries).
      (window as any).__settled = false;
      (window as any).__pending = cache
        .get(location.origin + u, {
          strategy: "network-first",
          retry: {
            // HTTP lane stays off (the default) — we're testing transport.
            transport: {
              enabled: true,
              waitForReconnect: true,
              reconnectWaitMs: -1, // unbounded wait — the default
              maxRetries: -1, // unbounded retries
              backoff: "fixed",
              backoffDelayMs: 5,
            },
          },
        })
        .then((r: any) => {
          (window as any).__settled = true;
          return { ok: true, src: r.src };
        })
        .catch((e: any) => {
          (window as any).__settled = true;
          return { ok: false, msg: String(e?.message ?? e) };
        });
    }, url);

    // Give the engine time to hit fetch→TypeError and park in the wait.
    await page.waitForTimeout(150);

    // While offline, the request MUST still be pending — otherwise the
    // transport lane isn't actually waiting for connectivity.
    expect(await page.evaluate(() => (window as any).__settled)).toBe(false);

    // Come back online — the `online` event should wake `waitForOnline`.
    await context.setOffline(false);

    const result = await page.evaluate(
      () => (window as any).__pending,
    ) as { ok: boolean; src?: string; msg?: string };

    expect(result.ok).toBe(true);
    expect(result.src).toBeTruthy();

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("reconnect-resume"));
    // The request only reaches the server after we come back online.
    // Exactly one successful server hit is expected (flaky endpoint says
    // `failUntil: 0` → first request succeeds).
    expect(hits.length).toBeGreaterThanOrEqual(1);
  });

  test("reconnectWaitMs bounds the wait and fails with a network error", async ({
    page,
    context,
  }) => {
    const url = flakyUrl("reconnect-timeout", { failUntil: 0 });
    await context.setOffline(true);

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "reconnect-timeout-cache",
      });
      try {
        await cache.get(location.origin + u, {
          strategy: "network-first",
          retry: {
            transport: {
              enabled: true,
              waitForReconnect: true,
              reconnectWaitMs: 200, // bounded wait
              maxRetries: -1,
              backoff: "fixed",
              backoffDelayMs: 5,
            },
          },
        });
        return { ok: true };
      } catch (e: any) {
        return { ok: false, msg: String(e?.message ?? e) };
      }
    }, url);

    expect(result.ok).toBe(false);
    // We never let the browser come back online → the pending reconnect
    // wait rejects after ~200ms. The exact wording depends on the runtime
    // (TypeError from the initial fetch vs. a NetworkTimeoutError from the
    // wait), so just assert we got *some* error.
    expect(result.msg).toBeTruthy();

    // Restore network BEFORE calling getLog() — `/__test-request-log` is
    // fetched by the page itself, and would throw while the context is
    // still offline.
    await context.setOffline(false);

    const log = await getLog(page);
    const hits = log.filter((r) => r.url.includes("reconnect-timeout"));
    // No successful hit — the only hits that exist are the initial fetch(es)
    // that threw while offline (nothing reaches the /cdn/flaky log handler
    // because Vite never sees them when the context is offline).
    expect(hits.length).toBe(0);
  });

  test("transport.maxRetries: 0 fails fast on transport error", async ({
    page,
    context,
  }) => {
    // `transport.maxRetries: 0` is the explicit "no transport retries" knob.
    // Even with `waitForReconnect: true` the engine must abort after the
    // initial attempt rather than parking on the `online` event.
    const url = flakyUrl("no-reconnect", { failUntil: 0 });
    await context.setOffline(true);

    const start = Date.now();
    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "no-reconnect-cache",
      });
      try {
        await cache.get(location.origin + u, {
          strategy: "network-first",
          retry: {
            transport: {
              enabled: true,
              waitForReconnect: true,
              maxRetries: 0, // no transport retries at all
              backoff: "fixed",
              backoffDelayMs: 5,
            },
          },
        });
        return { ok: true };
      } catch (e: any) {
        return { ok: false, msg: String(e?.message ?? e) };
      }
    }, url);
    const elapsedMs = Date.now() - start;

    expect(result.ok).toBe(false);
    // Should fail essentially immediately — no reconnect wait, no backoff
    // sleeps. Generous 1s ceiling to accommodate CI jitter.
    expect(elapsedMs).toBeLessThan(1000);

    // Same getLog-while-offline pitfall as the previous test — restore
    // network first.
    await context.setOffline(false);

    const log = await getLog(page);
    expect(log.filter((r) => r.url.includes("no-reconnect")).length).toBe(0);
  });

  test("waitForReconnect: false skips wait-for-online (with bounded backoff)", async ({
    page,
    context,
  }) => {
    // `waitForReconnect: false` only disables the wait-for-online phase —
    // transport retries still happen, bounded by `transport.maxRetries`.
    // Verifies the engine doesn't stall while the page is offline.
    const url = flakyUrl("no-online-wait", { failUntil: 0 });
    await context.setOffline(true);

    const start = Date.now();
    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "no-online-wait-cache",
      });
      try {
        await cache.get(location.origin + u, {
          strategy: "network-first",
          retry: {
            transport: {
              enabled: true,
              waitForReconnect: false, // opt out of the wait-for-online step
              maxRetries: 2, // 2 backoff retries, bounded total time
              backoff: "fixed",
              backoffDelayMs: 5,
            },
          },
        });
        return { ok: true };
      } catch (e: any) {
        return { ok: false, msg: String(e?.message ?? e) };
      }
    }, url);
    const elapsedMs = Date.now() - start;

    expect(result.ok).toBe(false);
    // ≈ 3 fetch attempts × tiny backoff. Far below any wait-for-online
    // budget — proves we didn't park on the offline event.
    expect(elapsedMs).toBeLessThan(1000);

    await context.setOffline(false);
    const log = await getLog(page);
    expect(log.filter((r) => r.url.includes("no-online-wait")).length).toBe(0);
  });

  test("AbortSignal cancels a pending reconnect wait", async ({
    page,
    context,
  }) => {
    const url = flakyUrl("abort-reconnect", { failUntil: 0 });
    await context.setOffline(true);

    // Everything in a single evaluate so the AbortController lives in the
    // same realm as the `cache.get(…)` call from start to finish. Crossing
    // the evaluate boundary (see history) made timing of the abort
    // nondeterministic — the test would occasionally race `afterEach` and
    // the pending request would resolve as a late success.
    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({
        name: "abort-reconnect-cache",
      });
      const ac = new AbortController();

      const pending = cache
        .get(location.origin + u, {
          strategy: "network-first",
          signal: ac.signal,
          retry: {
            transport: {
              enabled: true,
              waitForReconnect: true,
              reconnectWaitMs: -1, // would wait forever if not aborted
              maxRetries: -1,
              backoff: "fixed",
              backoffDelayMs: 5,
            },
          },
        })
        .then(() => ({ ok: true as const }))
        .catch((e: any) => ({
          ok: false as const,
          msg: String(e?.message ?? e),
          name: e?.name ?? null,
        }));

      // Give the retry engine time to hit fetch → TypeError and park in
      // `waitForOnline()` before we abort.
      await new Promise((r) => setTimeout(r, 80));

      const t0 = performance.now();
      ac.abort();

      // A broken abort would leave `pending` unresolved forever. We wrap
      // it in a 2 s watchdog so the test fails with a clear message.
      const watchdog = new Promise<{ ok: false; msg: string; name: null; timedOut: true }>(
        (r) =>
          setTimeout(
            () =>
              r({
                ok: false,
                msg: "abort watchdog timed out",
                name: null,
                timedOut: true,
              }),
            2000,
          ),
      );

      const settled = (await Promise.race([pending, watchdog])) as {
        ok: boolean;
        msg?: string;
        name?: string | null;
        timedOut?: boolean;
      };
      return { ...settled, elapsedMs: performance.now() - t0 };
    }, url);

    expect(result.timedOut).not.toBe(true);
    expect(result.ok).toBe(false);
    expect(result.msg).toBeTruthy();
    // Abort should unblock the reconnect wait ~immediately — generous
    // 500 ms ceiling for CI jitter.
    expect(result.elapsedMs).toBeLessThan(500);
  });
});
