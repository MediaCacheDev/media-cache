/**
 * RN Web runtime - Playwright e2e.
 *
 * Drives the same `testRegistry` op table that Detox drives on iOS /
 * Android, but in a real Chromium browser to exercise:
 *
 *  - The web build of `media-cache-react-native` (resolved via the
 *    package's `"browser"` → `src/index.web.ts` field), so
 *    `NativeMediaCache.create` is replaced by a throwing stub and never
 *    reached on web.
 *  - `react-native-web`'s `Platform.OS === 'web'` branch, which
 *    `MediaCache.create({ ios, android, web })` picks at runtime.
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
  // built async in App.tsx via MediaCache.create, so first paint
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

/**
 * Assert an op succeeded, printing the whole result on failure.
 *
 * `expect(r.ok, r.error).toBe(true)` reduces every failure to
 * "expected true, received false" - the op's own `error` string and the
 * `data` it collected (which is where the actual diagnosis lives) never
 * reach the report. Matching against the object surfaces both.
 */
function expectOk(r: TestResult): void {
  if (r.ok) return;
  throw new Error(
    `op "${r._opId}" returned ok:false\n` +
      `  error: ${r.error ?? '(none reported)'}\n` +
      `  data:  ${JSON.stringify(r.data ?? null)}`,
  );
}

test.describe('RN Web - basic ops', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('get (miss) - first fetch is not from cache', async ({ page }) => {
    const r = await run(page, 'get-miss');
    expectOk(r);
  });

  test('get (hit) - second fetch is from cache', async ({ page }) => {
    const r = await run(page, 'get-hit');
    expectOk(r);
  });

  test('has - true after get, false after clear', async ({ page }) => {
    const tr = await run(page, 'has-true');
    expectOk(tr);

    const fr = await run(page, 'has-false');
    expectOk(fr);
  });

  test('invalidate removes a single entry', async ({ page }) => {
    const r = await run(page, 'invalidate');
    expectOk(r);
  });

  test('clear removes all entries', async ({ page }) => {
    const r = await run(page, 'clear');
    expectOk(r);
  });

  test('prefetch warms a batch - every URL becomes a cache hit', async ({ page }) => {
    const r = await run(page, 'prefetch-batch');
    expectOk(r);
    const d = r.data as { has: boolean[]; fromCache: boolean };
    expect(d.has.every(Boolean)).toBe(true);
    expect(d.fromCache).toBe(true);
  });

  test('prefetch is idempotent over an already-fresh entry', async ({ page }) => {
    const r = await run(page, 'prefetch-idempotent');
    expectOk(r);
    expect((r.data as { fromCache: boolean }).fromCache).toBe(true);
  });

  test('prefetch honors a per-item cacheKey', async ({ page }) => {
    const r = await run(page, 'prefetch-item-cachekey');
    expectOk(r);
    const d = r.data as { underKey: boolean; underUrl: boolean };
    expect(d.underKey).toBe(true);
    expect(d.underUrl).toBe(false);
  });

  test('stats reports entryCount > 0 after a get', async ({ page }) => {
    const r = await run(page, 'stats');
    expectOk(r);
  });

  test('metrics reports a request', async ({ page }) => {
    const r = await run(page, 'metrics');
    expectOk(r);
  });

  test('list returns cached entries', async ({ page }) => {
    const r = await run(page, 'list');
    expectOk(r);
  });

  test('events fire on download lifecycle', async ({ page }) => {
    const r = await run(page, 'events');
    expectOk(r);
  });
});

test.describe('RN Web - GetOptions', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('pinned: true survives explicit eviction', async ({ page }) => {
    const r = await run(page, 'getoptions-pinned-survives-eviction');
    expectOk(r);
  });

  test('priority high → normal → low under maxConcurrentDownloads=1', async ({
    page,
  }) => {
    const r = await run(page, 'getoptions-priority-ordering');
    expectOk(r);
  });
});

