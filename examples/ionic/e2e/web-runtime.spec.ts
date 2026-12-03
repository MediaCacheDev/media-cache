/**
 * Capacitor Web runtime - Playwright e2e.
 *
 * Drives the same `testRegistry` ops that Maestro drives on iOS / Android,
 * but in a real Chromium browser, where `MediaCache.create` always picks
 * `JsMediaCache` (the `web` entry of the picker).
 *
 * Op-ids are reused as-is from `src/pages/TestRunnerPage.tsx` so the same
 * fixtures and assertions run on all three platforms. Each op writes its
 * structured result to `data-testid="result"` (used by Maestro) **and**
 * is returned from `window.__mctest.runAndWait(id)` (used by Playwright)
 * - same fn, two readers.
 *
 * The web build hits the deterministic test server on `http://localhost:4567`
 * (CORS open). No service-worker fetch interception is set up here - the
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

test.describe('Capacitor Web - basic ops', () => {
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('get (miss) - first fetch is not from cache', async ({ page }) => {
    const r = await run(page, 'get-miss');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { fromCache: boolean }).fromCache).toBe(false);
  });

  test('get (hit) - second fetch is from cache', async ({ page }) => {
    const r = await run(page, 'get-hit');
    expect(r.ok, r.error).toBe(true);
    expect((r.data as { fromCache: boolean }).fromCache).toBe(true);
  });

  test('has - true after get, false after clear', async ({ page }) => {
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

  test('prefetch warms a batch - every URL becomes a cache hit', async ({ page }) => {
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

test.describe('Capacitor Web - GetOptions', () => {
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

test.describe('Capacitor Web - Handle (cache.getLive)', () => {
  // Cross-platform parity for the unified Handle surface introduced
  // 2026-05-05. Each op below is also exercised
  // on iOS Swift (`HandleTests.swift`), Android Kotlin
  // (`HandleE2ETest.kt`), and React Native (`cache-integration.test.ts`).
  // Web runs against the JS-core's `Handle` (delegated through
  // `MediaCacheWeb`); native platforms route through the SDK Handles.
  test.beforeEach(async ({ page }) => {
    await gotoApp(page);
  });

  test('await handle resolves to CachedMedia, .cacheKey matches at create time', async ({ page }) => {
    const r = await run(page, 'handle-await');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as {
      keyAtCreate: string;
      resolvedCacheKey: string;
      hasSrc: boolean;
      status: string;
    };
    expect(d.keyAtCreate).toBeTruthy();
    expect(d.resolvedCacheKey).toBe(d.keyAtCreate);
    expect(d.hasSrc).toBe(true);
    expect(d.status).toBe('cached');
  });

  test('handle.on(downloadProgress) is per-key and carries byte fields', async ({ page }) => {
    const r = await run(page, 'handle-on-progress');
    expect(r.ok, r.error).toBe(true);
    const d = r.data as { allCacheKeysMatch: boolean };
    // Zero-event runs are tolerated on impossibly-fast loopback; what
    // we pin is "every event we DID get matches this key" (per-key
    // filter) and that the wire payload includes `bytesReceived` on
    // at least one event when any fired (the op encodes both into
    // `ok`).
    expect(d.allCacheKeysMatch).toBe(true);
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
    // cancel call on fast loopback). Both are valid - what we're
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
    // the resolved interval into the JS core emitter - a fine `everyMs`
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

test.describe('Capacitor Web - index persistence & coherence', () => {
  // Same op-ids Maestro drives natively (89/90-index-*.yaml). On web the two
  // "realms" are two JS-core instances over one Cache API-backed granular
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

/**
 * The rest of the registry, asserted at `ok === true`.
 *
 * The describes above make claims about specific fields, which is worth the
 * verbosity for the handful of ops whose interesting part is *what* they
 * returned. For everything else the op already encodes its own assertions and
 * reports `ok`, so restating them here would only duplicate them - the value
 * of this table is breadth: it is what makes "web runs the same ops as iOS and
 * Android" a checked statement rather than an intention.
 */
