/**
 * RN Web runtime — Playwright e2e.
 *
 * Drives the same `testRegistry` op table that Detox drives on iOS /
 * Android, but in a real Chromium browser to exercise:
 *
 *  - The web build of `media-cache-react-native` (resolved via the
 *    package's `"browser"` → `src/index.web.ts` field), so
 *    `createNativeBackend` is replaced by a throwing stub and never
 *    reached on web.
 *  - `react-native-web`'s `Platform.OS === 'web'` branch, which the
 *    factory-function `createReactNativeCache({ backends: { web: ...
 *    } })` config picks at runtime.
 *  - `media-cache`'s JS engine + `CacheApiStorageAdapter` against the
 *    deterministic test HTTP server on `:4567`.
 *
 * Op-ids are reused as-is from `src/screens/TestRunnerScreen.tsx` so
 * the same fixtures and assertions run on Detox (ios/android) and
 * Playwright (web). Each op writes its structured result to the
 * `testID="result"` Text element (used by Detox) **and** is returned
 * from `window.__mctest.runAndWait(id)` (used by Playwright).
 *
 * The web entry-point wires `window.__mctest = testRegistry` in
 * `App.tsx` whenever `Platform.OS === 'web'`, so Playwright can call
 * `runAndWait(id)` directly without scraping the DOM.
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
  // Capture page-side diagnostics so a failed `waitForFunction` produces
  // an actionable error instead of a stack trace pointing back at the
  // wait line. Surfaces console errors / unhandled rejections / what
  // `window.__mctest` actually looks like / what the page is showing.
  const consoleLog: string[] = [];
  page.on('console', (msg) => {
    const t = msg.type();
    if (t === 'error' || t === 'warning') {
      consoleLog.push(`[${t}] ${msg.text()}`);
    }
  });
  page.on('pageerror', (err) => {
    consoleLog.push(`[pageerror] ${err.message}`);
  });
  page.on('requestfailed', (req) => {
    consoleLog.push(`[requestfailed] ${req.url()} (${req.failure()?.errorText})`);
  });

  await page.goto('/');
  // Wait for the registry to be populated by TestRunnerScreen mounting
  // (which calls `setOpProvider` and `setResultWriter`). The cache is
  // built async in App.tsx via createReactNativeCache, so first paint
  // may show the spinner; we poll the registry instead of any
  // particular text label so the wait survives copy changes.
  try {
    await page.waitForFunction(
      () => !!window.__mctest && window.__mctest.list().length > 0,
      null,
      { timeout: 20_000 },
    );
  } catch {
    const diag = await page.evaluate(() => {
      const w = window as unknown as {
        __mctest?: { list?: () => string[] };
      };
      return {
        url: window.location.href,
        hasMctest: typeof w.__mctest !== 'undefined',
        opCount: w.__mctest?.list ? w.__mctest.list().length : null,
        bodyText: document.body.innerText.slice(0, 600),
        title: document.title,
      };
    });
    throw new Error(
      `gotoApp: registry never populated within 20s.\n` +
        `--- page state ---\n${JSON.stringify(diag, null, 2)}\n` +
        `--- console (${consoleLog.length} entries) ---\n${consoleLog.join('\n')}`,
    );
  }
}

async function run(page: Page, opId: string): Promise<TestResult> {
  return page.evaluate(
    async (id: string) => window.__mctest.runAndWait(id),
    opId,
  );
}

test.describe('RN Web — basic ops', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('get (miss) — first fetch is not from cache', async ({ page }) => {
    const r = await run(page, 'get-miss');
    expect(r.ok, r.error).toBe(true);
  });

  test('get (hit) — second fetch is from cache', async ({ page }) => {
    const r = await run(page, 'get-hit');
    expect(r.ok, r.error).toBe(true);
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

test.describe('RN Web — GetOptions', () => {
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

test.describe('RN Web — video playback', () => {
  // Real MSE decode of the web `<StreamingVideo>`/`<CachedVideo>` build against
  // the :4567 media fixtures. Same op-ids Detox drives on native. Decode +
  // priming needs a bigger budget than the byte-level ops above.
  test.beforeEach(async ({ page }) => {
    test.slow();
    await gotoApp(page);
  });

  test('V1.1 cold progressive stream decodes; ranges grow from 0', async ({
    page,
  }) => {
    const r = await run(page, 'video-stream-cold');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { maxTime: number; rangeCount: number };
    expect(d.maxTime).toBeGreaterThanOrEqual(2);
    expect(d.rangeCount).toBeGreaterThan(0);
  });

  test('V1.2 warm replay serves from cache with 0 media requests', async ({
    page,
  }) => {
    const r = await run(page, 'video-stream-warm');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { mediaRequests: number }).mediaRequests).toBe(0);
  });

  // V7.7 — dual-core parity: the JS core (this web run) must satisfy the exact
  // same cacheProgress push invariants the native C++ run asserts in
  // test-app-rn/e2e/cache-integration.test.ts. Same op id, identical verdict
  // shape → one push contract across both cores.
  test('V7.7 cacheProgress push parity (web JS core)', async ({ page }) => {
    const r = await run(page, 'video-cache-progress-parity');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as {
      pushCount: number;
      monotonic: boolean;
      percentInRange: boolean;
      firstStart: number;
    };
    expect(d.pushCount).toBeGreaterThan(0);
    expect(d.monotonic).toBe(true);
    expect(d.percentInRange).toBe(true);
    expect(d.firstStart).toBe(0);
  });

  test('V1.4 non-faststart (moov-last) MP4 decodes', async ({ page }) => {
    const r = await run(page, 'video-stream-slowstart');
    expect(r.ok, r.error).toBe(true);
  });

  test('V1.6 WebM (VP9) decodes on Chromium', async ({ page }) => {
    const r = await run(page, 'video-stream-webm');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { decoded: boolean }).decoded).toBe(true);
  });

  test('V2.1 download-then-play: full entry, 0 reqs during play', async ({
    page,
  }) => {
    const r = await run(page, 'video-download-then-play');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { has: boolean }).has).toBe(true);
  });
});

test.describe('RN Web — registry sanity', () => {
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

  test('factory-backend resolution: web factory was invoked (native untouched)', async ({
    page,
  }) => {
    // `createReactNativeCache` is configured in App.tsx with three
    // factories (ios/android/web). On web only the `web:` factory
    // runs — that means `createNativeBackend` (whose web entry stub
    // throws on first call) is *never* called. We can't `await
    // import('media-cache-react-native')` from the page (bare
    // specifiers don't resolve at runtime without an import map), so
    // we observe the contract indirectly: if the native factory had
    // run, App.tsx would have thrown during boot and `gotoApp` would
    // never see `__mctest`. Reaching this point with a fully-wired
    // registry is itself proof the web factory ran.
    await gotoApp(page);
    const ids = await page.evaluate(() => window.__mctest.list());
    expect(ids.length).toBeGreaterThan(10);
  });
});