test.describe('RN Web - video playback', () => {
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
    expectOk(r);
    const d = r.data as { maxTime: number; rangeCount: number };
    expect(d.maxTime).toBeGreaterThanOrEqual(2);
    expect(d.rangeCount).toBeGreaterThan(0);
  });

  test('V1.2 warm replay serves from cache with 0 media requests', async ({
    page,
  }) => {
    const r = await run(page, 'video-stream-warm');
    expectOk(r);
    expect((r.data as { mediaRequests: number }).mediaRequests).toBe(0);
  });

  // V7.7 - dual-core parity: the JS core (this web run) must satisfy the exact
  // same cacheProgress push invariants the native C++ run asserts in
  // test-app-rn/e2e/cache-integration.test.ts. Same op id, identical verdict
  // shape → one push contract across both cores.
  test('V7.7 cacheProgress push parity (web JS core)', async ({ page }) => {
    const r = await run(page, 'video-cache-progress-parity');
    expectOk(r);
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
    expectOk(r);
  });

  test('V1.6 WebM (VP9) decodes on Chromium', async ({ page }) => {
    const r = await run(page, 'video-stream-webm');
    expectOk(r);
    expect((r.data as { decoded: boolean }).decoded).toBe(true);
  });

  // Was `test.fixme` while the awaited `CachedMedia.src` was the cache key on
  // web: this op passes a custom `cacheKey` ("v-dl"), so the element got "v-dl"
  // as its source and never decoded. Ops that omit `cacheKey` hid it, the key
  // being the URL there. The handle now hands its resolved blob URL to the
  // awaiter too - docs/rn-web-e2e-findings.md §3.
  test(
    'V2.1 download-then-play: full entry, 0 reqs during play',
    async ({ page }) => {
      const r = await run(page, 'video-download-then-play');
      expectOk(r);
      expect((r.data as { has: boolean }).has).toBe(true);
    },
  );
});

/**
 * Ops whose verdict is computed entirely inside the op body - the assertion
 * here is just "it returned ok", exactly as Detox drives them on native.
 *
 * Every one of these goes through `MediaCache.create`, so these are the
 * same op bodies iOS and Android run; none of them is web-specific. Driven
 * from a table so the list stays readable while each op still reports as its
 * own test.
 */
