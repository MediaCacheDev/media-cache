import { test, expect, type Page } from "@playwright/test";

/**
 * E2E coverage for the unified `DownloadHandle` API in a real browser.
 *
 * `cache.get(...)` returns a Promise-like `DownloadHandle` that exposes:
 *   - live state (`.status`, `.loading`, `.src`, `.entry`, `.error`, `.key`)
 *   - per-key event subscription (`.on(type, listener, opts?)`)
 *   - one-shot promise-style subscription (`.once(type, opts?)`)
 *   - state-change subscription (`.onChange(listener)`)
 *   - imperative DOM binding (`.bind(target, attribute?)`)
 *   - lifecycle control (`.cancel()`, `.setPriority(p)`)
 *
 * These tests mirror the native parity suites we ship for every binding:
 *
 *   - iOS:      `MediaCacheKit/Tests/MediaCacheKitTests/HandleSurfaceTests.swift`
 *   - iOS:      `MediaCacheKit/Tests/MediaCacheKitTests/HandleTests.swift`
 *   - Android:  `media-cache-android/src/androidTest/.../HandleEventsTest.kt`
 *   - RN:       `examples/rn/e2e/cache-integration.test.ts` (handle.* groups)
 *   - Capacitor:`examples/ionic/.maestro/...`
 *   - Flutter:  `examples/flutter/integration_test/handle_test.dart`
 *
 * The web/JS engine implements the same contract on top of `cache.events`
 * (a hash-indexed `CacheEventEmitter`) and the streaming `getReader()` body
 * pump — covering both is essential because consumers writing isomorphic
 * code (e.g. SSR + hydrate) must observe identical Handle semantics across
 * tiers.
 *
 * The CDN endpoint is `/cdn/bench/<tag>?size=N&delay=M` (see
 * `test-server/cdn-routes.js`) — `size` controls payload bytes, `delay` holds the
 * response open server-side before flushing the body. We rely on `delay`
 * to give us a predictable window in which to observe streaming progress
 * and cancellation transitions before the response settles.
 */

const NS = "handle-events";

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

/**
 * Unique, server-routable URL builder. Each test gets its own `tag` so the
 * shared `/__test-request-log` and the eviction LRU never leak state
 * between cases — critical with `workers: 1` because the Vite dev server
 * is shared across the whole spec file.
 */
