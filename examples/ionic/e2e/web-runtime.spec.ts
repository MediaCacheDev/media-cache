/**
 * Capacitor Web runtime — Playwright e2e.
 *
 * Drives the same `testRegistry` ops that Maestro drives on iOS / Android,
 * but in a real Chromium browser to exercise `MediaCacheWeb` (the
 * `Capacitor.getPlatform() === 'web'` branch of the plugin).
 *
 * Op-ids are reused as-is from `src/pages/TestRunnerPage.tsx` so the same
 * fixtures and assertions run on all three platforms. Each op writes its
 * structured result to `data-testid="result"` (used by Maestro) **and**
 * is returned from `window.__mctest.runAndWait(id)` (used by Playwright)
 * — same fn, two readers.
 *
 * The web build hits the deterministic test server on `http://localhost:4567`
 * (CORS open). No service-worker fetch interception is set up here — the
 * MediaCache JS engine fetches via `globalThis.fetch` and stores blobs in
 * Cache API / OPFS; that's the path under test.
 */
import { test, expect, type Page } from '@playwright/test';

type TestResult<TData = unknown> = {
  ok: boolean;
  data?: TData;
  error?: string;
  _opId: string;
  _seq: number;
};

declare global {
  interface Window {
    __mctest: {
      runAndWait: (id: string) => Promise<TestResult>;
      list: () => string[];
    };
  }
}

async function gotoApp(page: Page) {
  await page.goto('/');
  // The test runner page is the default route (App.tsx redirects '/' → '/test')
  // and `window.__mctest` is wired in App.tsx's useEffect once it mounts.
  // The cache is created asynchronously (`MediaCache.create({ ... })`); the
  // spinner is replaced by the real UI once `cacheId` is set, at which point
  // `__mctest` is already on the window.
  await expect(page.getByText('Test Runner')).toBeVisible({ timeout: 15_000 });
  // Belt-and-braces: wait for the registry to be exposed and populated.
  await page.waitForFunction(
    () => !!window.__mctest && window.__mctest.list().length > 0,
    null,
    { timeout: 10_000 },
  );
}

async function run(page: Page, opId: string): Promise<TestResult> {
  return page.evaluate(
    async (id: string) => window.__mctest.runAndWait(id),
    opId,
  );
}

test.describe('Capacitor Web — basic ops', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('get (miss) — first fetch is not from cache', async ({ page }) => {
    const r = await run(page, 'get-miss');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { fromCache: boolean }).fromCache).toBe(false);
  });

  test('get (hit) — second fetch is from cache', async ({ page }) => {
    const r = await run(page, 'get-hit');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { fromCache: boolean }).fromCache).toBe(true);
  });

  test('has — true after get, false after clear', async ({ page }) => {
    const tr = await run(page, 'has-true');
    expect(tr.ok, tr.error).toBe(true);

    const fr = await run(page, 'has-false');
    expect(fr.ok, fr.error).toBe(true);
  });

  test('invalidate removes a single entry', async ({ page }) => {
    const r = await run(page, 'invalidate');
    expect(r.ok, r.error).toBe(true);
  });

  test('clear removes all entries', async ({ page }) => {
    const r = await run(page, 'clear');
    expect(r.ok, r.error).toBe(true);
  });

  test('prefetch warms a batch — every URL becomes a cache hit', async ({ page }) => {
    const r = await run(page, 'prefetch-batch');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { has: boolean[]; fromCache: boolean };
    expect(d.has.every(Boolean)).toBe(true);
    expect(d.fromCache).toBe(true);
  });

  test('prefetch is idempotent over an already-fresh entry', async ({ page }) => {
    const r = await run(page, 'prefetch-idempotent');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { fromCache: boolean }).fromCache).toBe(true);
  });

  test('prefetch honors a per-item cacheKey', async ({ page }) => {
    const r = await run(page, 'prefetch-item-cachekey');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { underKey: boolean; underUrl: boolean };
    expect(d.underKey).toBe(true);
    expect(d.underUrl).toBe(false);
  });

  test('stats reports entryCount > 0 after a get', async ({ page }) => {
    const r = await run(page, 'stats');
    expect(r.ok, r.error).toBe(true);
  });

  test('metrics reports a request', async ({ page }) => {
    const r = await run(page, 'metrics');
    expect(r.ok, r.error).toBe(true);
  });

  test('list returns cached entries', async ({ page }) => {
    const r = await run(page, 'list');
    expect(r.ok, r.error).toBe(true);
  });

  test('events fire on download lifecycle', async ({ page }) => {
    const r = await run(page, 'events');
    expect(r.ok, r.error).toBe(true);
  });
});

test.describe('Capacitor Web — GetOptions', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('pinned: true survives explicit eviction', async ({ page }) => {
    const r = await run(page, 'getoptions-pinned-survives-eviction');
    expect(r.ok, r.error).toBe(true);
  });

  test('priority high → normal → low under maxConcurrentDownloads=1', async ({
    page,
  }) => {
    const r = await run(page, 'getoptions-priority-ordering');
    expect(r.ok, r.error).toBe(true);
  });
});