const PORTABLE_OPS: ReadonlyArray<{
  group: string;
  slow?: boolean;
  ids: readonly string[];
}> = [
  {
    group: 'cache surface',
    ids: [
      'get-entry',
      'network-only',
      'network-only-body',
      'cache-only',
      'cache-key',
      'sync',
      'eviction',
      'default-strategy',
      'invalidate-by-tag',
      'pin-unpin',
    ],
  },
  {
    group: 'strategies and TTL',
    ids: [
      'ttl-expire',
      'network-first',
      'network-first-fallback-after',
      'ttl-max-age',
      'ttl-no-store',
      'ttl-immutable',
      'ttl-override',
    ],
  },
  {
    group: 'stale-while-revalidate',
    ids: [
      'swr',
      'swr-fresh-no-network',
      'swr-stale-revalidate-304',
      'swr-stale-revalidate-200',
      'swr-too-stale',
      'swr-store-revalidation',
      'usecachedmedia-revalidation',
    ],
  },
  {
    group: 'conditional requests',
    ids: ['etag-stored', 'etag-304', 'etag-update'],
  },
  {
    group: 'explicit revalidation',
    ids: [
      'revalidate-304',
      'revalidate-200',
      'revalidate-force',
      'revalidate-unknown',
      'revalidate-handle',
      'invalidate-soft',
    ],
  },
  {
    group: 'events',
    ids: [
      'event-types',
      'event-burst',
      'event-stress-consistency',
      'event-cold-fanin',
      'sync-events',
      'bind-equivalence-via-events',
    ],
  },
  {
    group: 'state adapters',
    ids: [
      'state-sync-redux',
      'state-sync-zustand',
      'state-sync-mobx',
      'state-sync-entries',
      'state-sync-active-count-settles',
    ],
  },
  {
    group: 'signed URLs',
    ids: [
      'signed-url-resolve',
      'signed-url-cache-hit',
      'signed-url-403-retry',
      'signed-url-config',
      'signed-url-config-override',
      'signed-url-config-403',
    ],
  },
  {
    // `retry` is a setting both engines take under one name; the per-request
    // override rides on the get options they share.
    group: 'retry',
    ids: [
      'retry-http-recovers',
      'retry-default-no-retry',
      'retry-per-request-override',
      'retry-exhausted',
    ],
  },
  {
    group: 'put',
    ids: [
      'put-with-url',
      'put-missing-cache-key-rejects',
      'put-then-get-cache-only',
      // These two assert on `entry.requestDefaults`, which the JS core has
      // persisted all along - flat on the entry rather than under that key.
      // The RN backend's own hand-written entry mapping was dropping it (and
      // five other declared fields); it uses the core's shared mapper now.
      'put-without-url',
      'put-persists-defaults',
    ],
  },
  {
    // A ranged read had no op on any platform, and the cache-level
    // `includeQueryString` had none either. Both pass on this binding already
    // - its web backend hands the engine the whole config - but the absence of
    // coverage is what let the other hybrid drop them silently.
    group: 'range + config',
    ids: [
      'range-get-window',
      'range-get-offset-window',
      'config-include-query-string-off',
    ],
  },
  {
    group: 'images',
    ids: [
      'image-src-loads-with-version-fragment',
      // Excluded while `await cache.get()` resolved a cache key instead of a
      // blob URL on web (§3). That is fixed, so this should load now.
      'image-src-loads',
    ],
  },
  {
    group: 'video prefetch and sessions',
    slow: true,
    ids: [
      'video-stream-offline',
      'video-stream-cold-seek',
      'video-multi-concurrent',
      'video-teardown-mid-download',
      'video-prefetch-bytes',
      'video-prefetch-seconds',
      'video-prefetch-config-default',
      'video-shared-reader-stop',
      'video-prefetch-then-play',
    ],
  },
  {
    // Adaptive playback through `<StreamingVideo>` - hls.js / dash.js driven
    // by the cache, with `<AdaptiveLibsProvider>` supplying the libraries
    // (App.tsx). Distinct from `js/core/e2e/adaptive-playback.spec.ts`, which
    // covers the same engine through the core's own API rather than through
    // the RN component and its backend facade.
    group: 'adaptive streaming (HLS/DASH)',
    slow: true,
    ids: [
      'video-hls-cold-members',
      'video-hls-cache-progress',
      'video-hls-warm-replay',
      'video-hls-custom-cachekey',
      'video-hls-custom-cachekey-shared',
      'video-dash-cold-warm',
      'video-hls-bitrate-lowest',
      'video-hls-bitrate-numeric',
      'video-dash-bitrate-lowest',
      'video-dash-bitrate-numeric',
    ],
  },
  {
    // Asserted on the origin's request counter throughout: a remembered
    // failure shows up as a request that did not happen.
    group: 'negative cache',
    ids: [
      'negative-cache-off-by-default',
      'negative-cache-suppresses-404',
      'negative-cache-event-payload',
      'negative-cache-consult-false',
      'negative-cache-clear-failure',
      'negative-cache-401-never-remembered',
      'negative-cache-remember-false',
    ],
  },
  {
    // The app logs in with its own `fetch` and then asks the cache for a gated
    // URL, which on web means the browser's own jar rather than
    // CookieManager's. Cross-origin by construction here - the dev server and
    // the test server are different ports - so `cookie-session-shared` passes
    // only while the `cookies` flag reaches the request as a credentials mode.
    // `cookie-session-off` is the weaker half on web: cross-origin omits
    // cookies with or without the opt-out, so what it adds here is that
    // opting out is not an error. The mode itself is asserted on the wire in
    // the Capacitor shim's unit tests.
    group: 'cookies / session',
    ids: ['cookie-session-shared', 'cookie-session-off'],
  },
  {
    // The members `JsMediaCache` gained to match `NativeMediaCache`, called
    // on the factory's cache with no `.inner` escape. That the factory picked
    // the JS engine here is asserted by the factory-resolution test below.
    group: 'shared MediaCache surface',
    ids: ['shared-cache-surface', 'multi-instance-isolation'],
  },
  {
    // Two same-name caches over one store: a directory on a device, one
    // in-memory adapter per name here (`webStorageFor` in the op registry).
    group: 'index persistence and coherence',
    ids: ['index-flush-through', 'index-coherence-readthrough'],
  },
  {
    group: 'body readers',
    ids: ['body-data', 'body-text', 'body-json', 'body-cache-hit-bytes-match'],
  },
  {
    // Every member these use is on the shared handle contract.
    group: 'Handle',
    ids: [
      'handle-await',
      'handle-on-progress',
      'handle-once-completed',
      'handle-cancel-flips-state',
      'handle-set-priority',
      'handle-throttle-every',
      'handle-cadence-retune',
      'handle-onchange-fires',
    ],
  },
  {
    // The JS engine has no lanes; these pin what a caller relies on either way.
    group: 'concurrency under load',
    slow: true,
    ids: [
      'lane-over-ceiling-concurrency',
      'lane-cancel-leaves-survivor',
      'lane-split-keeps-cheap-calls-live',
      'cache-cancel-download-stops-sharers',
      'cache-cancel-all-downloads',
    ],
  },
  {
    // Both packages' `MediaCache.create` on web: each must build the JS engine
    // and leave the native factories - whose web stubs throw - uncalled.
    group: 'MediaCache.create',
    ids: ['media-cache-create-picks-engine'],
  },
  {
    // The same four ops Detox runs against the C++ demo plugins, here against
    // their JS twins (`src/demoPluginsWeb.ts`) handed to `JsMediaCache.create`.
    // The assertions are shared rather than rewritten per platform: the six
    // hooks have the same names and fire on the same cadence in both engines,
    // so only the backend factory differs - names for the native registry,
    // objects for the JS one.
    group: 'plugins',
    ids: [
      'plugin-loaded',
      'plugin-size-guard',
      'plugin-key-prefix',
      'plugin-evict-veto',
    ],
  },
  {
    // The demo C++ strategy's JS twin, counted the same way.
    group: 'strategies',
    ids: [
      'strategy-custom-loaded',
      'strategy-custom-by-type',
      'strategy-custom-configured',
      'strategy-custom-request-options',
    ],
  },
];