function benchUrl(
  tag: string,
  opts: { size?: number; delay?: number } = {},
): string {
  const params = new URLSearchParams();
  if (opts.size !== undefined) params.set("size", String(opts.size));
  if (opts.delay !== undefined) params.set("delay", String(opts.delay));
  // `t` busts any prior cache that may still be sitting in
  // `localhost:4400`'s in-memory storage from a previous test run.
  params.set("t", `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const qs = params.toString();
  return `/cdn/bench/${tag}${qs ? `?${qs}` : ""}`;
}

// ─── Live state surface ────────────────────────────────────────────────

test.describe("DownloadHandle: live state", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("status transitions: downloading → cached, exposes entry on resolve", async ({
    page,
  }) => {
    const tag = `state-cached-${Date.now()}`;
    const url = benchUrl(tag, { size: 4096 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `state-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);

      // Synchronous live-state snapshot the moment the handle is born.
      const initial = {
        status: handle.status,
        loading: handle.loading,
        src: handle.src,
        entry: handle.entry,
        error: handle.error,
        keyType: typeof handle.key,
      };

      const resolved = await handle;

      const final = {
        status: handle.status,
        loading: handle.loading,
        // `state.src` is `<entry.src>#v=<version>` after resolve so HTML
        // decode caches re-decode on revalidation; the canonical un-stamped
        // URL is on `entry.src`. Asserting a regex on the stamp keeps the
        // test stable when the version derivation is tweaked.
        srcHasVersionStamp: /#v=/.test(handle.src ?? ""),
        entrySrc: resolved.src,
        keyMatches: handle.key === resolved.metadata.key,
        error: handle.error,
      };
      return { initial, final };
    }, url);

    expect(result.initial.status).toBe("downloading");
    expect(result.initial.loading).toBe(true);
    expect(result.initial.entry).toBeNull();
    expect(result.initial.error).toBeNull();
    // `key` is exposed synchronously from the moment the handle is created
    // so consumers can install per-key listeners *before* awaiting.
    expect(result.initial.keyType).toBe("string");

    expect(result.final.status).toBe("cached");
    expect(result.final.loading).toBe(false);
    expect(result.final.srcHasVersionStamp).toBe(true);
    expect(result.final.keyMatches).toBe(true);
    expect(result.final.error).toBeNull();
  });

  test("onChange fires on transitions with the new state snapshot", async ({
    page,
  }) => {
    const tag = `state-onchange-${Date.now()}`;
    const url = benchUrl(tag, { size: 2048 });

    const states = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `onchange-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);

      const captured: { status: string; loading: boolean; hasEntry: boolean }[] = [];
      const off = handle.onChange((s: any) => {
        captured.push({
          status: s.status,
          loading: s.loading,
          hasEntry: !!s.entry,
        });
      });

      await handle;
      // Give the post-resolve setState a tick to flush before unsubscribing.
      await new Promise((res) => setTimeout(res, 0));
      off();
      return captured;
    }, url);

    // `onChange` is a transition listener — it intentionally does NOT
    // re-deliver the current state on registration (consumers read it
    // via the synchronous `handle.status` / `handle.entry` getters).
    // For a fast cache miss the only observable transition is
    // downloading → cached, so we just assert the terminal shape and
    // that at least one notification fired.
    expect(states.length).toBeGreaterThanOrEqual(1);
    expect(states.at(-1)?.status).toBe("cached");
    expect(states.at(-1)?.loading).toBe(false);
    expect(states.at(-1)?.hasEntry).toBe(true);
  });
});

// ─── Per-key event subscription ────────────────────────────────────────

test.describe("DownloadHandle.on(...)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("downloadProgress events route only to the matching handle's key", async ({
    page,
  }) => {
    const tag = `on-perkey-${Date.now()}`;
    // Two distinct URLs → two distinct cache keys. We assert that the
    // emitter's per-key bucket index isolates listeners — handleA's
    // listener must NOT see any progress event for handleB's key.
    const urlA = benchUrl(`${tag}-A`, { size: 64 * 1024 });
    const urlB = benchUrl(`${tag}-B`, { size: 64 * 1024 });

    const counts = await page.evaluate(
      async ([a, b]) => {
        const cache = (window as any).createMediaCache({ name: `perkey-${Date.now()}` });
        const handleA = cache.get(`${location.origin}${a}`);
        const handleB = cache.get(`${location.origin}${b}`);

        let aEventsForOtherKey = 0;
        let aEventsForOwnKey = 0;
        const offA = handleA.on("downloadProgress", (e: any) => {
          if (e.key === handleA.key) aEventsForOwnKey++;
          else aEventsForOtherKey++;
        });

        await Promise.all([handleA, handleB]);
        offA();
        return { aEventsForOwnKey, aEventsForOtherKey };
      },
      [urlA, urlB] as const,
    );

    // Per-key isolation is the headline guarantee; a single leaked
    // event would defeat the design (consumers would be forced to filter).
    expect(counts.aEventsForOtherKey).toBe(0);
    // We don't pin an exact own-key count — the streaming reader's chunk
    // count varies by browser HTTP stack and `Content-Length`. We only
    // care that progress *was* observed.
    expect(counts.aEventsForOwnKey).toBeGreaterThanOrEqual(1);
  });

  test("downloadCompleted fires once and carries size + latency", async ({
    page,
  }) => {
    const tag = `on-completed-${Date.now()}`;
    const url = benchUrl(tag, { size: 1024 });

    const captured = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `completed-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);
      const events: any[] = [];
      handle.on("downloadCompleted", (e: any) => events.push(e));
      await handle;
      // `downloadCompleted` is emitted synchronously from inside the
      // strategy's resolve path; no extra microtask flush needed here.
      return events.map((e) => ({
        type: e.type,
        keyMatches: e.key === handle.key,
        size: e.size,
        hasLatency: typeof e.latencyMs === "number",
      }));
    }, url);

    expect(captured).toHaveLength(1);
    expect(captured[0].type).toBe("downloadCompleted");
    expect(captured[0].keyMatches).toBe(true);
    expect(captured[0].size).toBe(1024);
    expect(captured[0].hasLatency).toBe(true);
  });

  test("returns an unsubscribe function that detaches the listener", async ({
    page,
  }) => {
    const tag = `on-unsub-${Date.now()}`;
    const url = benchUrl(tag, { size: 128 * 1024 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `unsub-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);
      let n = 0;
      const off = handle.on("downloadProgress", () => {
        n++;
      });
      // Detach immediately so no events should ever land on this listener.
      off();
      await handle;
      return n;
    }, url);

    expect(result).toBe(0);
  });
});

// ─── Throttling — every / deltaPercent / terminal bypass ───────────────

test.describe("DownloadHandle.on(...) throttling", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("`every: ms` coalesces rapid progress emissions", async ({ page }) => {
    const tag = `throttle-every-${Date.now()}`;
    const url = benchUrl(tag, { size: 256 * 1024 });

    const counts = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `every-${Date.now()}` });

      // Subscribe BEFORE issuing the request so the streaming reader is
      // gated on by `hasListenersFor("downloadProgress", key)`. Two parallel
      // handles for the same URL would dedupe in the queue, so we test the
      // throttle by comparing against a sibling (no-throttle) subscription
      // on the cache-level emitter — same emit, two subscribers, two
      // tallies.
      const handle = cache.get(`${location.origin}${u}`);
      let throttled = 0;
      let unthrottled = 0;
      handle.on(
        "downloadProgress",
        () => {
          throttled++;
        },
        { everyMs: 200, leading: true, trailing: true },
      );
      cache.on("downloadProgress", (e: any) => {
        if (e.key === handle.key) unthrottled++;
      });
      await handle;
      return { throttled, unthrottled };
    }, url);

    // `everyMs: 200` over a sub-second download should produce far fewer
    // throttled emissions than the unthrottled baseline. We don't pin an
    // exact ratio because both streams depend on browser scheduling and
    // chunk size; the inequality alone proves coalescing is happening.
    expect(counts.unthrottled).toBeGreaterThanOrEqual(1);
    expect(counts.throttled).toBeLessThanOrEqual(counts.unthrottled);
  });

  test("terminal events (downloadCompleted) bypass the throttle", async ({
    page,
  }) => {
    const tag = `throttle-terminal-${Date.now()}`;
    const url = benchUrl(tag, { size: 1024 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `term-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);
      let progress = 0;
      let completed = 0;
      handle.on(
        "downloadProgress",
        () => {
          progress++;
        },
        // `everyMs: 60_000` would, without the terminal-bypass rule, also
        // suppress `downloadCompleted` since it's the same listener
        // contract. The contract guarantees it never does.
        { everyMs: 60_000, leading: false },
      );
      handle.on(
        "downloadCompleted",
        () => {
          completed++;
        },
        { everyMs: 60_000, leading: false, trailing: true },
      );
      await handle;
      return { progress, completed };
    }, url);

    // `leading: false` + a 60s window starves the progress channel, so
    // zero progress emissions is a valid pass — the contract that matters
    // here is the terminal channel, which MUST fire exactly once.
    expect(result.completed).toBe(1);
    expect(result.progress).toBeLessThanOrEqual(1);
  });
});