test.describe('Capacitor Web — Handle (cache.getLive)', () => {
  // Cross-platform parity for the unified Handle surface introduced
  // 2026-05-05 (PRE_RELEASE_AUDIT §P). Each op below is also exercised
  // on iOS Swift (`HandleTests.swift`), Android Kotlin
  // (`HandleE2ETest.kt`), and React Native (`cache-integration.test.ts`).
  // Web runs against the JS-core's `DownloadHandle` (delegated through
  // `MediaCacheWeb`); native platforms route through the SDK Handles.
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('await handle resolves to CachedMedia, .key matches at create time', async ({ page }) => {
    const r = await run(page, 'handle-await');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as {
      keyAtCreate: string;
      resolvedKey: string;
      hasSrc: boolean;
      status: string;
    };
    expect(d.keyAtCreate).toBeTruthy();
    expect(d.resolvedKey).toBe(d.keyAtCreate);
    expect(d.hasSrc).toBe(true);
    expect(d.status).toBe('cached');
  });

  test('handle.on(downloadProgress) is per-key and carries byte fields', async ({ page }) => {
    const r = await run(page, 'handle-on-progress');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { allKeysMatch: boolean };
    // Zero-event runs are tolerated on impossibly-fast loopback; what
    // we pin is "every event we DID get matches this key" (per-key
    // filter) and that the wire payload includes `bytesReceived` on
    // at least one event when any fired (the op encodes both into
    // `ok`).
    expect(d.allKeysMatch).toBe(true);
  });

  test('handle.once(downloadCompleted) resolves on terminal event', async ({ page }) => {
    const r = await run(page, 'handle-once-completed');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { completedKey: string; entryKey: string; completedType: string };
    expect(d.completedType).toBe('downloadCompleted');
    expect(d.completedKey).toBe(d.entryKey);
  });

  test('handle.cancel() is non-blocking and flips status synchronously', async ({ page }) => {
    const r = await run(page, 'handle-cancel-flips-state');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { initialStatus: string; afterStatus: string };
    expect(d.initialStatus).toBe('loading');
    // Either `cancelled` (race won) or `cached` (download beat the
    // cancel call on fast loopback). Both are valid — what we're
    // asserting is that cancel() updates synchronous state.
    expect(['cancelled', 'cached']).toContain(d.afterStatus);
  });

  test('handle.setPriority accepts every priority literal without throwing', async ({ page }) => {
    const r = await run(page, 'handle-set-priority');
    expect(r.ok, r.error).toBe(true);
  });

  test('handle.on throttle: every:200 ms is respected between deliveries', async ({ page }) => {
    const r = await run(page, 'handle-throttle-every');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { allGapsRespectThrottle: boolean };
    expect(d.allGapsRespectThrottle).toBe(true);
  });

  test('handle.onChange fires for loading → cached transitions', async ({ page }) => {
    const r = await run(page, 'handle-onchange-fires');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { sawLoading: boolean; sawCached: boolean };
    expect(d.sawLoading).toBe(true);
    expect(d.sawCached).toBe(true);
  });

  test('handle.on cadence: fine everyMs retunes the producer', async ({ page }) => {
    // Real web coverage now that `MediaCacheWeb.setProgressCadence` forwards
    // the resolved interval into the JS core emitter — a fine `everyMs`
    // sibling retunes the JS download producer and the raw sibling sees the
    // extra ticks, exactly as the native `setProgressCadence` bridge does on
    // iOS / Android (driven under Maestro).
    const r = await run(page, 'handle-cadence-retune');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { retuned?: number; baseline?: number; relaxed?: number };
    expect(d.retuned!).toBeGreaterThan(d.baseline!);
    expect(d.relaxed!).toBeLessThan(d.retuned!);
  });
});

test.describe('Capacitor Web — index persistence & coherence', () => {
  // Same op-ids Maestro drives natively (89/90-index-*.yaml). On web the two
  // "realms" are two JS-core instances over one IndexedDB-backed granular
  // index (derived via `createIndexAdapter()`), so through-writes, explicit
  // `flushIndex()`, and read-through coherence are all real here too.
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('through-mode + flushIndex durable before shutdown', async ({ page }) => {
    const r = await run(page, 'index-flush-through');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { miss: boolean; visible: boolean };
    expect(d.miss).toBe(true);
    expect(d.visible).toBe(true);
  });

  test('readThrough sees cross-realm create + delete', async ({ page }) => {
    const r = await run(page, 'index-coherence-readthrough');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as {
      before: boolean;
      afterCreate: boolean;
      afterDelete: boolean;
    };
    expect(d.before).toBe(false);
    expect(d.afterCreate).toBe(true);
    expect(d.afterDelete).toBe(false);
  });
});

test.describe('Capacitor Web — registry sanity', () => {
  test('exposes a non-empty op list', async ({ page }) => {
    await gotoApp(page);
    const ids = await page.evaluate(() => window.__mctest.list());
    expect(ids.length).toBeGreaterThan(10);
    expect(ids).toContain('get-miss');
    expect(ids).toContain('get-hit');
  });

  test('unknown op returns ok:false with descriptive error', async ({
    page,
  }) => {
    await gotoApp(page);
    const r = await run(page, 'this-op-does-not-exist');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unknown op/);
  });
});