for (const { group, slow, ids } of PORTABLE_OPS) {
  test.describe(`RN Web - ${group}`, () => {
    test.beforeEach(async ({ page }) => {
      if (slow) test.slow();
      await gotoApp(page);
    });

    for (const id of ids) {
      test(id, async ({ page }) => {
        expectOk(await run(page, id));
      });
    }
  });
}

/**
 * Registered ops that deliberately do NOT run on web, with the reason.
 *
 * Written down rather than re-derived: without this, the only way to know why
 * an op is absent from the tables above is to run it and read the failure.
 * The test below keeps the list honest by asserting each id still exists - a
 * rename in the registry fails here instead of quietly shrinking web coverage.
 */
const WEB_UNSUPPORTED_OPS: ReadonlyArray<[id: string, reason: string]> = [
  // The plugin ops that used to sit here run on web now - see the group
  // above. These two do not: an eviction policy and a storage/index adapter
  // are both selected by type name against a C++ registry, and the demo
  // implementations are C++ with no JS twin.
  ['policy-loaded', 'asserts on the DemoPluginCounters native module'],
  ['policy-priority-prefix', 'selects a C++ eviction policy by type name'],
  ['policy-evict-none', 'selects a C++ eviction policy by type name'],
  ['sqlite-loaded', 'asserts on the DemoPluginCounters native module'],
  ['sqlite-index', 'selects a C++ index adapter by type name'],
  ['sqlite-storage', 'selects a C++ storage adapter by type name'],
  ['sqlite-both', 'selects C++ storage and index adapters by type name'],
  ['xor-fs-storage', 'selects a C++ storage adapter by type name'],
  ['put-from-file-copy', 'needs expo-file-system writes; no file:// on web'],
  ['put-from-file-move', 'needs expo-file-system writes; no file:// on web'],
  [
    'put-from-file-then-cache-only-get',
    'needs expo-file-system writes; no file:// on web',
  ],
  // `Cookie` is a forbidden header name: fetch drops it silently, so the
  // request reaches the fixture without a session and gets a 401. The other
  // two cookie ops run on web (see the group above) now that the `cookies`
  // flag reaches the request as a credentials mode.
  [
    'cookie-session-explicit-header',
    'fetch forbids the Cookie header; a browser cannot send one',
  ],
];

test.describe('RN Web - unsupported-op inventory', () => {
  test('every op excluded from web is still registered', async ({ page }) => {
    await gotoApp(page);
    const registered = new Set(
      await page.evaluate(() => window.__mctest.list()),
    );
    const missing = WEB_UNSUPPORTED_OPS.filter(
      ([id]) => !registered.has(id),
    ).map(([id]) => id);
    expect(
      missing,
      'ops listed as web-unsupported no longer exist in the registry - ' +
        'they were renamed or removed, so this exclusion list is stale',
    ).toEqual([]);
  });
});

test.describe('RN Web - registry sanity', () => {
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
    // `MediaCache.create` is given three factories in App.tsx
    // (ios/android/web). On web only the `web:` factory
    // runs - that means `NativeMediaCache.create` (whose web entry stub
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