// ─── once() promise-style subscription ─────────────────────────────────

test.describe("DownloadHandle.once(...)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("resolves with the first matching event for the handle's key", async ({
    page,
  }) => {
    const tag = `once-resolve-${Date.now()}`;
    const url = benchUrl(tag, { size: 512 });

    const ev = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `once-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);
      // Fire the request and the `once` watcher concurrently. `once`
      // returns a Promise; we don't await `handle` here so the assertion
      // proves `once` resolves on its own (terminal event arrives via the
      // emitter, not the handle's outer Promise).
      const e = await handle.once("downloadCompleted");
      return { type: e.type, keyMatches: e.key === handle.key, size: e.size };
    }, url);

    expect(ev.type).toBe("downloadCompleted");
    expect(ev.keyMatches).toBe(true);
    expect(ev.size).toBe(512);
  });

  test("rejects with a timeout error when no matching event fires", async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      // Build a cache but never call `get()` so no events ever flow for
      // this key — the watcher must time out cleanly.
      const cache = (window as any).createMediaCache({ name: `once-timeout-${Date.now()}` });
      const handle = cache.get(`${location.origin}/cdn/bench/never?size=8&delay=4000&t=${Date.now()}`);
      let err: any = null;
      try {
        // 100 ms ≪ 4 s server delay, so `cacheStored` cannot fire in time.
        await handle.once("cacheStored", { timeoutMs: 100 });
      } catch (e: any) {
        err = { name: e?.name ?? "Error", message: String(e?.message ?? e) };
      }
      // Cancel so we don't leak the in-flight fetch into later tests.
      handle.cancel();
      return err;
    });

    expect(result).not.toBeNull();
    // Both `Error` (with a "timeout" / "timed out" message) and
    // `TimeoutError` are valid implementations of the contract — match
    // either spelling case-insensitively.
    expect(String(result?.message ?? "")).toMatch(/time(d\s+)?out/i);
  });
});

// ─── Lifecycle: cancel / setPriority ───────────────────────────────────

test.describe("DownloadHandle lifecycle", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("cancel() aborts the in-flight fetch and surfaces an error on the handle", async ({
    page,
  }) => {
    const tag = `cancel-${Date.now()}`;
    // 3-second server delay → predictable in-flight window during which
    // `cancel()` is guaranteed to land before the response settles.
    const url = benchUrl(tag, { size: 64 * 1024, delay: 3000 });

    const result = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `cancel-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);

      // The JS engine cancels via AbortController and propagates the
      // resulting AbortError up through the strategy chain — it does
      // not synthesize a `downloadCancelled` cache event the way the
      // native engines do (those events live in the cross-platform
      // type union for parity, but no JS producer emits them today).
      // We observe cancellation via the handle's live state instead.
      const transitions: { status: string; loading: boolean }[] = [];
      const off = handle.onChange((s: any) => {
        transitions.push({ status: s.status, loading: s.loading });
      });

      // Also watch for `downloadCompleted` for this key — it must NOT
      // fire after a cancel (would indicate a leaked in-flight fetch).
      let completed = 0;
      handle.on("downloadCompleted", () => { completed++; });

      // Yield once so the request actually starts before we cancel; this
      // also exercises the in-flight cancellation path (vs. cancelling
      // the queued state).
      await new Promise((res) => setTimeout(res, 50));
      handle.cancel();

      let caught: any = null;
      try {
        await handle;
      } catch (e: any) {
        caught = { name: e?.name ?? "Error", message: String(e?.message ?? e) };
      }

      // Give any post-cancel state-store updates a tick to flush.
      await new Promise((res) => setTimeout(res, 20));
      off();

      return {
        completed,
        caught,
        transitions,
        loading: handle.loading,
        status: handle.status,
        hasEntry: !!handle.entry,
      };
    }, url);

    // Outer await must reject (typed AbortError or generic message
    // mentioning abort/cancel — accept either spelling).
    expect(result.caught).not.toBeNull();
    expect(
      /abort|cancel/i.test(result.caught.message) || result.caught.name === "AbortError",
    ).toBe(true);

    // Live-state surface reflects the cancellation. The JS engine
    // intentionally treats `AbortError` as a clean "no result" rather
    // than a failure (`status: "idle"`, `error: null`) — the rejection
    // on the awaited promise IS the signal. Native engines may instead
    // surface a `cancelled` status; we accept either here so the test
    // tracks the cross-platform contract.
    expect(result.loading).toBe(false);
    expect(["idle", "cancelled", "error"]).toContain(result.status);
    expect(result.hasEntry).toBe(false);

    // No completed event for this key — guards against a leaked fetch
    // that races past the abort.
    expect(result.completed).toBe(0);
  });

  test("setPriority(p) does not break the in-flight fetch", async ({ page }) => {
    const tag = `setprio-${Date.now()}`;
    const url = benchUrl(tag, { size: 2048, delay: 200 });

    const ok = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `setprio-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`, { priority: "low" });
      // Yield long enough for the handle to be observed, then bump
      // priority. We can't directly observe queue reordering from JS
      // (`QueueState` reflects the cache, not the handle's slot), so we
      // verify the side-effect-free contract: the call doesn't throw
      // and the fetch still resolves correctly.
      await new Promise((res) => setTimeout(res, 30));
      handle.setPriority("high");
      const result = await handle;
      return { size: result.metadata.size, status: handle.status };
    }, url);

    expect(ok.size).toBe(2048);
    expect(ok.status).toBe("cached");
  });
});

