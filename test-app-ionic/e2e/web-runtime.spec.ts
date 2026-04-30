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