const PORTABLE_OPS: ReadonlyArray<{
  group: string;
  slow?: boolean;
  ids: readonly string[];
}> = [
  {
    group: 'strategies',
    ids: [
      'network-only',
      'network-only-body',
      'network-first',
      'network-first-fallback-after',
      'cache-only',
      'default-strategy',
      'streaming',
    ],
  },
  {
    group: 'freshness (TTL)',
    ids: [
      'ttl-expire',
      'ttl-max-age',
      'ttl-no-store',
      'ttl-immutable',
      'ttl-override',
    ],
  },
  {
    group: 'validators and SWR',
    ids: [
      'etag-stored',
      'etag-304',
      'etag-update',
      'revalidate-304',
      'revalidate-200',
      'revalidate-force',
      'revalidate-unknown',
      'revalidate-handle',
      'invalidate-soft',
      'swr',
      'swr-fresh-no-network',
      'swr-stale-revalidate-304',
      'swr-stale-revalidate-200',
      'swr-too-stale',
      // Reactive re-emit on a background revalidation that returned new bytes.
      // The JS core used to announce only the 304 - the no-change case - so
      // this stayed still through the one update it exists to catch.
      'watchmedia-revalidation',
    ],
  },
  {
    group: 'keys, tags, pinning, eviction, sync',
    ids: [
      'cache-key',
      'get-entry',
      'invalidate-by-tag',
      'pin-unpin',
      'eviction',
      'sync',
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
    group: 'retries',
    ids: [
      'retry-http-recovers',
      'retry-default-no-retry',
      'retry-per-request-override',
      'retry-exhausted',
    ],
  },
  {
    // These pass on web because the shim derives request defaults back off the
    // stored entry. RN reached the same place once both bindings started
    // sharing one entry mapper in the core.
    group: 'put',
    ids: [
      'put-with-url',
      'put-without-url',
      'put-persists-defaults',
      'put-missing-cache-key-rejects',
      'put-then-get-cache-only',
    ],
  },
  {
    // Settings and options the shim accepted and then dropped. A ranged read
    // had no op on any platform, and `includeQueryString` had none either,
    // which is why both could be ignored on web without a test going red.
    group: 'range + config',
    ids: [
      'range-get-window',
      'range-get-offset-window',
      'config-include-query-string-off',
    ],
  },
  {
    // The body readers, and the src they read from. Nothing here asserts a
    // scheme: web hands out an object URL and device hands out Capacitor's
    // bridge server, and what both owe the caller is a src that loads.
    group: 'body + src',
    ids: [
      'body-data',
      'body-text',
      'body-json',
      'body-cache-hit-bytes-match',
      'image-src-loads',
      'image-src-loads-with-version-fragment',
    ],
  },
  {
    group: 'events',
    ids: [
      'event-types',
      'sync-events',
      'event-cold-fanin',
      // Every `on()` re-broadcasts onto one Capacitor channel, so subscriptions
      // share a refcounted core subscription. Without that, subscriber counts
      // multiply by however many other listeners exist.
      'event-stress-consistency',
    ],
  },
  {
    group: 'queue lanes',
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
    group: 'video - progressive',
    slow: true,
    ids: [
      'video-stream-cold',
      'video-stream-warm',
      'video-stream-offline',
      'video-stream-slowstart',
      'video-stream-webm',
      'video-cache-progress-parity',
      'video-download-then-play',
      'video-prefetch-bytes',
      'video-prefetch-seconds',
      'video-prefetch-config-default',
      'video-shared-reader-stop',
      'video-prefetch-then-play',
    ],
  },
  {
    // Routed through `cache.stream()` like every other format, with hls.js and
    // dash.js handed in by the app via `setAdaptiveLibs()` - the libraries are
    // the app's dependency, not the plugin's, so a native-only build does not
    // pay for them.
    group: 'video - adaptive (HLS/DASH)',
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
      'negative-cache-per-request-override',
    ],
  },
  {
    // The app logs in through `CapacitorHttp` and then asks the cache for a
    // gated URL - on web that is the browser's own jar rather than the
    // WebView store copied into `HTTPCookieStorage`. Cross-origin by
    // construction here (dev server and test server are different ports), so
    // `cookie-session-shared` passes only while `cookies` reaches the request
    // as a credentials mode - which the shim used to ignore entirely.
    // `cookie-session-off` is the weaker half on web: cross-origin omits
    // cookies with or without the opt-out, so what it adds here is that
    // opting out is not an error. The mode itself is asserted on the wire in
    // `web-config-and-range.test.ts`.
    group: 'cookies / session',
    ids: ['cookie-session-shared', 'cookie-session-off'],
  },
  {
    // The same four ops the device suites run against the C++ demo plugins,
    // here against their JS twins passed to `JsMediaCache` as `plugins`. Only
    // the config differs: the hooks have the same names and fire on the same
    // cadence in both engines, so the assertions are shared.
    group: 'plugins',
    ids: [
      'plugins-loaded',
      'plugins-size-guard',
      'plugins-key-prefix',
      'plugins-evict-veto',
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
  {
    // The browser's engine and the `<media-cache-player>` it drives: a
    // `<video>` inside the element, fed by MSE, with none of the native
    // overlay / cut-out presentation.
    group: 'engine + JS player',
    slow: true,
    ids: ['engine-info', 'player-presentation', 'video-js-stream'],
  },
];

for (const { group, slow, ids } of PORTABLE_OPS) {
  test.describe(`Capacitor Web - ${group}`, () => {
    test.beforeEach(async ({ page }) => {
      if (slow) test.slow();
      await gotoApp(page);
    });

    for (const id of ids) {
      test(id, async ({ page }) => {
        const r = await run(page, id);
        expect(r.ok, r.error ?? JSON.stringify(r.data)).toBe(true);
      });
    }
  });
}

/**
 * Registered ops that deliberately do NOT run on web, with the reason.
 *
 * Written down rather than re-derived: without this, the only way to find out
 * why an op is missing from the tables above is to run it and read the
 * failure. The test below keeps the list honest by asserting each id still
 * exists - a rename in the registry fails here instead of quietly shrinking
 * web coverage.
 *
 * Every entry is a platform limit. There are no open defects in this list.
 */
const WEB_UNSUPPORTED_OPS: ReadonlyArray<[id: string, reason: string]> = [
  // The eviction-policy registry is still C++-only: a policy is selected by
  // type name against a native factory, and the demo policies live in
  // `demo_eviction_policies.cpp`. (The plugin ops that used to sit here run on
  // web now - see the group above.)
  ['policy-loaded', 'asserts on the DemoPluginCounters native module'],
  ['policy-priority-prefix', 'asserts on the DemoPluginCounters native module'],
  ['policy-evict-none', 'asserts on the DemoPluginCounters native module'],
  ['sqlite-loaded', 'native SQLite index/storage plugin; no web counterpart'],
  ['sqlite-index', 'native SQLite index/storage plugin; no web counterpart'],
  ['sqlite-storage', 'native SQLite index/storage plugin; no web counterpart'],
  ['sqlite-both', 'native SQLite index/storage plugin; no web counterpart'],
  ['xor-fs-storage', 'native encrypting storage adapter; no web counterpart'],
  // `putFromPath` rejects on web with an error that says to pass the bytes
  // instead - browsers have no on-disk path to rename or copy from.
  ['put-from-file-copy', 'no real-FS path on web; putFromPath throws'],
  ['put-from-file-move', 'no real-FS path on web; putFromPath throws'],
  ['cache-layout-naming', 'asserts on the on-disk path; the web keeps no files'],
  // `Cookie` is a forbidden header name: fetch drops it silently, so the
  // request reaches the fixture without a session and gets a 401. The other
  // two cookie ops run on web (see the group above) now that `cookies` reaches
  // the request as a credentials mode.
  [
    'cookie-session-explicit-header',
    'fetch forbids the Cookie header; a browser cannot send one',
  ],
  // Self-skips here: it covers the JS engine in iOS's WebView, which has no
  // MediaSource. The browser streams - see `video-js-stream`.
  ['video-js-ios-fallback', 'iOS WebView only; the browser has MediaSource'],
];

/** Ops asserted in detail by the hand-written describes above. */
const COVERED_ELSEWHERE: readonly string[] = [
  'get-miss',
  'get-hit',
  'has-true',
  'has-false',
  'invalidate',
  'clear',
  'prefetch-batch',
  'prefetch-idempotent',
  'prefetch-item-cachekey',
  'stats',
  'metrics',
  'list',
  'events',
  'handle-await',
  'handle-on-progress',
  'handle-once-completed',
  'handle-cancel-flips-state',
  'handle-set-priority',
  'handle-throttle-every',
  'handle-cadence-retune',
  'handle-onchange-fires',
  'getoptions-pinned-survives-eviction',
  'getoptions-priority-ordering',
  'index-flush-through',
  'index-coherence-readthrough',
];

test.describe('Capacitor Web - unsupported-op inventory', () => {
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

  test('every registered op is either covered or explicitly excluded', async ({
    page,
  }) => {
    await gotoApp(page);
    const registered = await page.evaluate(() => window.__mctest.list());
    const accounted = new Set<string>([
      ...COVERED_ELSEWHERE,
      ...PORTABLE_OPS.flatMap((g) => g.ids),
      ...WEB_UNSUPPORTED_OPS.map(([id]) => id),
    ]);
    expect(
      registered.filter((id) => !accounted.has(id)),
      'new ops were added to the registry without deciding whether they run ' +
        'on web - add them to a PORTABLE_OPS group or to WEB_UNSUPPORTED_OPS',
    ).toEqual([]);
  });
});

test.describe('Capacitor Web - engine', () => {
  test('the app cache is a JsMediaCache that can stream', async ({ page }) => {
    await gotoApp(page);
    await expect(page.getByTestId('engine')).toHaveText('engine: js');
    // The browser has one engine, so there is nothing to switch.
    await expect(page.getByTestId('btn-engine-native')).toHaveCount(0);
    const r = await run(page, 'engine-info');
    expect(r.ok, r.error ?? JSON.stringify(r.data)).toBe(true);
    expect(r.data).toMatchObject({ engine: 'js', instance: 'js', platform: 'web', stream: true });
  });
});

test.describe('Capacitor Web - registry sanity', () => {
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