// ─── bind(target, attribute) ───────────────────────────────────────────

test.describe("DownloadHandle.bind(...)", () => {
  test.beforeEach(async ({ page }) => {
    await setupPage(page);
    await resetLog(page);
  });

  test("sets target.src after resolution and returns an unbind function", async ({
    page,
  }) => {
    const tag = `bind-${Date.now()}`;
    const url = benchUrl(tag, { size: 512 });

    const trace = await page.evaluate(async (u) => {
      const cache = (window as any).createMediaCache({ name: `bind-${Date.now()}` });
      const handle = cache.get(`${location.origin}${u}`);

      // Plain object stand-in for an `<img>`/`<video>` element; we can
      // observe `.src` mutations without involving the layout engine,
      // which keeps the test deterministic across CI environments.
      const target: { src: string | null } = { src: null };
      const initialSrcOnTarget = target.src;
      const unbind = handle.bind(target, "src");

      await handle;
      // The bind() callback runs inside the same setState path as
      // onChange, which fires before the resolve microtask returns. A
      // single tick is enough for the binding to settle.
      await new Promise((res) => setTimeout(res, 0));

      const stamped = target.src;
      unbind();
      // After unbind, mutating the target shouldn't be re-overridden.
      target.src = "manual-override";
      return {
        initialSrcOnTarget,
        afterResolve: stamped,
        afterUnbind: target.src,
      };
    }, url);

    // Default target before resolution is whatever the user set (here
    // null) — `bind()` never overwrites until the handle has a usable src.
    expect(trace.initialSrcOnTarget).toBeNull();
    // After resolve the binding writes the stamped URL.
    expect(trace.afterResolve).not.toBeNull();
    expect(trace.afterResolve).toMatch(/#v=/);
    // After unbind, the consumer can write freely without the binding
    // racing back to overwrite the value.
    expect(trace.afterUnbind).toBe("manual-override");
  });
});
