/**
 * TestRunner screen for Detox integration tests.
 *
 * Exposes cache operations via buttons. Each operation writes its result to a
 * <Text testID="result"> element that Detox can assert against.
 *
 * Result format: JSON string with { ok: boolean, data?: any, error?: string }.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Image,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
  StyleSheet,
  Platform,
} from 'react-native';
import { NativeModules } from 'react-native';
import { testRegistry } from '../testRegistry';
import {
  CountedCacheFirstWeb,
  demoPluginCountersWeb,
  demoWebPlugins,
  type JsPlugin,
} from '../demoPluginsWeb';
import {
  useCacheBackend,
  MediaCache as CoreMediaCache,
  createBackendCacheStore,
  createReduxBinding,
  createZustandSlice,
  createMobxBinding,
  REDUX_ACTION_TYPES,
  mediaCacheReducer,
  isJSIIndexInstalled,
  type ReduxAction,
  type CacheSnapshot,
  type StoreEntry,
  type BackendCachedMedia,
} from 'media-cache/react-native';
// Real state libraries (not fakes) - the state-sync ops below must exercise
// the same store implementations users wire up, so contract drift between
// our adapters and Redux/Zustand/MobX surfaces on-device, not in production.
import { configureStore } from '@reduxjs/toolkit';
import { createStore as createZustandStore } from 'zustand/vanilla';
import { makeAutoObservable, runInAction as mobxRunInAction, reaction as mobxReaction } from 'mobx';
import {
  MediaCache,
  NativeMediaCache,
  NetworkFirst,
  type NativeMediaCacheConfig,
} from 'media-cache-react-native';
import {
  StreamingVideo,
  CachedVideo,
} from 'media-cache-react-native';
import type {
  StreamingVideoSource,
  StreamingVideoHandle,
  StreamHandle,
  VideoCacheProgressEvent,
} from 'media-cache-react-native';
import {
  TEST_SERVER as MEDIA_TEST_SERVER,
  VIDEO_ASSETS,
  assetBytes,
  assetUrl,
  type VideoAssetId,
} from '../video-source-catalog';
import {
  JsMediaCache,
  type JsMediaCacheConfig,
  ExpoStorageAdapter,
  BlobUtilStorageAdapter,
  RNFSStorageAdapter,
} from 'media-cache/react-native';
import { MemoryStorageAdapter } from 'media-cache';
import * as ExpoFileSystem from 'expo-file-system';
import type { ExpoFS } from 'media-cache/react-native';
import type {
  StorageAdapter,
  DownloadToStorageInit,
  DownloadToStorageResult,
  MediaCachePlugin,
  CacheStrategy,
} from 'media-cache';

// Ad-hoc cache factory for ops that need their own instance (a small
// `maxSizeBytes` to force eviction, a non-default `strategy`, …)
// rather than the app-wide `backend` from the provider.
//
// This goes through `MediaCache.create` - the call App.tsx makes - so an
// op written once runs on ios / android / web unchanged. That is the
// property the picker exists to provide, and routing the test caches
// through it means the e2e suite exercises the resolution path users
// actually get instead of hand-picking a backend per platform. App.tsx
// uses the core's copy and this uses the binding's generated one, so a
// run covers both. Storage differs by necessity (native keeps its own store;
// web gets an ephemeral in-memory adapter so ad-hoc instances can't
// collide with the app cache's Cache API store) but nothing above the
// storage adapter is platform-aware.

/** What the native video views and the JSI index are keyed by; undefined on the JS engine. */
function nativeInstanceId(cache: MediaCache): number | undefined {
  return cache instanceof NativeMediaCache ? cache.instanceId : undefined;
}

/** The settings both engines take under the same name and meaning. */
type SharedConfigKey =
  | 'name'
  | 'maxSizeBytes'
  | 'strategy'
  | 'ttl'
  | 'maxConcurrentDownloads'
  | 'cleanupIntervalMs'
  | 'downloadProgressIntervalMs'
  | 'downloadProgressMinBytes'
  | 'cacheProgressIntervalMs'
  | 'cacheProgressMinBytes'
  | 'logLevel'
  | 'retry'
  | 'negativeCache'
  | 'includeQueryString'
  | 'staleIfError'
  | 'ignoreServerHeaders'
  | 'resolveSignedUrl'
  | 'videoPrefetch'
  | 'indexPersistence'
  | 'indexCoherence'
  | 'layout'
  | 'naming';
type SharedCacheConfig = Pick<NativeMediaCacheConfig, SharedConfigKey> &
  Pick<JsMediaCacheConfig, SharedConfigKey>;

// Same-name native caches share one directory on disk; same-name web caches
// share one of these, so ops about a second instance seeing the first's
// writes mean the same thing on every platform. Each cache gets its own
// adapter object over that store, as a second tab or worker would: the core
// refuses two live caches on one adapter object, which is the in-realm
// collision rather than two realms over one store.
const webStorageByName = new Map<string, MemoryStorageAdapter>();
function webStorageFor(name: string): MemoryStorageAdapter {
  let storage = webStorageByName.get(name);
  if (!storage) {
    storage = new MemoryStorageAdapter();
    webStorageByName.set(name, storage);
  }
  return new Proxy(storage, {});
}

async function createTestCache(
  config: SharedCacheConfig & {
    cookies?: boolean;
    /**
     * Cache plugins, said once per backend - the shape the two engines force.
     * Native takes factory type names resolved against the C++ registry the app
     * links in; web takes the plugin objects themselves. Nothing pairs them but
     * intent: set both, or the platforms behave differently.
     */
    plugins?: Array<string | { type: string; [param: string]: number | string | boolean }>;
    webPlugins?: JsPlugin[];
    /** Configured strategies, the same split: C++ descriptors natively, JS instances on web. */
    strategies?: NativeMediaCacheConfig['strategies'];
    webStrategies?: JsMediaCacheConfig['strategies'];
  },
): Promise<MediaCache> {
  const { cookies, plugins, webPlugins, strategies, webStrategies, ...common } = config;
  const native = () =>
    NativeMediaCache.create({ location: 'cache', ...common, cookies, plugins, strategies });
  return MediaCache.create({
    ios: native,
    android: native,
    web: () =>
      JsMediaCache.create({
        ...common,
        // The one setting whose name differs by backend, translated here
        // because the app is what builds each one. Native says "attach the
        // app's cookie store"; on web the browser owns the store and all a
        // request can say is whether it may carry it. Only an explicit
        // `true` becomes `include`: a credentialed request is rejected
        // outright by the browser when the origin answers
        // `Access-Control-Allow-Origin: *`, so mapping the native default
        // would break wildcard-CORS origins. Unset leaves fetch's default,
        // which still carries same-origin cookies.
        credentials:
          cookies === true ? 'include' : cookies === false ? 'omit' : undefined,
        plugins: webPlugins,
        strategies: webStrategies,
        storage: webStorageFor(common.name),
      }),
  });
}

/**
 * In-memory `StorageAdapter` that implements the optional `downloadToStorage`
 * native fetch-to-disk capability, plus counters so the Detox ops can prove
 * which transport the JS-core engine chose:
 *   - `downloadCount`         - times the native fetch-to-disk path ran
 *   - `writeCountFor(cacheKey)`    - times the payload crossed `write()` (JS path)
 *
 * `downloadToStorage` runs in the real on-device Hermes runtime against the
 * real test server, so this exercises the engine's eligibility gate + native
 * branch end-to-end. (The real RN adapters - blob-util / RNFS / Expo - stream
 * to disk via native APIs; that "no JS-heap transit" property is covered by
 * the package unit tests. Here we verify the engine routing on-device.)
 */
function makeInstrumentedStorage() {
  const store = new Map<string, ArrayBuffer>();
  const writeCacheKeys: string[] = [];
  const downloadCalls: string[] = [];
  let progressSeen = 0;

  const adapter: StorageAdapter = {
    async read(cacheKey) {
      return store.get(cacheKey) ?? null;
    },
    async write(cacheKey, data) {
      writeCacheKeys.push(cacheKey);
      store.set(cacheKey, data);
    },
    async delete(cacheKey) {
      store.delete(cacheKey);
    },
    // Atomic staging commit: the engine's native-download path streams to
    // `<cacheKey>.part` then commits via `move()` (rename) - NOT `write()` - so the
    // payload never transits the JS heap. Without this method `commitStaging`
    // falls back to read+write, which would record a spurious payload write.
    async move(srcKey, destKey) {
      const v = store.get(srcKey);
      if (v !== undefined) store.set(destKey, v);
      store.delete(srcKey);
    },
    async exists(cacheKey) {
      return store.has(cacheKey);
    },
    async getSize(cacheKey) {
      const v = store.get(cacheKey);
      return v ? v.byteLength : null;
    },
    async listCacheKeys() {
      return [...store.keys()];
    },
    async getTotalSize() {
      let t = 0;
      for (const v of store.values()) t += v.byteLength;
      return t;
    },
    async downloadToStorage(
      cacheKey: string,
      url: string,
      init: DownloadToStorageInit,
    ): Promise<DownloadToStorageResult> {
      downloadCalls.push(url);
      const resp = await fetch(url, { headers: init.headers, signal: init.signal });
      const buf = await resp.arrayBuffer();
      // Emulate the native downloader persisting whatever the server returned
      // (including non-2xx error bodies) straight to the destination.
      store.set(cacheKey, buf);
      const headers: Record<string, string> = {};
      resp.headers.forEach((value: string, name: string) => {
        headers[name.toLowerCase()] = value;
      });
      if (init.onProgress) {
        init.onProgress(buf.byteLength, buf.byteLength);
        progressSeen++;
      }
      return { size: buf.byteLength, status: resp.status, headers };
    },
  };

  return {
    adapter,
    store,
    writeCountFor: (cacheKey: string) => writeCacheKeys.filter((k) => k === cacheKey).length,
    get downloadCount() {
      return downloadCalls.length;
    },
    get progressSeen() {
      return progressSeen;
    },
  };
}

// Every cache transparently namespaces storage keys as `${name}::${cacheKey}` before
// they reach the adapter (see `createNamespacedStorageAdapter`). Raw-adapter
// assertions (`store.get`, `getFilePath`, `writeCountFor`, `read`) must target
// the namespaced key, not the logical `media.cacheKey` the engine hands back.
const nsKey = (name: string, cacheKey: string) => `${name}::${cacheKey}`;

// Wraps the native module that fronts both `tester-plugins/demo_plugins.cpp`
// and `tester-plugins/demo_eviction_policies.cpp`. Available on both
// iOS (DemoPlugins podspec) and Android (DemoPluginCountersPackage).
//
// On web there is no native module and no C++ library to count, so the demo
// plugins' JS twins stand in with the same method shape - which is what lets
// the four `plugin-*` ops run unchanged in a browser. The policy and SQLite
// methods throw there rather than answering zero; those ops stay native-only.
const DemoPluginCounters = (NativeModules.DemoPluginCounters ??
  (Platform.OS === 'web' ? demoPluginCountersWeb : undefined)) as {
  pluginsLoaded(): Promise<boolean>;
  getCounter(hookName: string): Promise<number>;
  reset(): Promise<boolean>;
  policiesLoaded(): Promise<boolean>;
  policyCreatedCount(typeName: string): Promise<number>;
  policyCandidatesCount(typeName: string): Promise<number>;
  resetPolicyCounters(): Promise<boolean>;
  // Demo cache strategy (tester-plugins/demo_strategies.cpp; a JS twin on web).
  strategiesLoaded(): Promise<boolean>;
  strategyCreatedCount(typeName: string): Promise<number>;
  strategyHandledCount(typeName: string): Promise<number>;
  resetStrategyCounters(): Promise<boolean>;
  // Example SQLite storage/index backend (tester-plugins/sqlite_adapters_example.cpp).
  sqliteLoaded(): Promise<boolean>;
  sqliteIndexCreatedCount(): Promise<number>;
  sqliteStorageCreatedCount(): Promise<number>;
  resetSqliteCounters(): Promise<boolean>;
  // Example encrypting storage backend (tester-plugins/xor_fs_adapter_example.cpp).
  xorFsLoaded(): Promise<boolean>;
  xorFsCreatedCount(): Promise<number>;
  resetXorFsCounters(): Promise<boolean>;
} | undefined;

const TEST_SERVER =
  Platform.OS === 'android'
    ? 'http://10.0.2.2:4567'
    : 'http://localhost:4567';

const TEST_URL_A = `${TEST_SERVER}/image/a`;
const TEST_URL_B = `${TEST_SERVER}/image/b`;
const TEST_URL_C = `${TEST_SERVER}/image/c`;
// The one endpoint serving bytes an image decoder will accept. A/B/C are
// octet-stream blobs, so they can prove a byte arrived but never that the
// platform image loader can open what the cache returned.
const TEST_URL_PNG = `${TEST_SERVER}/image/png`;

/**
 * Ask React Native's own image loader to open a URI, the way `<Image>` would.
 *
 * `Image.getSize` runs the real platform pipeline - Fresco on Android,
 * `RCTImageLoader` on iOS - so it parses the URI, resolves it to a file and
 * decodes the bytes. Nothing reachable from JS alone can stand in for that:
 * reading the bytes over the bridge proves the entry is on disk, which is
 * exactly the part that was never in doubt when `<Image>` renders blank.
 */
const imageSize = (uri: string): Promise<{ width: number; height: number }> =>
  new Promise((resolve, reject) => {
    Image.getSize(
      uri,
      (width, height) => resolve({ width, height }),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });

type Result = { ok: boolean; data?: unknown; error?: string };

// ── Video-op helpers ────────────────────────────────────────────────────────
// Accumulated events for a mounted <StreamingVideo>/<CachedVideo>. `maxTime` is
// the liveness proof (`currentTime` strictly advanced past a threshold without
// an error) - no screenshots needed (video-e2e-test-plan §4.1).
// Note: <StreamingVideo>/<CachedVideo> expose no onError prop, so liveness is
// proven purely by `maxTime` advancing before the timeout; a stall/failure
// simply means it never advances (no crash = graceful).
type VideoEvents = {
  loaded: boolean;
  duration: number;
  maxTime: number;
  ended: boolean;
  ranges: Array<{ fromBytes: number; toBytes: number }>;
  totalSize: number;
  cachedBytes: number;
  // Cache-progress push invariants (V7.7 dual-core parity). These summarise the
  // observed `onCacheProgress` *sequence* - the verdict must read identical on
  // the native C++ core (Detox) and the web JS core (Playwright).
  progressCount: number; // number of onCacheProgress pushes received
  progressMonotonic: boolean; // cachedBytes never decreased across pushes
  percentInRange: boolean; // every push's percent stayed within [0, 100]
};

/** A fresh, zeroed VideoEvents accumulator for one mounted player. */
function freshVideoEvents(): VideoEvents {
  return {
    loaded: false,
    duration: 0,
    maxTime: 0,
    ended: false,
    ranges: [],
    totalSize: 0,
    cachedBytes: 0,
    progressCount: 0,
    progressMonotonic: true,
    percentInRange: true,
  };
}

/** The `<StreamingVideo>`/`<CachedVideo>` callback sink that folds player +
 * cache-progress events into a VideoEvents accumulator. Shared by the single
 * (`withVideo`) and dual (`withDualVideo`, V1.10) harnesses. */
function makeVideoSink(events: VideoEvents) {
  return {
    onLoad: (d: { duration: number }) => {
      events.loaded = true;
      events.duration = d.duration;
    },
    onProgress: (d: { currentTime: number }) => {
      events.maxTime = Math.max(events.maxTime, d.currentTime);
    },
    onCacheProgress: (d: VideoCacheProgressEvent) => {
      events.progressCount += 1;
      // Compare against the previously stored value *before* overwriting.
      if (d.cachedBytes < events.cachedBytes) events.progressMonotonic = false;
      if (d.percent < 0 || d.percent > 100) events.percentInRange = false;
      events.ranges = d.ranges;
      if (d.totalSize > 0) events.totalSize = d.totalSize;
      events.cachedBytes = d.cachedBytes;
    },
    onEnd: () => {
      events.ended = true;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The runtime this build is actually on, read from what each one installs
 * rather than from the build flags, so a variant run can check it got the
 * variant it asked for. `arch` keys on Fabric, which only new arch installs;
 * `bridgeless` is separate because new arch need not be.
 */
function jsRuntime() {
  const g = globalThis as {
    HermesInternal?: unknown;
    nativeFabricUIManager?: unknown;
    RN$Bridgeless?: boolean;
  };
  return {
    engine: Platform.OS === 'web' ? 'browser' : g.HermesInternal != null ? 'hermes' : 'jsc',
    arch: g.nativeFabricUIManager != null ? 'new' : 'old',
    bridgeless: g.RN$Bridgeless === true,
  };
}

/** The server request-path a fixture is fetched under (for /_ranges accounting). */
const mediaPath = (id: VideoAssetId) => `/media/${VIDEO_ASSETS[id].file}`;

/**
 * Blocks until the app's own HTTP client presents `session` back to the server,
 * or the budget runs out. Returns whatever the last read saw, so a test that
 * goes on to fail can say which half of the handoff broke.
 *
 * Needed because RN writes cookies into the WebView store off-thread: a login
 * whose promise has resolved is not yet a cookie the cache can read.
 */
async function waitForSession(session: string, timeoutMs = 5000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let seen: string | null = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${TEST_SERVER}/auth/whoami`, { credentials: 'include' });
      seen = ((await r.json()) as { session: string | null }).session;
      if (seen === session) return seen;
    } catch {}
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  return seen;
}

/** Reset the test-server request-count + Range-header logs. */
async function ctlReset(): Promise<void> {
  try {
    await fetch(`${MEDIA_TEST_SERVER}/_ranges/reset`, { method: 'POST' });
    await fetch(`${MEDIA_TEST_SERVER}/_counts/reset`, { method: 'POST' });
  } catch {}
}

/** Number of Range requests the server saw for URLs starting with `prefix`. */
async function ctlRangeReqCount(prefix: string): Promise<number> {
  try {
    const r = await fetch(
      `${MEDIA_TEST_SERVER}/_ranges?prefix=${encodeURIComponent(prefix)}`,
    );
    const j = (await r.json()) as { ranges?: unknown[] };
    return Array.isArray(j.ranges) ? j.ranges.length : 0;
  } catch {
    return -1;
  }
}

/** Toggle the media-route blackhole (simulated dead network for offline replay). */
async function ctlBlackhole(on: boolean): Promise<void> {
  try {
    await fetch(`${MEDIA_TEST_SERVER}/_blackhole?on=${on ? 1 : 0}`, {
      method: 'POST',
    });
  } catch {}
}

/** Total request count across every logged URL whose path *contains* `needle`
 * (mirrors the native `requestCount(substring)` used by the HLS/DASH V3/V4
 * warm-replay assertions - segment URLs like `v480_000.ts` / `seg_0_001.m4s`). */
async function ctlCountContains(needle: string): Promise<number> {
  try {
    const r = await fetch(`${MEDIA_TEST_SERVER}/_counts`);
    const j = (await r.json()) as { byUrl?: Record<string, number> };
    let n = 0;
    for (const [u, c] of Object.entries(j.byUrl ?? {})) {
      if (u.includes(needle)) n += c;
    }
    return n;
  } catch {
    return -1;
  }
}

/** The URLs behind {@link ctlCountContains}, so a non-zero count can say *what*
 * was fetched. A warm-replay assertion that only reports "13" cannot tell a
 * cache that failed to serve from a player that picked a different DASH
 * representation, and those want opposite fixes. */
async function ctlUrlsContaining(needle: string, limit = 15): Promise<string[]> {
  try {
    const r = await fetch(`${MEDIA_TEST_SERVER}/_counts`);
    const j = (await r.json()) as { byUrl?: Record<string, number> };
    return Object.entries(j.byUrl ?? {})
      .filter(([u]) => u.includes(needle))
      .map(([u, c]) => `${u} ×${c}`)
      .slice(0, limit);
  } catch {
    return [];
  }
}

/** The composite (per-video) members cached under `parentCacheKey` - the JS-visible
 * equivalent of the native `cache.composite(parentCacheKey).list()`. Used by the
 * HLS/DASH ops to prove segments/playlists land as members of ONE entry. */
async function compositeList(
  backend: unknown,
  parentCacheKey: string,
): Promise<Array<{ id: string; size: number; present: boolean }>> {
  try {
    const be = backend as {
      composite?: (k: string) => {
        list: () => Promise<Array<{ id: string; size: number; present: boolean }>>;
      };
    };
    return (await be.composite?.(parentCacheKey)?.list()) ?? [];
  } catch {
    return [];
  }
}

// ── V5 prefetch/fetch-ahead helpers ─────────────────────────────────────────
/** Chunk granularity used for prefetch head/window tolerances (matches core). */
const V5_CHUNK = 128 * 1024;

/** The byte-range START offsets the server logged for URLs under `prefix`
 * (mirrors the native `rangeStarts` helper - used for window-bound proofs). */
async function ctlRangeStarts(prefix: string): Promise<number[]> {
  try {
    const r = await fetch(
      `${MEDIA_TEST_SERVER}/_ranges?prefix=${encodeURIComponent(prefix)}`,
    );
    const j = (await r.json()) as { ranges?: Array<string | null> };
    if (!Array.isArray(j.ranges)) return [];
    return j.ranges.map((h) => {
      const m = /bytes=(\d+)-/.exec(h ?? '');
      return m ? parseInt(m[1], 10) : 0;
    });
  } catch {
    return [];
  }
}

/** True if no NEW range request hit `prefix` over `ms` - i.e. the (detached)
 * prefetch download has settled and isn't running away past its window. */
async function assertRequestsSettled(prefix: string, ms = 1500): Promise<boolean> {
  const before = await ctlRangeReqCount(prefix);
  if (before < 0) return false;
  await sleep(ms);
  return (await ctlRangeReqCount(prefix)) === before;
}

/**
 * Poll an entry's `cachedBytes` until it reaches `min`.
 */
async function waitCachedBytes(
  mc: MediaCache,
  cacheKey: string,
  min: number,
  timeoutMs = 30000,
): Promise<number> {
  const start = Date.now();
  let cached = 0;
  while (Date.now() - start < timeoutMs) {
    const e = await mc.getEntry(cacheKey);
    cached = e?.cachedBytes ?? 0;
    if (cached >= min) return cached;
    await sleep(100);
  }
  return cached;
}

type QueueShape = { activeDownloads: number; queuedDownloads: number };

/**
 * Poll `stats()` until the download queue has the shape `pred` wants.
 *
 * For a test whose subject is queue behaviour, the queue's own counters are
 * the only honest way to know a request has reached the engine: `get()`
 * resolves on completion, which is far too late, and a `sleep()` is a guess
 * about a device we do not control. On a CI emulator down to 500 MB of free
 * memory that guess was wrong, and the Ionic twin of this op reported a
 * priority bug that did not exist.
 *
 * Reports the last shape it saw either way, so a caller can say what the queue
 * was actually doing rather than only that it timed out.
 */
async function waitForQueue(
  mc: { stats: () => Promise<{ activeDownloads?: number; queuedDownloads?: number } | null> },
  pred: (s: QueueShape) => boolean,
  timeoutMs = 5000,
): Promise<QueueShape & { ok: boolean }> {
  const start = Date.now();
  let last: QueueShape = { activeDownloads: 0, queuedDownloads: 0 };
  for (;;) {
    const s = await mc.stats();
    last = {
      activeDownloads: s?.activeDownloads ?? 0,
      queuedDownloads: s?.queuedDownloads ?? 0,
    };
    if (pred(last)) return { ok: true, ...last };
    if (Date.now() - start >= timeoutMs) return { ok: false, ...last };
    await sleep(50);
  }
}

function json(r: Result): string {
  return JSON.stringify(r);
}

export function TestRunnerScreen() {
  const backend = useCacheBackend();
  const [result, setResult] = useState<string>('');
  const [log, setLog] = useState<string[]>([]);

  const addLog = useCallback((msg: string) => {
    setLog((prev) => [...prev.slice(-20), msg]);
  }, []);

  /** A `get` expected not to produce an entry. Swallows either way of saying
   * no - a rejection or a null - so a negative-cache op can assert on the
   * origin's request counter without pinning which one the platform used. */
  const failingGet = useCallback(
    async (url: string, options?: Record<string, unknown>) => {
      try {
        await backend.get(url, options as never);
      } catch {
        /* expected - the assertion is the origin hit count, not the error */
      }
    },
    [backend],
  );

  const run = useCallback(
    async (label: string, fn: () => Promise<Result>) => {
      setResult('');
      addLog(`▶ ${label}`);
      try {
        const r = await fn();
        const s = json(r);
        setResult(s);
        addLog(`✓ ${label}: ${s.slice(0, 120)}`);
      } catch (err: any) {
        const s = json({ ok: false, error: err.message });
        setResult(s);
        addLog(`✗ ${label}: ${err.message}`);
      }
    },
    [addLog],
  );

  // ── Video harness ──────────────────────────────────────────────────────────
  // Video ops mount a REAL <StreamingVideo>/<CachedVideo> into the test screen,
  // wire its events, and return a JSON verdict (video-e2e-test-plan §3.3). The
  // op fn sets `videoHarness` to mount the component; the component forwards its
  // events into `videoCbRef`, and `withVideo()` resolves once the driver is done
  // and guarantees the component is unmounted before the op returns.
  const [videoHarness, setVideoHarness] = useState<{
    kind: 'stream' | 'download';
    source: StreamingVideoSource;
    paused: boolean;
  } | null>(null);
  const streamRef = useRef<StreamingVideoHandle>(null);
  const videoCbRef = useRef<{
    onLoad?: (d: { duration: number }) => void;
    onProgress?: (d: { currentTime: number; playableDuration: number }) => void;
    onCacheProgress?: (d: VideoCacheProgressEvent) => void;
    onEnd?: () => void;
  }>({});

  // V1.10 multi-video (list/feed) harness: a second, fully independent slot so
  // two <StreamingVideo>s can be mounted at once under distinct keys, each with
  // its own event sink - this is how we prove there is no cross-talk in ranges.
  const [dualHarness, setDualHarness] = useState<{
    a: StreamingVideoSource;
    b: StreamingVideoSource;
  } | null>(null);
  const dualCbRef = useRef<{
    a: Partial<ReturnType<typeof makeVideoSink>>;
    b: Partial<ReturnType<typeof makeVideoSink>>;
  }>({ a: {}, b: {} });

  const withVideo = useCallback(
    async function <T>(
      spec: {
        kind: 'stream' | 'download';
        source: StreamingVideoSource;
        paused?: boolean;
      },
      driver: (h: {
        events: VideoEvents;
        seekTo: (s: number) => void;
        setPaused: (p: boolean) => void;
        waitFor: (pred: () => boolean, timeoutMs: number) => Promise<boolean>;
      }) => Promise<T>,
    ): Promise<T> {
      const events = freshVideoEvents();
      videoCbRef.current = makeVideoSink(events);
      setVideoHarness({
        kind: spec.kind,
        source: spec.source,
        paused: spec.paused ?? false,
      });
      await sleep(50); // let the component mount
      const waitFor = async (pred: () => boolean, timeoutMs: number) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (pred()) return true;
          await sleep(100);
        }
        return pred();
      };
      try {
        return await driver({
          events,
          seekTo: (s) => streamRef.current?.seekTo(s),
          setPaused: (p) =>
            setVideoHarness((h) => (h ? { ...h, paused: p } : h)),
          waitFor,
        });
      } finally {
        videoCbRef.current = {};
        setVideoHarness(null);
        await sleep(50); // let the component unmount / session tear down
      }
    },
    [],
  );

  // V1.10 - mount two <StreamingVideo>s concurrently under distinct keys and
  // drive them together. Each gets an independent VideoEvents accumulator so the
  // driver can assert both play AND that their cached ranges don't cross-talk.
  const withDualVideo = useCallback(
    async function <T>(
      a: StreamingVideoSource,
      b: StreamingVideoSource,
      driver: (h: {
        eventsA: VideoEvents;
        eventsB: VideoEvents;
        waitFor: (pred: () => boolean, timeoutMs: number) => Promise<boolean>;
      }) => Promise<T>,
    ): Promise<T> {
      const eventsA = freshVideoEvents();
      const eventsB = freshVideoEvents();
      dualCbRef.current = { a: makeVideoSink(eventsA), b: makeVideoSink(eventsB) };
      setDualHarness({ a, b });
      await sleep(50); // let both components mount
      const waitFor = async (pred: () => boolean, timeoutMs: number) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (pred()) return true;
          await sleep(100);
        }
        return pred();
      };
      try {
        return await driver({ eventsA, eventsB, waitFor });
      } finally {
        dualCbRef.current = { a: {}, b: {} };
        setDualHarness(null);
        await sleep(50); // let both components unmount / sessions tear down
      }
    },
    [],
  );

  // Fully cache an asset by streaming it in `full` mode until the whole file has
  // landed (or the stream ends). Used to prime warm/offline replay ops.
  const primeFullyCached = useCallback(
    async (id: VideoAssetId, cacheKey: string): Promise<VideoEvents> => {
      const source: StreamingVideoSource = {
        cacheKey,
        url: assetUrl(id),
        mimeType: VIDEO_ASSETS[id].mimeType,
        downloadMode: 'full',
      };
      return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
        await waitFor(
          () =>
            (events.totalSize > 0 && events.cachedBytes >= events.totalSize) ||
            events.ended,
          45000,
        );
        return events;
      });
    },
    [withVideo],
  );

  // Cold-play `url` with a `bitrate` cap that must pin the LOW rendition, then
  // assert (a) the low rendition's segments were fetched + cached and (b) the
  // HIGH rendition's segments were NEVER fetched from origin nor cached. Capping
  // *down* is deterministic (ExoPlayer setMaxVideoBitrate / AVPlayer
  // preferredPeakBitRate), so this is the stable direction - mirrors the web
  // core's V3.12/V3.12b. `lowNeedle`/`highNeedle` discriminate the rendition by
  // segment name (HLS: v240_/v480_; DASH video reps: seg_1_/seg_0_).
  const bitratePinsLowRendition = useCallback(
    async (spec: {
      url: string;
      format: 'hls' | 'dash';
      bitrate: string;
      lowNeedle: string;
      highNeedle: string;
      segExt: string;
    }): Promise<Result> => {
      await backend.clear();
      await ctlReset();
      const source: StreamingVideoSource = {
        cacheKey: spec.url,
        url: spec.url,
        format: spec.format,
        options: { bitrate: spec.bitrate },
      };
      return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
        const live = await waitFor(() => events.loaded && events.maxTime >= 1, 45000);
        let lowSegs = 0;
        const start = Date.now();
        while (Date.now() - start < 30000) {
          const members = await compositeList(backend, spec.url);
          lowSegs = members.filter(
            (m) => m.present && m.id.includes(spec.lowNeedle) && m.id.includes(spec.segExt),
          ).length;
          if (lowSegs >= 3) break;
          await sleep(500);
        }
        await sleep(1000);
        const ids = (await compositeList(backend, spec.url)).map((m) => m.id);
        lowSegs = ids.filter((i) => i.includes(spec.lowNeedle) && i.includes(spec.segExt)).length;
        const highSegs = ids.filter((i) => i.includes(spec.highNeedle) && i.includes(spec.segExt)).length;
        const highFetches = await ctlCountContains(spec.highNeedle);
        const lowFetches = await ctlCountContains(spec.lowNeedle);
        // ExoPlayer's HLS ABR fetches ONE high-rendition segment at startup (a
        // single probe) before the maxVideoBitrate cap settles it on the low
        // rendition; DASH (single manifest, no per-variant playlists) never
        // probes. So the invariant is NOT "zero high fetches" but: the LOW
        // rendition is fully cached (played) while the HIGH rendition never
        // becomes the sustained rendition (≤1 startup-probe segment). If the cap
        // were ignored, ExoPlayer would ramp to the high rendition and cache ≥3
        // of its segments.
        return {
          ok: live && lowSegs >= 3 && highSegs <= 1,
          data: {
            lowSegs,
            highSegs,
            lowFetches,
            highFetches,
            maxTime: events.maxTime,
            members: ids.slice(0, 12),
          },
        };
      });
    },
    [backend, withVideo],
  );

  const ops = [
    {
      id: 'get-miss',
      label: 'get (miss)',
      fn: async () => {
        await backend.clear();
        const r = await backend.get(TEST_URL_A);
        return { ok: !r.fromCache, data: { fromCache: r.fromCache, sizeBytes: r.sizeBytes } };
      },
    },
    {
      // What `<Image source={{ uri: src }} />` does, minus the rendering. The
      // C++ core reports a bare filesystem path, and React Native reads a
      // scheme-less URI as the name of a bundled drawable: it resolves to
      // `Uri.EMPTY`, warns `Image source "…" doesn't exist`, and draws a
      // transparent bitmap. Nothing throws, so only the loader can catch it.
      id: 'image-src-loads',
      label: 'image: src loads through RN Image',
      fn: async () => {
        const r = await backend.get(TEST_URL_PNG);
        const { width, height } = await imageSize(r.src);
        // The scheme is the platform's, not the library's: file-backed storage
        // hands back `file://`, the web hands back a `blob:` URL for the same
        // reason (`docs/node-src-contract.md`). Asserting `file://` outright is
        // what kept this op off web even after the awaited `src` started
        // resolving correctly there. What both platforms owe the caller is a
        // src an Image can actually load, which the dimensions below check.
        const scheme = Platform.OS === 'web' ? 'blob:' : 'file://';
        return {
          ok: r.src.startsWith(scheme) && width === 8 && height === 8,
          data: { src: r.src, width, height, expectedScheme: scheme },
        };
      },
    },
    {
      // `useCachedMedia` stamps `#v=<version>` onto the src so the loader
      // re-decodes after a revalidation instead of serving its own cached
      // bitmap. That only works if the fragment survives the trip to disk:
      // both platforms read the file through the fragment-free path component
      // (`Uri.getPath`, `URL.path`), and this is what says so on a device.
      id: 'image-src-loads-with-version-fragment',
      label: 'image: src#v= loads through RN Image',
      fn: async () => {
        const r = await backend.get(TEST_URL_PNG);
        const stamped = `${r.src}#v=${encodeURIComponent(`${Date.now()}:1`)}`;
        const { width, height } = await imageSize(stamped);
        return {
          ok: width === 8 && height === 8,
          data: { stamped, width, height },
        };
      },
    },
    {
      id: 'get-hit',
      label: 'get (hit)',
      fn: async () => {
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A);
        return { ok: r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      // The shape a native-only app has: `NativeMediaCache.create()` at startup,
      // the instance passed around by hand, nothing from `media-cache` - no
      // provider, no hooks, no JS engine. That app can install the binding on
      // its own (docs/react-native-core-peer-dependency.md §10), which is
      // checked at build time by `make verify-rn-standalone`; this proves the
      // same surface actually works on a device.
      id: 'native-only-standalone',
      label: 'native-only: NativeMediaCache.create, no provider',
      fn: async () => {
        if (Platform.OS === 'web') {
          return { ok: false, error: 'native-only op: there is no native module on web' };
        }
        const cache = await NativeMediaCache.create({ name: `standalone_${Date.now()}` });
        try {
          const miss = await cache.get(TEST_URL_A);
          const hit = await cache.get(TEST_URL_A);
          const has = await cache.has(TEST_URL_A);
          const bytes = await hit?.data();
          return {
            ok: miss?.fromCache === false && hit?.fromCache === true && has && !!bytes?.byteLength,
            data: {
              missFromCache: miss?.fromCache,
              hitFromCache: hit?.fromCache,
              has,
              byteLength: bytes?.byteLength ?? 0,
            },
          };
        } finally {
          await cache.destroy();
        }
      },
    },
    {
      id: 'has-true',
      label: 'has (true)',
      fn: async () => {
        await backend.get(TEST_URL_A);
        const v = await backend.has(TEST_URL_A);
        return { ok: v, data: { has: v } };
      },
    },
    {
      id: 'has-false',
      label: 'has (false)',
      fn: async () => {
        await backend.clear();
        const v = await backend.has('nonexistent-key');
        return { ok: !v, data: { has: v } };
      },
    },
    {
      id: 'invalidate',
      label: 'invalidate',
      fn: async () => {
        await backend.get(TEST_URL_A);
        await backend.invalidate(TEST_URL_A);
        const entry = await backend.getEntry(TEST_URL_A);
        return { ok: entry === null, data: { entryAfter: entry } };
      },
    },
    {
      id: 'clear',
      label: 'clear',
      fn: async () => {
        await backend.get(TEST_URL_A);
        await backend.get(TEST_URL_B);
        await backend.clear();
        const list = await backend.listAll();
        return { ok: list.length === 0, data: { count: list.length } };
      },
    },
    {
      id: 'prefetch-batch',
      label: 'prefetch (batch warms all)',
      fn: async () => {
        // Warm three URLs fire-and-forget through the unified backend, then
        // confirm every one is present and resolves from cache. Shared tags
        // apply to all three.
        await backend.clear();
        await backend.prefetch!([TEST_URL_A, TEST_URL_B, TEST_URL_C], {
          tags: ['feed'],
        });
        const has = await Promise.all(
          [TEST_URL_A, TEST_URL_B, TEST_URL_C].map((url) => backend.has(url)),
        );
        const a = await backend.get(TEST_URL_A);
        return {
          ok: has.every(Boolean) && a.fromCache === true,
          data: { has, fromCache: a.fromCache },
        };
      },
    },
    {
      id: 'prefetch-idempotent',
      label: 'prefetch (idempotent over fresh)',
      fn: async () => {
        // Warm once, then warming again over the fresh entry is a no-op; the
        // entry stays a cache hit throughout.
        await backend.clear();
        await backend.prefetch!(TEST_URL_A);
        await backend.prefetch!([TEST_URL_A]);
        const r = await backend.get(TEST_URL_A);
        return { ok: r.fromCache === true, data: { fromCache: r.fromCache } };
      },
    },
    {
      id: 'prefetch-item-cachekey',
      label: 'prefetch (per-item cacheKey)',
      fn: async () => {
        // A per-item cacheKey stores the URL under a custom key: present under
        // the key, absent under the URL-derived key.
        await backend.clear();
        await backend.prefetch!([
          { url: TEST_URL_A, options: { cacheKey: 'pf-custom-key' } },
        ]);
        const underKey = await backend.has('pf-custom-key');
        const underUrl = await backend.has(TEST_URL_A);
        return { ok: underKey && !underUrl, data: { underKey, underUrl } };
      },
    },
    {
      id: 'stats',
      label: 'stats',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const s = await backend.stats();
        return { ok: s.entryCount >= 1, data: s };
      },
    },
    {
      id: 'metrics',
      label: 'metrics',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        await backend.get(TEST_URL_A);
        const m = await backend.metrics();
        return {
          ok: m.totalRequests >= 2 && m.cacheHits >= 1,
          data: { totalRequests: m.totalRequests, cacheHits: m.cacheHits },
        };
      },
    },
    {
      // `getEntrySync` / `getMetadataSync` on `NativeMediaCache`: the JSI
      // index where it is installed, a blocking native call where it is not.
      // Both paths must answer what the async `getEntry` does, and `null` only
      // for a key that has no entry - never for want of JSI. The slow path is
      // forced by hiding `__mc_index` for the duration of two reads.
      id: 'native-sync-reads',
      label: 'native sync reads',
      fn: async (): Promise<Result> => {
        if (Platform.OS === 'web') return { ok: true, data: { _skipped: 'web' } };
        const mc = await NativeMediaCache.create({ name: `sync_reads_${Date.now()}` });
        const g = globalThis as { __mc_index?: unknown };
        const savedIndex = g.__mc_index;
        try {
          const url = `${TEST_SERVER}/text/sample?sync-reads=${Date.now()}`;
          const media = await mc.get(url);
          const cacheKey = media.cacheKey;
          const fromBridge = await mc.getEntry(cacheKey);
          const missingKey = `${cacheKey}#no-such-entry`;

          const indexInstalled = typeof savedIndex === 'object' && savedIndex !== null;
          const fast = mc.getEntrySync(cacheKey);
          const byUrl = mc.getMetadataSync(url);
          const fastMissing = mc.getEntrySync(missingKey);

          g.__mc_index = undefined;
          let slow: typeof fast = null;
          let slowMissing: typeof fast = null;
          try {
            slow = mc.getEntrySync(cacheKey);
            slowMissing = mc.getEntrySync(missingKey);
          } finally {
            g.__mc_index = savedIndex;
          }

          const sameAsBridge = (e: typeof fast): boolean =>
            !!e &&
            !!fromBridge &&
            e.cacheKey === fromBridge.cacheKey &&
            e.url === fromBridge.url &&
            e.cachedBytes === fromBridge.cachedBytes &&
            e.totalSize === fromBridge.totalSize &&
            e.complete === fromBridge.complete;
          const summary = (e: typeof fast) =>
            e ? { cacheKey: e.cacheKey, cachedBytes: e.cachedBytes, complete: e.complete } : null;

          return {
            ok:
              sameAsBridge(fast) &&
              sameAsBridge(byUrl) &&
              sameAsBridge(slow) &&
              fastMissing === null &&
              slowMissing === null,
            data: {
              indexInstalled,
              runtime: jsRuntime(),
              bridge: summary(fromBridge),
              fast: summary(fast),
              byUrl: summary(byUrl),
              slow: summary(slow),
              fastMissing,
              slowMissing,
            },
          };
        } finally {
          g.__mc_index = savedIndex;
          await mc.destroy();
        }
      },
    },
    {
      // The members both engines now carry under `MediaCache`, called on the
      // cache the factory built - no `.inner`, no cast. On web that is a
      // `JsMediaCache`, on iOS / Android a `NativeMediaCache`; the assertions
      // are the same because the contract is.
      id: 'shared-cache-surface',
      label: 'shared MediaCache surface',
      fn: async (): Promise<Result> => {
        await backend.clear();
        const stamp = Date.now();
        const urlA = `${TEST_SERVER}/text/sample?surface=a-${stamp}`;
        const urlB = `${TEST_SERVER}/text/sample?surface=b-${stamp}`;
        const urlC = `${TEST_SERVER}/text/sample?surface=c-${stamp}`;
        const keyA = (await backend.get(urlA, { tags: ['surface-tag'] })).cacheKey;
        const keyB = (await backend.get(urlB, { tags: ['surface-tag'] })).cacheKey;
        const keyC = (await backend.get(urlC)).cacheKey;

        const asyncEntry = await backend.getEntry(keyC);
        const syncEntry = backend.getEntrySync(keyC);
        const syncByUrl = backend.getMetadataSync(urlC);
        const syncMissing = backend.getEntrySync(`${keyC}#no-such-entry`);
        const totalSize = await backend.getTotalSize(keyC);
        const totalSizeMissing = await backend.getTotalSize(`${keyC}#no-such-entry`);
        const chunks = await backend.listChunks(keyC);

        await backend.pin(keyC);
        const pinned = (await backend.getEntry(keyC))?.pinned;
        await backend.unpin(keyC);
        const unpinned = (await backend.getEntry(keyC))?.pinned;

        const removedByTag = await backend.invalidateByTag('surface-tag');
        const tagGone = !(await backend.has(keyA)) && !(await backend.has(keyB));
        await backend.get(urlA);
        await backend.get(urlB);
        const removedMany = await backend.invalidateMany([keyA, keyB, `${keyA}#no-such-entry`]);

        await backend.flushIndex();
        const synced = await backend.sync();
        await backend.resetMetrics();
        const afterReset = await backend.metrics();

        const syncMatches =
          !!asyncEntry &&
          syncEntry?.cacheKey === asyncEntry.cacheKey &&
          syncEntry.cachedBytes === asyncEntry.cachedBytes &&
          syncByUrl?.cacheKey === asyncEntry.cacheKey;
        const syncCounts = ['orphanedEntries', 'orphanedFiles', 'removedFiles', 'repairedEntries']
          .every(k => typeof (synced as unknown as Record<string, unknown>)[k] === 'number');

        return {
          ok:
            syncMatches &&
            syncMissing === null &&
            totalSize === asyncEntry?.totalSize &&
            totalSizeMissing === -1 &&
            Array.isArray(chunks) &&
            pinned === true &&
            unpinned === false &&
            removedByTag === 2 &&
            tagGone &&
            removedMany === 2 &&
            syncCounts &&
            afterReset.totalRequests === 0 &&
            typeof backend.stream === 'function',
          data: {
            engine: backend instanceof NativeMediaCache ? 'native' : 'js',
            syncMatches,
            syncMissing,
            totalSize,
            entryTotalSize: asyncEntry?.totalSize,
            totalSizeMissing,
            chunkCount: chunks.length,
            pinned,
            unpinned,
            removedByTag,
            tagGone,
            removedMany,
            synced,
            totalRequestsAfterReset: afterReset.totalRequests,
            hasStream: typeof backend.stream === 'function',
          },
        };
      },
    },
    {
      // `MediaCache.create` from both packages - the binding's generated copy
      // and the core's - with a factory per platform. Each must build the
      // engine for the platform it runs on and never call the others' factory:
      // on a device the web factory would pull in the JS engine for nothing,
      // on web the native one would throw.
      id: 'media-cache-create-picks-engine',
      label: 'MediaCache.create picks the engine per platform',
      fn: async (): Promise<Result> => {
        const stamp = Date.now();
        const calls: string[] = [];
        const platforms = () => ({
          ios: () => {
            calls.push('ios');
            return NativeMediaCache.create({ name: `pick_ios_${stamp}` });
          },
          android: () => {
            calls.push('android');
            return NativeMediaCache.create({ name: `pick_android_${stamp}` });
          },
          web: () => {
            calls.push('web');
            return JsMediaCache.create({ name: `pick_web_${stamp}`, storage: new MemoryStorageAdapter() });
          },
        });
        const engineOf = (c: MediaCache) =>
          c instanceof NativeMediaCache ? 'native' : c instanceof JsMediaCache ? 'js' : 'other';
        const expected = Platform.OS === 'web' ? 'js' : 'native';

        const fromBinding = await MediaCache.create(platforms());
        const bindingCalls = calls.splice(0);
        const fromCore = await CoreMediaCache.create(platforms());
        const coreCalls = calls.splice(0);
        try {
          const bindingEngine = engineOf(fromBinding);
          const coreEngine = engineOf(fromCore);
          const onlyOwn = (c: string[]) => c.length === 1 && c[0] === Platform.OS;
          return {
            ok:
              bindingEngine === expected &&
              coreEngine === expected &&
              onlyOwn(bindingCalls) &&
              onlyOwn(coreCalls),
            data: { platform: Platform.OS, bindingEngine, coreEngine, bindingCalls, coreCalls },
          };
        } finally {
          await fromBinding.destroy();
          await fromCore.destroy();
        }
      },
    },
    {
      // Tier 3 - zero-copy index sharing via the `globalThis.__mc_index`
      // JSI host object. Verifies (a) the host object is installed on
      // native, and (b) an entry read synchronously through it matches
      // what `backend.getEntry()` returns over the bridge.
      id: 'tier3-jsi-index',
      label: 'tier3 jsi index',
      fn: async () => {
        // JSI host installation is LAZY - it only fires on the first body
        // read / put (via `tryInstallJSI`). The ops before this one only
        // hit `get`/`has`/etc., which never trigger install, so we force
        // it here with one throwaway body read. JSI globals (including
        // `__mc_index`) are process-wide, so this also lights up the path
        // for the main `backend` queried below.
        const warmupCache = await NativeMediaCache.create({ name: `tier3_warmup_${Date.now()}` });
        try {
          const w = await warmupCache.get(`${TEST_SERVER}/text/sample`);
          if (w) await w.text();
        } catch {
          // Warmup failure shouldn't mask the real assertion below.
        }

        try {
          const idx = (globalThis as { __mc_index?: {
            size(id: number): number;
            keys(id: number): string[];
            get(id: number, cacheKey: string): { cacheKey: string; cachedBytes: number; complete: boolean } | null;
            entries(id: number): Array<[string, unknown]>;
            stats(id: number): { entryCount: number; activeDownloads: number; queuedDownloads: number } | null;
            metrics(id: number): { totalRequests: number; cacheHits: number } | null;
          } }).__mc_index;
          const instanceId = nativeInstanceId(backend);
          const hasGetFn = !!idx && typeof idx.get === 'function';
          const installed = hasGetFn && instanceId != null;

          // On web (and any runtime without the JSI host object) the store
          // transparently uses the bridge mirror - report not-installed and
          // pass. The native Detox spec asserts `installed === true`.
          if (!installed) {
            return {
              ok: true,
              data: {
                installed: false,
                platform: Platform.OS,
                runtime: jsRuntime(),
                // Granular diagnostics to disambiguate a missing host object
                // from a missing instanceId.
                indexType: typeof idx,
                hasGetFn,
                instanceId: instanceId ?? null,
              },
            };
          }

          await backend.clear();
          const media = await backend.get(TEST_URL_A);
          const cacheKey = media.cacheKey;

          const fromIndex = idx!.get(instanceId!, cacheKey);
          const fromBridge = await backend.getEntry(cacheKey);
          const cacheKeys = idx!.keys(instanceId!);
          const size = idx!.size(instanceId!);

          const matches =
            !!fromIndex &&
            !!fromBridge &&
            fromIndex.cacheKey === fromBridge.cacheKey &&
            fromIndex.cachedBytes === fromBridge.cachedBytes &&
            fromIndex.complete === fromBridge.complete;

          // Aggregated stats/metrics parity: the JSI host fns must agree
          // with the bridge `stats()` / `metrics()` snapshots.
          const idxStats = idx!.stats(instanceId!);
          const idxMetrics = idx!.metrics(instanceId!);
          const bridgeStats = await backend.stats();
          const bridgeMetrics = await backend.metrics();
          const statsMatch =
            !!idxStats &&
            idxStats.entryCount === bridgeStats.entryCount;
          const metricsMatch =
            !!idxMetrics &&
            idxMetrics.totalRequests === bridgeMetrics.totalRequests &&
            idxMetrics.cacheHits === bridgeMetrics.cacheHits;

          return {
            ok:
              installed && matches && cacheKeys.includes(cacheKey) && size >= 1 &&
              statsMatch && metricsMatch,
            data: {
              installed: true,
              runtime: jsRuntime(),
              cacheKey,
              size,
              keyPresent: cacheKeys.includes(cacheKey),
              indexBytes: fromIndex?.cachedBytes,
              bridgeBytes: fromBridge?.cachedBytes,
              statsMatch,
              metricsMatch,
              indexEntryCount: idxStats?.entryCount,
              bridgeEntryCount: bridgeStats.entryCount,
              indexTotalRequests: idxMetrics?.totalRequests,
              bridgeTotalRequests: bridgeMetrics.totalRequests,
            },
          };
        } finally {
          await warmupCache.destroy().catch(() => {});
        }
      },
    },
    {
      // Bridge-free download (JS core): the engine routes an eligible download
      // through the adapter's native `downloadToStorage` instead of
      // `Fetcher → write`, so payload bytes never cross `write()`.
      id: 'js-native-download',
      label: 'js native download: downloadToStorage path taken',
      fn: async () => {
        const inst = makeInstrumentedStorage();
        const cacheName = `native_dl_${Date.now()}`;
        const cache = new JsMediaCache({
          name: cacheName,
          storage: inst.adapter,
        });
        try {
          // Passing onProgress makes the engine wire a key-scoped progress
          // forwarder, which threads through `downloadToStorage`'s onProgress -
          // proving native progress is reported back to JS without the payload.
          let progressEvents = 0;
          const media = await cache.get(TEST_URL_A, {
            onProgress: () => {
              progressEvents++;
            },
          });
          const sk = nsKey(cacheName, media.cacheKey);
          const stored = inst.store.get(sk);
          const ok =
            inst.downloadCount === 1 &&
            inst.writeCountFor(sk) === 0 &&
            inst.progressSeen >= 1 &&
            progressEvents >= 1 &&
            !!stored &&
            stored.byteLength > 0 &&
            stored.byteLength === media.sizeBytes;
          return {
            ok,
            data: {
              platform: Platform.OS,
              downloadCount: inst.downloadCount,
              payloadWrites: inst.writeCountFor(sk),
              progressSeen: inst.progressSeen,
              progressEvents,
              sizeBytes: media.sizeBytes,
              storedBytes: stored?.byteLength ?? 0,
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      // Eligibility gate #2 - a custom `Fetcher` disables the native path
      // (it would otherwise bypass the user's transport seam).
      id: 'js-native-download-fallback-fetcher',
      label: 'js native download: falls back when custom fetcher set',
      fn: async () => {
        const inst = makeInstrumentedStorage();
        let fetcherCalls = 0;
        const cacheName = `native_dl_fetcher_${Date.now()}`;
        const cache = new JsMediaCache({
          name: cacheName,
          storage: inst.adapter,
          request: (url, init) => {
            fetcherCalls++;
            return fetch(url, init as RequestInit);
          },
        });
        try {
          const media = await cache.get(TEST_URL_A);
          const sk = nsKey(cacheName, media.cacheKey);
          const ok =
            inst.downloadCount === 0 &&
            fetcherCalls >= 1 &&
            inst.writeCountFor(sk) === 1;
          return {
            ok,
            data: {
              platform: Platform.OS,
              downloadCount: inst.downloadCount,
              fetcherCalls,
              payloadWrites: inst.writeCountFor(sk),
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      // Eligibility gate #3 - a `cacheWillWrite` plugin disables the native
      // path (bytes must enter the JS heap so the plugin can rewrite them).
      id: 'js-native-download-fallback-plugin',
      label: 'js native download: falls back when cacheWillWrite plugin set',
      fn: async () => {
        const inst = makeInstrumentedStorage();
        let transformCalls = 0;
        const plugin: MediaCachePlugin = {
          type: 'noop-rewriter',
          cacheWillWrite: (_ctx, data) => {
            transformCalls++;
            return data;
          },
        };
        const cacheName = `native_dl_plugin_${Date.now()}`;
        const cache = new JsMediaCache({
          name: cacheName,
          storage: inst.adapter,
          plugins: [plugin],
        });
        try {
          const media = await cache.get(TEST_URL_A);
          const sk = nsKey(cacheName, media.cacheKey);
          const ok =
            inst.downloadCount === 0 &&
            transformCalls >= 1 &&
            inst.writeCountFor(sk) === 1;
          return {
            ok,
            data: {
              platform: Platform.OS,
              downloadCount: inst.downloadCount,
              transformCalls,
              payloadWrites: inst.writeCountFor(sk),
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      // Non-2xx on the native path: the partial/error file written to disk
      // must be deleted, and the get() rejected (no orphan entry).
      id: 'js-native-download-non2xx',
      label: 'js native download: non-2xx cleans up and rejects',
      fn: async () => {
        const inst = makeInstrumentedStorage();
        const cache = new JsMediaCache({
          name: `native_dl_404_${Date.now()}`,
          storage: inst.adapter,
        });
        const missUrl = `${TEST_SERVER}/this-path-does-not-exist`;
        try {
          let threw = false;
          try {
            await cache.get(missUrl);
          } catch {
            threw = true;
          }
          const cacheKeys = await inst.adapter.listCacheKeys();
          const orphan = cacheKeys.some((k) => k.includes('this-path-does-not-exist'));
          return {
            ok: threw && inst.downloadCount === 1 && !orphan,
            data: {
              platform: Platform.OS,
              threw,
              downloadCount: inst.downloadCount,
              orphan,
              keyCount: cacheKeys.length,
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      // Real-adapter coverage: drives the JS core through the actual
      // `ExpoStorageAdapter` + `expo-file-system`, so `downloadAsync` genuinely
      // streams the body to disk via native code (no in-memory test double).
      // Verifies the file lands on disk at the expected path with the right
      // size and byte-identical contents. (blob-util / RNFS aren't installed
      // in this app; their wiring is covered by package unit tests.)
      id: 'expo-native-download',
      label: 'expo native download: real downloadAsync streams to disk',
      fn: async () => {
        if (Platform.OS === 'web') {
          // expo-file-system has no real on-disk download on web; the native
          // specs assert the real path. Report skipped + pass on web.
          return { ok: true, data: { skipped: true, platform: 'web' } };
        }
        const adapter = new ExpoStorageAdapter({
          fs: ExpoFileSystem as unknown as ExpoFS,
          subdir: `expo_dl_${Date.now()}`,
        });
        const cacheName = `expo_dl_${Date.now()}`;
        const cache = new JsMediaCache({
          name: cacheName,
          storage: adapter,
        });
        try {
          const media = await cache.get(TEST_URL_A);
          const sk = nsKey(cacheName, media.cacheKey);
          const filePath = adapter.getFilePath(sk);
          const info = await ExpoFileSystem.getInfoAsync(filePath);
          // Read the bytes back through the adapter to confirm correctness.
          const buf = await adapter.read(sk);
          const ok =
            info.exists === true &&
            (info as { size?: number }).size === media.sizeBytes &&
            media.sizeBytes > 0 &&
            !!buf &&
            buf.byteLength === media.sizeBytes;
          return {
            ok,
            data: {
              platform: Platform.OS,
              exists: info.exists,
              fileSize: (info as { size?: number }).size ?? 0,
              sizeBytes: media.sizeBytes,
              readBytes: buf?.byteLength ?? 0,
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      // Real-adapter coverage: drives the JS core through the actual
      // `BlobUtilStorageAdapter` + `react-native-blob-util`, so the response
      // body streams to disk via native `config({ path }).fetch()` - no
      // in-memory test double. Native libs are lazy-required so the web bundle
      // (which has no native module) never evaluates them.
      id: 'blobutil-native-download',
      label: 'blob-util native download: real fetch-to-disk streams bytes',
      fn: async () => {
        if (Platform.OS === 'web') {
          return { ok: true, data: { skipped: true, platform: 'web' } };
        }
        const ReactNativeBlobUtil = require('react-native-blob-util').default;
        const adapter = new BlobUtilStorageAdapter({
          blobUtil: ReactNativeBlobUtil,
          subdir: `bu_dl_${Date.now()}`,
        });
        const cacheName = `bu_dl_${Date.now()}`;
        const cache = new JsMediaCache({
          name: cacheName,
          storage: adapter,
        });
        try {
          // Progress is recorded but not asserted: a 20 KB file over localhost
          // may complete in a single chunk with no intermediate progress tick.
          let progressEvents = 0;
          const media = await cache.get(TEST_URL_A, {
            onProgress: () => {
              progressEvents++;
            },
          });
          const sk = nsKey(cacheName, media.cacheKey);
          const filePath = adapter.getFilePath(sk);
          const exists = await ReactNativeBlobUtil.fs.exists(filePath);
          const stat = exists ? await ReactNativeBlobUtil.fs.stat(filePath) : null;
          const fileSize = stat ? Number(stat.size) : 0;
          const buf = await adapter.read(sk);
          const ok =
            exists === true &&
            fileSize === media.sizeBytes &&
            media.sizeBytes > 0 &&
            !!buf &&
            buf.byteLength === media.sizeBytes;
          return {
            ok,
            data: {
              platform: Platform.OS,
              exists,
              fileSize,
              sizeBytes: media.sizeBytes,
              readBytes: buf?.byteLength ?? 0,
              progressEvents,
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      // Real-adapter coverage: drives the JS core through the actual
      // `RNFSStorageAdapter` + `@dr.pogodin/react-native-fs` (the new-arch
      // compatible RNFS fork; same classic API the adapter expects). The body
      // streams to disk via native `downloadFile`.
      id: 'rnfs-native-download',
      label: 'rnfs native download: real downloadFile streams bytes',
      fn: async () => {
        if (Platform.OS === 'web') {
          return { ok: true, data: { skipped: true, platform: 'web' } };
        }
        const RNFS = require('@dr.pogodin/react-native-fs');
        const adapter = new RNFSStorageAdapter({
          fs: RNFS,
          subdir: `rnfs_dl_${Date.now()}`,
        });
        const cacheName = `rnfs_dl_${Date.now()}`;
        const cache = new JsMediaCache({
          name: cacheName,
          storage: adapter,
        });
        try {
          let progressEvents = 0;
          const media = await cache.get(TEST_URL_A, {
            onProgress: () => {
              progressEvents++;
            },
          });
          const sk = nsKey(cacheName, media.cacheKey);
          const filePath = adapter.getFilePath(sk);
          const exists = await RNFS.exists(filePath);
          const stat = exists ? await RNFS.stat(filePath) : null;
          const fileSize = stat ? Number(stat.size) : 0;
          const buf = await adapter.read(sk);
          const ok =
            exists === true &&
            fileSize === media.sizeBytes &&
            media.sizeBytes > 0 &&
            !!buf &&
            buf.byteLength === media.sizeBytes;
          return {
            ok,
            data: {
              platform: Platform.OS,
              exists,
              fileSize,
              sizeBytes: media.sizeBytes,
              readBytes: buf?.byteLength ?? 0,
              progressEvents,
            },
          };
        } finally {
          await cache.destroy().catch(() => {});
        }
      },
    },
    {
      id: 'events',
      label: 'events',
      fn: async () => {
        await backend.clear();
        const events: string[] = [];
        const waiter = backend
          .once('downloadCompleted', { timeoutMs: 2000 })
          .then(() => events.push('downloadCompleted'))
          .catch(() => {});
        await backend.get(TEST_URL_A);
        await waiter;
        return { ok: events.length >= 1, data: { events } };
      },
    },
    {
      id: 'list',
      label: 'list',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        await backend.get(TEST_URL_B);
        const list = await backend.listAll();
        return {
          ok: list.length === 2,
          data: { count: list.length, cacheKeys: list.map((e) => e.cacheKey) },
        };
      },
    },
    {
      id: 'get-entry',
      label: 'getEntry returns metadata for cached key',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const entry = await backend.getEntry(TEST_URL_A);
        const missing = await backend.getEntry('https://example.com/no-such-thing.bin');
        return {
          ok: entry != null && entry.cacheKey === TEST_URL_A && entry.totalSize > 0 && entry.complete && missing == null,
          data: { cacheKey: entry?.cacheKey, totalSize: entry?.totalSize, complete: entry?.complete, missing },
        };
      },
    },
    {
      id: 'network-only',
      label: 'strategy: network-only',
      fn: async () => {
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'network-only' });
        return { ok: !r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      // Nothing is written; the body is read from memory. Native `src` is a
      // `blob:` URL (iOS) or `content://` URI (Android); release frees it.
      id: 'network-only-body',
      label: 'network-only: in-memory body + release',
      fn: async () => {
        await backend.invalidate(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'network-only' });
        const bytes = (await r.data()).byteLength;
        const stored = await backend.has(TEST_URL_A);
        const scheme = r.src === '' ? '' : r.src.split(':')[0];
        await backend.release(r.cacheKey);
        const readAfterRelease = await r.data().then(
          () => 'ok',
          () => 'rejected',
        );
        return {
          ok: !r.fromCache && !stored && r.sizeBytes > 0 && bytes === r.sizeBytes,
          data: { scheme, bytes, sizeBytes: r.sizeBytes, stored, readAfterRelease },
        };
      },
    },
    {
      id: 'eviction',
      label: 'eviction',
      fn: async () => {
        const smallCache = await createTestCache({
          name: 'eviction_test',
          maxSizeBytes: 50 * 1024,
        });
        try {
          await smallCache.get(TEST_URL_A);
          await smallCache.get(TEST_URL_B);
          await smallCache.get(TEST_URL_C);
          const s = await smallCache.stats();
          const maxSize = 50 * 1024;
          return {
            ok: s.totalSizeBytes <= maxSize,
            data: { totalSize: s.totalSizeBytes, maxSize },
          };
        } finally {
          await smallCache.destroy();
        }
      },
    },
    {
      id: 'ttl-expire',
      label: 'TTL: ttl=0 expires',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A, { ttl: 0 });
        const r2 = await backend.get(TEST_URL_A);
        return { ok: !r2.fromCache, data: { fromCache: r2.fromCache } };
      },
    },
    {
      id: 'network-first',
      label: 'strategy: network-first',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'network-first' });
        const hasEntry = await backend.has(TEST_URL_A);
        return { ok: hasEntry, data: { fromCache: r.fromCache, hasEntry } };
      },
    },
    {
      id: 'network-first-fallback-after',
      label: 'strategy: NetworkFirst({ fallbackAfterMs }) answers from cache when the network is slow',
      fn: async () => {
        await backend.clear();
        // The server holds every request to this URL for 2.5 s; the first one fills the cache.
        const url = `${TEST_URL_A}?__delay_ms=2500`;
        await backend.get(url);
        const started = Date.now();
        const r = await backend.get(url, { strategy: new NetworkFirst({ fallbackAfterMs: 300 }) });
        const elapsedMs = Date.now() - started;
        return { ok: r.fromCache && elapsedMs < 2000, data: { fromCache: r.fromCache, elapsedMs } };
      },
    },
    {
      id: 'cache-only',
      label: 'strategy: cache-only',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'cache-only' });
        return { ok: r.fromCache, data: { fromCache: r.fromCache } };
      },
    },
    {
      id: 'invalidate-by-tag',
      label: 'invalidateByTag',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A, { tags: ['group-a'] });
        await backend.get(TEST_URL_B, { tags: ['group-a'] });
        await backend.get(TEST_URL_C, { tags: ['group-b'] });
        const removed = await backend.invalidateByTag('group-a');
        const list = await backend.listAll();
        return { ok: list.length === 1, data: { removed, remaining: list.length } };
      },
    },
    {
      id: 'sync',
      label: 'sync',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const syncResult = await backend.sync();
        return { ok: true, data: syncResult };
      },
    },
    {
      id: 'swr',
      label: 'SWR: stale-in-window returns cached',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/stale-in-window`;
        await backend.invalidate(url);
        const r1 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        const r2 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        return { ok: r2.fromCache === true, data: { firstFromCache: r1.fromCache, secondFromCache: r2.fromCache } };
      },
    },
    {
      id: 'swr-fresh-no-network',
      label: 'SWR: fresh entry - no background revalidation',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/fresh`;
        await backend.invalidate(url);
        const r1 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        const r2 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        return { ok: !r1.fromCache && r2.fromCache, data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache } };
      },
    },
    {
      id: 'swr-stale-revalidate-304',
      label: 'SWR: stale in window, 304 refreshes TTL',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/stale-in-window`;
        await backend.invalidate(url);
        const r1 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        const initialSize = r1.sizeBytes;
        const r2 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        await new Promise(r => setTimeout(r, 2000));
        const r3 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        return {
          ok: r2.fromCache && r3.fromCache && r3.sizeBytes === initialSize,
          data: { r2Cache: r2.fromCache, r3Cache: r3.fromCache, initialSize, r3Size: r3.sizeBytes },
        };
      },
    },
    {
      id: 'swr-stale-revalidate-200',
      label: 'SWR: stale in window, 200 updates data',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/changed`;
        await backend.invalidate(url);
        const r1 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        const v1Size = r1.sizeBytes;
        const r2 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        await new Promise(r => setTimeout(r, 2000));
        const r3 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        return {
          ok: r2.fromCache && r3.fromCache && r3.sizeBytes !== v1Size,
          data: { r2Cache: r2.fromCache, r3Cache: r3.fromCache, v1Size, v2Size: r3.sizeBytes },
        };
      },
    },
    {
      id: 'swr-too-stale',
      label: 'SWR: too-stale triggers blocking fetch',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/too-stale`;
        await backend.invalidate(url);
        const r1 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        const r2 = await backend.get(url, { strategy: 'stale-while-revalidate' });
        return {
          ok: !r1.fromCache && !r2.fromCache,
          data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache },
        };
      },
    },
    {
      id: 'pin-unpin',
      label: 'pin/unpin',
      fn: async () => {
        await backend.clear();
        const getResult = await backend.get(TEST_URL_A);
        const cacheKey = getResult?.cacheKey ?? TEST_URL_A;
        const exists = await backend.has(cacheKey);
        if (!exists) return { ok: false, error: 'entry not found after get' };
        await backend.pin(cacheKey);
        const entryPinned = await backend.getEntry(cacheKey);
        await backend.unpin(cacheKey);
        const entryUnpinned = await backend.getEntry(cacheKey);
        const pinOk = entryPinned?.pinned === true;
        const unpinOk = entryUnpinned?.pinned === false;
        return {
          ok: pinOk && unpinOk,
          data: {
            pinned: entryPinned?.pinned,
            unpinned: entryUnpinned?.pinned,
            cacheKey,
          },
        };
      },
    },
    {
      id: 'cache-key',
      label: 'cacheKey: custom logical key groups URLs',
      fn: async () => {
        // Two different URLs sharing the same logical cacheKey should
        // resolve to the same entry (second get is a hit).
        await backend.clear();
        const cacheKey = 'custom-logical-key-1';
        const r1 = await backend.get(TEST_URL_A, { cacheKey: cacheKey });
        const r2 = await backend.get(TEST_URL_B, { cacheKey: cacheKey });
        const hasByKey = await backend.has(cacheKey);
        const hasByUrlA = await backend.has(TEST_URL_A);
        const list = await backend.listAll();
        return {
          ok: !r1.fromCache && r2.fromCache && hasByKey && !hasByUrlA && list.length === 1,
          data: {
            r1FromCache: r1.fromCache,
            r2FromCache: r2.fromCache,
            hasByKey,
            hasByUrlA,
            entryCount: list.length,
          },
        };
      },
    },
    {
      id: 'default-strategy',
      label: 'strategy: network-first applied at cache level',
      fn: async () => {
        // A cache created with strategy 'network-first' should hit
        // the network on every bare get(), even when an entry is cached.
        const nfCache = await createTestCache({
          name: 'default_strategy_test',
          strategy: 'network-first',
        });
        try {
          await nfCache.clear();
          const r1 = await nfCache.get(TEST_URL_A);
          const r2 = await nfCache.get(TEST_URL_A);
          const hasEntry = await nfCache.has(TEST_URL_A);
          return {
            ok: !r1.fromCache && !r2.fromCache && hasEntry,
            data: {
              r1FromCache: r1.fromCache,
              r2FromCache: r2.fromCache,
              hasEntry,
            },
          };
        } finally {
          await nfCache.destroy();
        }
      },
    },
    {
      id: 'cache-layout-naming',
      label: 'layout: flat + naming: uuid applied at cache level',
      fn: async (): Promise<Result> => {
        // On web the entry lives in a memory adapter and src is a blob URL,
        // so there is no on-disk path to inspect.
        if (Platform.OS === 'web') return { ok: true, data: { _skipped: 'web' } };
        // The defaults (mirror + original) would store /image/a as
        // <root>/<host>/image/a, so both checks fail if either setting is
        // dropped on the way to the native cache.
        const lnCache = await createTestCache({
          name: 'layout_naming_test',
          layout: 'flat',
          naming: 'uuid',
        });
        try {
          await lnCache.clear();
          const r = await lnCache.get(TEST_URL_A);
          const path = decodeURIComponent(r.src.replace(/^file:\/\//, ''));
          const filename = path.slice(path.lastIndexOf('/') + 1);
          const uuidNamed = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(filename);
          const flat = !path.includes('/image/');
          return { ok: uuidNamed && flat, data: { path, uuidNamed, flat } };
        } finally {
          await lnCache.destroy();
        }
      },
    },
    {
      id: 'event-types',
      label: 'events: multiple types fire on expected operations',
      fn: async () => {
        await backend.clear();
        const seen = new Set<string>();
        const unsubs = [
          backend.on('cacheMiss', () => seen.add('cacheMiss')),
          backend.on('downloadStarted', () => seen.add('downloadStarted')),
          backend.on('downloadCompleted', () => seen.add('downloadCompleted')),
          backend.on('cacheHit', () => seen.add('cacheHit')),
          backend.on('cacheCleared', () => seen.add('cacheCleared')),
        ];
        try {
          // miss → downloadStarted → downloadCompleted
          await backend.get(TEST_URL_A);
          // hit
          await backend.get(TEST_URL_A);
          // clear
          await backend.clear();
          // Give native events a moment to flush.
          await new Promise((r) => setTimeout(r, 500));
          const required = ['cacheMiss', 'downloadStarted', 'downloadCompleted', 'cacheHit', 'cacheCleared'];
          const missing = required.filter((t) => !seen.has(t));
          return {
            ok: missing.length === 0,
            data: { seen: Array.from(seen), missing },
          };
        } finally {
          for (const u of unsubs) u();
        }
      },
    },
    {
      id: 'sync-events',
      label: 'events: cacheSyncCompleted fires on sync()',
      fn: async () => {
        const mcCache = await createTestCache({ name: 'sync_events_test' });
        try {
          let syncEvents = 0;
          const unsubscribe = mcCache.on('cacheSyncCompleted', () => {
            syncEvents += 1;
          });
          try {
            await mcCache.get(TEST_URL_A);
            await mcCache.sync();
            await new Promise((r) => setTimeout(r, 500));
            return {
              ok: syncEvents >= 1,
              data: { syncEvents },
            };
          } finally {
            unsubscribe();
          }
        } finally {
          await mcCache.destroy();
        }
      },
    },
    {
      id: 'event-burst',
      label: 'events: burst of N concurrent gets - no drops, per-key ordering',
      fn: async () => {
        // Fire a burst of concurrent get()s and verify:
        //   1. `downloadCompleted` count matches the request count (no drops).
        //   2. For each key, `downloadStarted` precedes `downloadCompleted`
        //      in event stream order (per-key ordering preserved across the
        //      native → RN bridge).
        //   3. The final `list()` contains all N entries (C++ index stayed
        //      in sync with the stream).
        await backend.clear();
        const N = 20;
        const events: Array<{ type: string; cacheKey: string; at: number }> = [];
        const push = (type: string, cacheKey: string) =>
          events.push({ type, cacheKey, at: events.length });
        const unsubs = [
          backend.on('downloadStarted', (e) => push('downloadStarted', e.cacheKey)),
          backend.on('downloadCompleted', (e) => push('downloadCompleted', e.cacheKey)),
          backend.on('cacheMiss', (e) => push('cacheMiss', e.cacheKey)),
        ];
        try {
          const urls = Array.from(
            { length: N },
            (_, i) => `${TEST_SERVER}/image/a?burst=${i}`,
          );
          await Promise.all(urls.map((u) => backend.get(u)));
          await new Promise((r) => setTimeout(r, 750));

          const completedCount = events.filter(
            (e) => e.type === 'downloadCompleted',
          ).length;
          const startedCount = events.filter(
            (e) => e.type === 'downloadStarted',
          ).length;

          // Per-key ordering: downloadStarted index < downloadCompleted index.
          const violations: string[] = [];
          for (const url of urls) {
            const startIdx = events.findIndex(
              (e) => e.type === 'downloadStarted' && e.cacheKey === url,
            );
            const compIdx = events.findIndex(
              (e) => e.type === 'downloadCompleted' && e.cacheKey === url,
            );
            if (startIdx >= 0 && compIdx >= 0 && startIdx >= compIdx) {
              violations.push(url);
            }
          }

          const list = await backend.listAll();
          return {
            ok:
              completedCount === N &&
              list.length === N &&
              violations.length === 0,
            data: {
              expectedN: N,
              completedCount,
              startedCount,
              listCount: list.length,
              orderingViolations: violations.length,
              totalEvents: events.length,
            },
          };
        } finally {
          for (const u of unsubs) u();
        }
      },
    },
    {
      id: 'event-stress-consistency',
      label:
        'Event stress: BackendCacheStore snapshot stays consistent with native index under mixed burst',
      fn: async () => {
        // Closes the TEST_MATRIX §P1.5 gap "JS snapshot matches C++ index
        // after burst of events". Does a mixed-burst (downloads + hits) at
        // high concurrency and asserts that every layer - event stream,
        // BackendCacheStore snapshot, and native list()/metrics() - agrees
        // on what happened. Complements `event-burst`, which only checks
        // download events and native list size.
        await backend.clear();
        const N = 30; // distinct keys
        const K = 4;  // gets per key (1 download + K-1 cache hits)

        const events: Array<{ type: string; cacheKey: string }> = [];
        const unsubs = [
          backend.on('downloadStarted', (e) =>
            events.push({ type: 'downloadStarted', cacheKey: e.cacheKey }),
          ),
          backend.on('downloadCompleted', (e) =>
            events.push({ type: 'downloadCompleted', cacheKey: e.cacheKey }),
          ),
          backend.on('cacheHit', (e) =>
            events.push({ type: 'cacheHit', cacheKey: e.cacheKey }),
          ),
        ];

        const store = createBackendCacheStore(backend);
        try {
          const urls = Array.from(
            { length: N },
            (_, i) => `${TEST_SERVER}/image/a?stress=${i}`,
          );

          const phase1 = await Promise.all(urls.map((u) => backend.get(u)));
          const phase1Hits = phase1.filter((r) => r.fromCache).length;

          const hitCalls: ReturnType<typeof backend.get>[] = [];
          for (let k = 0; k < K - 1; k++) {
            for (const u of urls) hitCalls.push(backend.get(u));
          }
          const phase2 = await Promise.all(hitCalls);
          const phase2Misses = phase2.filter((r) => !r.fromCache).length;

          const deadline = Date.now() + 5000;
          let lastSnap = store.getSnapshot();
          let nativeList = await backend.listAll();
          let nativeMetrics = await backend.metrics();
          while (Date.now() < deadline) {
            lastSnap = store.getSnapshot();
            nativeList = await backend.listAll();
            nativeMetrics = await backend.metrics();
            const jsEntryCount = Object.keys(lastSnap.entries).length;
            const completed = events.filter(
              (e) => e.type === 'downloadCompleted',
            ).length;
            const hits = events.filter((e) => e.type === 'cacheHit').length;
            if (
              jsEntryCount === N &&
              jsEntryCount === nativeList.length &&
              completed === N &&
              hits >= N * (K - 1) &&
              lastSnap.metrics.totalRequests ===
                nativeMetrics.totalRequests
            ) {
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }

          const downloadStartedCount = events.filter(
            (e) => e.type === 'downloadStarted',
          ).length;
          const downloadCompletedCount = events.filter(
            (e) => e.type === 'downloadCompleted',
          ).length;
          const cacheHitCount = events.filter(
            (e) => e.type === 'cacheHit',
          ).length;

          // Per-key coverage. The native bridge refcounts callbacks per
          // (instance, eventType), so each real C++ event is delivered to
          // every JS subscriber exactly once - counts should equal N (or
          // N*(K-1) for cacheHit) regardless of how many listeners are
          // installed. If that ever regresses, these checks catch drops
          // while the stricter count asserts catch duplicates.
          const startedCacheKeys = new Set(
            events.filter((e) => e.type === 'downloadStarted').map((e) => e.cacheKey),
          );
          const completedCacheKeys = new Set(
            events.filter((e) => e.type === 'downloadCompleted').map((e) => e.cacheKey),
          );
          const hitCacheKeys = new Set(
            events.filter((e) => e.type === 'cacheHit').map((e) => e.cacheKey),
          );
          const missingStarted = urls.filter((u) => !startedCacheKeys.has(u));
          const missingCompleted = urls.filter((u) => !completedCacheKeys.has(u));
          const missingHit = urls.filter((u) => !hitCacheKeys.has(u));

          const orderingViolations: string[] = [];
          for (const url of urls) {
            const startIdx = events.findIndex(
              (e) => e.type === 'downloadStarted' && e.cacheKey === url,
            );
            const compIdx = events.findIndex(
              (e) => e.type === 'downloadCompleted' && e.cacheKey === url,
            );
            const firstHitIdx = events.findIndex(
              (e) => e.type === 'cacheHit' && e.cacheKey === url,
            );
            if (startIdx < 0 || compIdx < 0) {
              orderingViolations.push(`${url}: missing start/complete`);
              continue;
            }
            if (startIdx >= compIdx) {
              orderingViolations.push(`${url}: started@${startIdx} >= completed@${compIdx}`);
            }
            if (firstHitIdx >= 0 && firstHitIdx <= compIdx) {
              orderingViolations.push(
                `${url}: hit@${firstHitIdx} fired before complete@${compIdx}`,
              );
            }
          }

          const jsEntryCount = Object.keys(lastSnap.entries).length;
          const jsTotalRequests = lastSnap.metrics.totalRequests;
          const nativeEntryCount = nativeList.length;
          const nativeTotalRequests = nativeMetrics.totalRequests;
          const entriesMatch = jsEntryCount === nativeEntryCount;
          const metricsMatch = jsTotalRequests === nativeTotalRequests;
          const allJsCacheKeysInNative = urls.every((u) =>
            nativeList.some((e) => e.cacheKey === u),
          );
          const allNativeCacheKeysInJs = urls.every((u) => !!lastSnap.entries[u]);

          return {
            ok:
              phase1Hits === 0 &&
              phase2Misses === 0 &&
              // No drops: every URL must appear in every event stream
              missingStarted.length === 0 &&
              missingCompleted.length === 0 &&
              missingHit.length === 0 &&
              // Exact counts: refcounted native subs must deliver each real
              // C++ event exactly once per JS subscriber. Regressions that
              // re-introduce per-subscriber native fan-out will trip this.
              downloadStartedCount === N &&
              downloadCompletedCount === N &&
              cacheHitCount === N * (K - 1) &&
              orderingViolations.length === 0 &&
              entriesMatch &&
              metricsMatch &&
              allJsCacheKeysInNative &&
              allNativeCacheKeysInJs &&
              jsEntryCount === N,
            data: {
              distinctCacheKeys: N,
              opsPerKey: K,
              totalOps: N * K,
              phase1Hits,
              phase2Misses,
              downloadStartedCount,
              downloadCompletedCount,
              cacheHitCount,
              totalEvents: events.length,
              missingStarted: missingStarted.length,
              missingCompleted: missingCompleted.length,
              missingHit: missingHit.length,
              orderingViolations: orderingViolations.length,
              orderingSample: orderingViolations.slice(0, 3),
              jsEntryCount,
              nativeEntryCount,
              jsTotalRequests,
              nativeTotalRequests,
              entriesMatch,
              metricsMatch,
              allJsCacheKeysInNative,
              allNativeCacheKeysInJs,
            },
          };
        } finally {
          for (const u of unsubs) u();
          store.destroy();
        }
      },
    },
    {
      id: 'event-cold-fanin',
      label:
        '§P1.5g: K parallel gets on SAME cold URL - 1 fetch / 1 download lifecycle / K mediaRequested+cacheMiss',
      fn: async () => {
        // Closes the bridge-level gap for §P1.5g "deduplicate work, not
        // observability". Fires K concurrent get() calls on the same cold
        // URL and asserts that:
        //   - Exactly 1 HTTP request reaches the test server
        //     (confirmed by /_counts endpoint).
        //   - Exactly 1 downloadStarted / downloadCompleted / cacheStored
        //     event is emitted at the JS bridge side (per-work).
        //   - K mediaRequested and K cacheMiss events are emitted at the
        //     JS bridge side (per-caller).
        //   - All K callers resolve with the same cached result.
        //
        // We tag the URL with a unique token and __delay_ms=200 so the
        // leader's HTTP fetch is parked long enough for the K-1 follower
        // callers to subscribe to the shared in-flight promise inside the
        // native leader gate (otherwise a too-fast leader would cause
        // stragglers to observe cacheHit instead of cacheMiss).
        await backend.clear();
        const K = 5;
        const token = `cold-fanin-${Date.now()}`;
        const url = `${TEST_SERVER}/image/a?${token}=1&__delay_ms=200`;

        const resetResp = await fetch(`${TEST_SERVER}/_counts/reset`, {
          method: 'POST',
        });
        if (!resetResp.ok) throw new Error('counter reset failed');

        const counters = {
          mediaRequested: 0,
          downloadStarted: 0,
          downloadCompleted: 0,
          cacheMiss: 0,
          cacheHit: 0,
          cacheStored: 0,
        };
        const unsubs = [
          backend.on('mediaRequested', () => {
            counters.mediaRequested++;
          }),
          backend.on('downloadStarted', () => {
            counters.downloadStarted++;
          }),
          backend.on('downloadCompleted', () => {
            counters.downloadCompleted++;
          }),
          backend.on('cacheMiss', () => {
            counters.cacheMiss++;
          }),
          backend.on('cacheHit', () => {
            counters.cacheHit++;
          }),
          backend.on('cacheStored', () => {
            counters.cacheStored++;
          }),
        ];

        try {
          const results = await Promise.all(
            Array.from({ length: K }, () => backend.get(url)),
          );
          await new Promise((r) => setTimeout(r, 500));

          const sizes = results.map((r) => r.sizeBytes);
          const allSameSize = sizes.every((s) => s === sizes[0] && s > 0);

          const encodedUrl = encodeURIComponent(
            url.replace(TEST_SERVER, ''),
          );
          const httpResp = await fetch(
            `${TEST_SERVER}/_counts?url=${encodedUrl}`,
          );
          const httpJson = (await httpResp.json()) as { count: number };
          const httpRequests = httpJson.count;

          const resolvedCacheKey = results[0]?.cacheKey;
          const list = await backend.listAll();
          const entry = resolvedCacheKey
            ? list.find((e) => e.cacheKey === resolvedCacheKey)
            : undefined;

          return {
            ok:
              counters.mediaRequested === K &&
              counters.cacheMiss === K &&
              counters.cacheHit === 0 &&
              counters.downloadStarted === 1 &&
              counters.downloadCompleted === 1 &&
              counters.cacheStored === 1 &&
              httpRequests === 1 &&
              allSameSize &&
              !!entry,
            data: {
              K,
              url,
              ...counters,
              httpRequests,
              resultsReturned: results.length,
              allSameSize,
              entryExists: !!entry,
              resolvedCacheKey,
              listCount: list.length,
            },
          };
        } finally {
          for (const u of unsubs) u();
        }
      },
    },
    // ── Signed URL tests (require test-server /signed/* endpoint) ──
    {
      id: 'signed-url-resolve',
      label: 'Signed URL: resolve + fetch',
      fn: async () => {
        await backend.clear();
        const r = await backend.get(`${TEST_SERVER}/signed/asset.bin?token=valid`, {
          cacheKey: 'signed-asset-1',
          resolveSignedUrl: async () => ({
            url: `${TEST_SERVER}/signed/asset.bin?token=valid`,
            expiresAt: Date.now() + 600_000,
          }),
        });
        return { ok: !r.fromCache, data: { fromCache: r.fromCache, sizeBytes: r.sizeBytes } };
      },
    },
    {
      id: 'signed-url-cache-hit',
      label: 'Signed URL: cache hit by key',
      fn: async () => {
        await backend.clear();
        let callCount = 0;
        const resolver = async () => {
          callCount++;
          return { url: `${TEST_SERVER}/signed/asset.bin?token=tok-${callCount}`, expiresAt: Date.now() + 600_000 };
        };
        await backend.get(`${TEST_SERVER}/signed/asset.bin?token=tok-1`, { cacheKey: 'signed-hit-key', resolveSignedUrl: resolver });
        const r2 = await backend.get(`${TEST_SERVER}/signed/asset.bin?token=tok-2`, { cacheKey: 'signed-hit-key', resolveSignedUrl: resolver });
        return { ok: r2.fromCache, data: { fromCache: r2.fromCache, resolverCalls: callCount } };
      },
    },
    {
      id: 'signed-url-403-retry',
      label: 'Signed URL: 403 → re-resolve',
      fn: async () => {
        await backend.clear();
        let callCount = 0;
        const resolver = async () => {
          callCount++;
          const token = callCount === 1 ? 'expired' : 'fresh';
          return { url: `${TEST_SERVER}/signed/retry.bin?token=${token}`, expiresAt: Date.now() + 600_000 };
        };
        const r = await backend.get('signed-retry-key', { cacheKey: 'signed-retry-key', resolveSignedUrl: resolver });
        return { ok: !!r && callCount === 2, data: { resolverCalls: callCount, sizeBytes: r?.sizeBytes } };
      },
    },
    {
      id: 'signed-url-config',
      label: 'Signed URL: config-level resolver applies to bare gets',
      fn: async () => {
        // A resolver supplied at create time (`resolveSignedUrl` in the config)
        // must be used for get() calls that don't override it.
        let configCalls = 0;
        const mcCache = await createTestCache({
          name: 'signed_config_test',
          resolveSignedUrl: async () => {
            configCalls++;
            return {
              url: `${TEST_SERVER}/signed/config.bin?token=cfg-${configCalls}`,
              expiresAt: Date.now() + 600_000,
            };
          },
        });
        try {
          const r = await mcCache.get('signed-config-key', { cacheKey: 'signed-config-key' });
          return {
            ok: !!r && !r.fromCache && configCalls === 1,
            data: { configCalls, fromCache: r?.fromCache, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await mcCache.destroy();
        }
      },
    },
    {
      id: 'signed-url-config-override',
      label: 'Signed URL: per-request resolver overrides config-level',
      fn: async () => {
        let configCalls = 0;
        let perReqCalls = 0;
        const mcCache = await createTestCache({
          name: 'signed_override_test',
          resolveSignedUrl: async () => {
            configCalls++;
            return {
              url: `${TEST_SERVER}/signed/wrong.bin?token=cfg`,
              expiresAt: Date.now() + 600_000,
            };
          },
        });
        try {
          const r = await mcCache.get('signed-override-key', {
            cacheKey: 'signed-override-key',
            resolveSignedUrl: async () => {
              perReqCalls++;
              return {
                url: `${TEST_SERVER}/signed/right.bin?token=req-${perReqCalls}`,
                expiresAt: Date.now() + 600_000,
              };
            },
          });
          return {
            ok: !!r && !r.fromCache && perReqCalls === 1 && configCalls === 0,
            data: { configCalls, perReqCalls, fromCache: r?.fromCache, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await mcCache.destroy();
        }
      },
    },
    {
      id: 'signed-url-config-403',
      label: 'Signed URL: config-level 403 → re-resolve',
      fn: async () => {
        let configCalls = 0;
        const mcCache = await createTestCache({
          name: 'signed_config_403_test',
          resolveSignedUrl: async () => {
            configCalls++;
            const token = configCalls === 1 ? 'expired' : 'fresh';
            return {
              url: `${TEST_SERVER}/signed/cfg-retry.bin?token=${token}`,
              expiresAt: Date.now() + 600_000,
            };
          },
        });
        try {
          const r = await mcCache.get('signed-config-retry-key', {
            cacheKey: 'signed-config-retry-key',
          });
          return {
            ok: !!r && configCalls === 2,
            data: { configCalls, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await mcCache.destroy();
        }
      },
    },
    // ── Cookie session tests (require test-server /auth/* endpoints) ──
    //
    // The one thing no unit test can stand in for: a login performed by the
    // *app's* HTTP client being presented on a cache request made by the
    // *native* one. On Android RN's fetch reaches OkHttp through
    // ForwardingCookieHandler, which writes into the WebView CookieManager the
    // cache reads; on iOS both sides are on HTTPCookieStorage.shared. If
    // either of those ever stops being true, these are the tests that notice.
    {
      id: 'cookie-session-shared',
      label: 'Cookies: fetch login is presented on a cache get',
      fn: async () => {
        await fetch(`${TEST_SERVER}/auth/reset`, { method: 'POST' });
        const login = await fetch(`${TEST_SERVER}/auth/login`, {
          method: 'POST',
          credentials: 'include',
        });
        const { session } = (await login.json()) as { session: string };

        // RN's ForwardingCookieHandler writes into the WebView CookieManager
        // off-thread, so the login resolving does not mean the store has the
        // cookie yet. Round-tripping it back through fetch is the barrier: a
        // read that returns the session means CookieManager holds it, and
        // CookieManager is what the cache reads.
        const settled = await waitForSession(session);

        // Its own cache with `cookies` set explicitly, rather than the
        // app-wide one: native defaults to on so nothing changes there, and on
        // web it is the only way to say it - see `createTestCache`, which turns
        // the flag into the request's credentials mode.
        const mc = await createTestCache({
          name: `cookies_on_${Date.now()}`,
          cookies: true,
        });
        try {
          const r = await mc.get(`${TEST_SERVER}/auth/protected?t=${Date.now()}`);
          return {
            ok: !!r && !r.fromCache && r.sizeBytes === 8192,
            data: {
              fromCache: r?.fromCache,
              sizeBytes: r?.sizeBytes,
              session,
              // Distinguishes "the app never had the cookie" from "the app had
              // it and the cache's client did not" when this fails.
              fetchSideSession: settled,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'cookie-session-off',
      label: 'Cookies: a cache opted out of the store gets a 401',
      fn: async () => {
        await fetch(`${TEST_SERVER}/auth/reset`, { method: 'POST' });
        const login = await fetch(`${TEST_SERVER}/auth/login`, {
          method: 'POST',
          credentials: 'include',
        });
        const { session } = (await login.json()) as { session: string };
        // Otherwise a store that had simply not caught up yet would look like
        // an opt-out that worked.
        const settled = await waitForSession(session);
        if (settled !== session) {
          return { ok: false, error: 'the app never established a session to opt out of' };
        }
        // Through the facade rather than `MediaCache.create`, so the opt-out is
        // asserted on web too - where it means `credentials: 'omit'`.
        const mc = await createTestCache({
          name: `cookies_off_${Date.now()}`,
          cookies: false,
        });
        try {
          let failed = false;
          let error: string | undefined;
          try {
            const r = await mc.get(`${TEST_SERVER}/auth/protected?t=${Date.now()}`);
            failed = r == null;
          } catch (e: any) {
            failed = true;
            error = String(e?.message ?? e);
          }
          return { ok: failed, data: { failed, error } };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'cookie-session-explicit-header',
      label: 'Cookies: an explicit Cookie header works with the store off',
      // Native only, and not for want of a fix: `Cookie` is a forbidden header
      // name, so a browser drops it from a fetch silently - the request goes
      // out without it and the fixture answers 401. Hence the web exclusion
      // beside the other two, which do run there now. Built through the
      // facade all the same: the op is what a cross-platform app would write.
      fn: async () => {
        await fetch(`${TEST_SERVER}/auth/reset`, { method: 'POST' });
        const login = await fetch(`${TEST_SERVER}/auth/login`, { method: 'POST' });
        const { session } = (await login.json()) as { session: string };
        const mc = await createTestCache({
          name: `cookies_explicit_${Date.now()}`,
          cookies: false,
        });
        try {
          const r = await mc.get(`${TEST_SERVER}/auth/protected?t=${Date.now()}`, {
            headers: { Cookie: `mcsession=${session}` },
          });
          return {
            ok: !!r && r.sizeBytes === 8192,
            data: { sizeBytes: r?.sizeBytes, session },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── Retry tests (require test-server /retry/* endpoints) ─
    //
    // These exercise the unified `RetryConfig` round-trip through the
    // RN bridge: JS → JSON → JNI/Obj-C++ → C++ retry engine, and through
    // the JS engine on web. Native suites (`MediaCacheKitTests`,
    // `RetryInstrumentedTest`) cover the engine itself in depth; here we only
    // need to prove the config crossing doesn't drop or rewrite the policy.
    {
      id: 'retry-http-recovers',
      label: 'Retry: 503×2 then 200 (cache-level maxRetries=2)',
      fn: async () => {
        const id = 'rn-recovers';
        await fetch(`${TEST_SERVER}/retry/reset?id=${id}`, { method: 'POST' });
        const mc = await createTestCache({
          name: `retry_recovers_${Date.now()}`,
          retry: {
            http: {
              enabled: true,
              maxRetries: 2,
              backoff: 'fixed',
              backoffDelayMs: 20,
            },
          },
        });
        try {
          const url = `${TEST_SERVER}/retry/flaky?fail=2&id=${id}&t=${Date.now()}`;
          const r = await mc.get(url);
          return {
            ok: !!r && !r.fromCache && (r.sizeBytes ?? 0) > 0,
            data: { fromCache: r?.fromCache, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'retry-default-no-retry',
      label: 'Retry: default policy (HTTP lane off) does NOT retry on 503',
      fn: async () => {
        const id = 'rn-default';
        await fetch(`${TEST_SERVER}/retry/reset?id=${id}`, { method: 'POST' });
        // No retry config → engine default (HTTP lane disabled). A single 503
        // must surface as a fetch failure (no successful cache write).
        const mc = await createTestCache({ name: `retry_default_${Date.now()}` });
        try {
          const url = `${TEST_SERVER}/retry/flaky?fail=1&id=${id}&t=${Date.now()}`;
          let r: BackendCachedMedia | null = null;
          try { r = await mc.get(url); } catch { /* expected */ }
          // Engine default must NOT retry, so the recovery hit (3rd
          // request) must never occur. We can't read the per-id counter
          // through the public API, so rely on the cache being empty.
          const has = !!r && !r.fromCache && (r.sizeBytes ?? 0) > 0;
          return {
            ok: !has,
            data: { recovered: has, sizeBytes: r?.sizeBytes ?? null },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'retry-per-request-override',
      label: 'Retry: per-request retry overrides cache-level (sparse merge)',
      fn: async () => {
        const id = 'rn-override';
        await fetch(`${TEST_SERVER}/retry/reset?id=${id}`, { method: 'POST' });
        const mc = await createTestCache({
          name: `retry_override_${Date.now()}`,
          retry: {
            http: {
              enabled: true,
              maxRetries: 0, // cache-level: retries off
              backoff: 'fixed',
              backoffDelayMs: 5,
            },
          },
        });
        try {
          const url = `${TEST_SERVER}/retry/flaky?fail=1&id=${id}&t=${Date.now()}`;
          const r = await mc.get(url, {
            retry: {
              http: {
                maxRetries: 2,
                backoff: 'fixed',
                backoffDelayMs: 5,
              },
            },
          });
          return {
            ok: !!r && !r.fromCache && (r.sizeBytes ?? 0) > 0,
            data: { fromCache: r?.fromCache, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'retry-exhausted',
      label: 'Retry: maxRetries=1 exhausted on /retry/always-fail',
      fn: async () => {
        const mc = await createTestCache({
          name: `retry_exhausted_${Date.now()}`,
          retry: {
            http: {
              enabled: true,
              maxRetries: 1,
              backoff: 'fixed',
              backoffDelayMs: 5,
            },
          },
        });
        try {
          const url = `${TEST_SERVER}/retry/always-fail?t=${Date.now()}`;
          let r: BackendCachedMedia | null = null;
          try { r = await mc.get(url); } catch { /* expected */ }
          const has = !!r && !r.fromCache && (r.sizeBytes ?? 0) > 0;
          return {
            ok: !has,
            data: { recovered: has, sizeBytes: r?.sizeBytes ?? null },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── TTL tests (require test-server running) ──────────────
    {
      id: 'ttl-max-age',
      label: 'TTL: max-age caches',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/ttl/max-age`);
        const r2 = await backend.get(`${TEST_SERVER}/ttl/max-age`);
        return { ok: !r1.fromCache && r2.fromCache, data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache } };
      },
    },
    {
      // `Cache-Control: no-store` is intentionally IGNORED - fetching through
      // MediaCache is intent to cache; use the `network-only` strategy to opt
      // out of storage. So a no-store response is cached like any other.
      id: 'ttl-no-store',
      label: 'TTL: no-store is ignored (cached)',
      fn: async () => {
        await backend.clear();
        await backend.get(`${TEST_SERVER}/ttl/no-store`);
        const r2 = await backend.get(`${TEST_SERVER}/ttl/no-store`);
        return { ok: r2.fromCache, data: { fromCache: r2.fromCache } };
      },
    },
    {
      id: 'ttl-immutable',
      label: 'TTL: immutable caches forever',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/ttl/immutable`);
        const r2 = await backend.get(`${TEST_SERVER}/ttl/immutable`);
        return { ok: !r1.fromCache && r2.fromCache, data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache } };
      },
    },
    {
      id: 'ttl-override',
      label: 'TTL: ttl=0 overrides max-age',
      fn: async () => {
        await backend.clear();
        await backend.get(`${TEST_SERVER}/ttl/max-age`, { ttl: 0 });
        const r2 = await backend.get(`${TEST_SERVER}/ttl/max-age`);
        return { ok: !r2.fromCache, data: { fromCache: r2.fromCache } };
      },
    },
    // ── ETag tests (require test-server running) ─────────────
    {
      id: 'etag-stored',
      label: 'ETag: stored from response',
      fn: async () => {
        await backend.clear();
        const r = await backend.get(`${TEST_SERVER}/etag/fresh`);
        const entry = await backend.getEntry(`${TEST_SERVER}/etag/fresh`);
        return { ok: !r.fromCache && entry !== null, data: { fromCache: r.fromCache, hasEntry: entry !== null } };
      },
    },
    {
      id: 'etag-304',
      label: 'ETag: SWR 304 refreshes TTL',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/etag/revalidate`);
        const initialSize = r1.sizeBytes;
        const r2 = await backend.get(`${TEST_SERVER}/etag/revalidate`, { strategy: 'stale-while-revalidate' });
        await new Promise(res => setTimeout(res, 2000));
        const r3 = await backend.get(`${TEST_SERVER}/etag/revalidate`);
        return {
          ok: !r1.fromCache && r2.fromCache && r3.fromCache && r3.sizeBytes === initialSize,
          data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache, r3Cache: r3.fromCache, initialSize, finalSize: r3.sizeBytes },
        };
      },
    },
    // ── Explicit revalidation (require test-server running) ──────
    {
      id: 'revalidate-304',
      label: 'revalidate: 304 keeps the bytes',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/etag/revalidate`);
        const result = await backend.revalidate(r1.cacheKey);
        const entry = result.status === 'not-modified' ? result.entry : null;
        return {
          ok: result.status === 'not-modified' && entry?.cachedBytes === r1.sizeBytes,
          data: { status: result.status, size: entry?.cachedBytes, initialSize: r1.sizeBytes },
        };
      },
    },
    {
      id: 'revalidate-200',
      label: 'revalidate: 200 replaces the bytes',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/etag/update`);
        const result = await backend.revalidate(r1.cacheKey);
        const r2 = await backend.get(`${TEST_SERVER}/etag/update`, { strategy: 'cache-only' });
        return {
          ok: result.status === 'updated' && r2.sizeBytes !== r1.sizeBytes,
          data: { status: result.status, initialSize: r1.sizeBytes, finalSize: r2.sizeBytes },
        };
      },
    },
    {
      id: 'revalidate-force',
      label: 'revalidate: force skips the conditional request',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/etag/revalidate`);
        const result = await backend.revalidate(r1.cacheKey, { force: true });
        return { ok: result.status === 'updated', data: { status: result.status } };
      },
    },
    {
      id: 'revalidate-unknown',
      label: 'revalidate: unknown key fails with ENTRY_NOT_FOUND',
      fn: async () => {
        await backend.clear();
        const result = await backend.revalidate('never-cached');
        const errorCode = result.status === 'failed' ? result.errorCode : undefined;
        return {
          ok: result.status === 'failed' && errorCode === 'ENTRY_NOT_FOUND',
          data: { status: result.status, errorCode },
        };
      },
    },
    {
      id: 'revalidate-handle',
      label: 'revalidate: from a handle',
      fn: async () => {
        await backend.clear();
        const handle = backend.get(`${TEST_SERVER}/etag/revalidate`);
        await handle;
        const result = await handle.revalidate();
        return { ok: result.status === 'not-modified', data: { status: result.status } };
      },
    },
    {
      id: 'invalidate-soft',
      label: 'invalidate: soft keeps the entry, hard drops it',
      fn: async () => {
        await backend.clear();
        await backend.get(TEST_URL_A);
        const r = await backend.get(TEST_URL_A, { strategy: 'cache-only' });
        await backend.invalidate(r.cacheKey, { mode: 'soft' });
        const afterSoft = await backend.has(r.cacheKey);
        await backend.invalidate(r.cacheKey);
        const afterHard = await backend.has(r.cacheKey);
        return { ok: afterSoft && !afterHard, data: { afterSoft, afterHard } };
      },
    },
    // ── RN state-sync pipeline: native cache events → BackendCacheStore → Redux/Zustand ──
    {
      id: 'state-sync-redux',
      label: 'State sync: native events → real Redux Toolkit store',
      fn: async () => {
        await backend.clear();
        const store = createBackendCacheStore(backend);
        try {
          // A REAL Redux Toolkit store, wired exactly like the docs and the
          // configurator show. This proves mediaCacheReducer survives real
          // Redux internals (the @@INIT probe action has no payload) and
          // that dispatched actions land in a mounted slice - not just in a
          // spy array.
          const reduxStore = configureStore({
            reducer: { mediaCache: mediaCacheReducer },
            // CacheSnapshot is plain data but frozen; skip RTK's dev-mode
            // immutability walk over potentially large snapshots.
            middleware: (getDefault) =>
              getDefault({ immutableCheck: false, serializableCheck: false }),
          });
          const types: string[] = [];
          const unsub = createReduxBinding(store).syncToRedux((a: ReduxAction) => {
            types.push(a.type);
            reduxStore.dispatch(a);
          });

          // Trigger a real native download and a cache hit
          await backend.get(TEST_URL_A);
          await backend.get(TEST_URL_A);

          // Poll for the reducer-aggregated state to reflect the native-side
          // work. The fixed-sleep approach is flaky on the Android bridge where
          // `scheduleMetricsRefresh` round-trips can land after a 500ms wait,
          // leaving the last dispatched action's metrics snapshot stale.
          const deadline = Date.now() + 3000;
          let entryCount = 0;
          let totalRequests = 0;
          let hasDownloadCompleted = false;
          let hasCacheHit = false;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            hasDownloadCompleted = types.includes(REDUX_ACTION_TYPES.DOWNLOAD_COMPLETED);
            hasCacheHit = types.includes(REDUX_ACTION_TYPES.CACHE_HIT);
            const slice: CacheSnapshot = reduxStore.getState().mediaCache;
            entryCount = Object.keys(slice.entries).length;
            totalRequests = slice.metrics.totalRequests;
            if (
              hasDownloadCompleted &&
              hasCacheHit &&
              entryCount >= 1 &&
              totalRequests >= 2
            ) {
              break;
            }
          }
          unsub();

          // After unbind, further cache work must not mutate the mounted slice.
          const frozenSlice = reduxStore.getState().mediaCache;
          await backend.get(TEST_URL_B);
          await new Promise((r) => setTimeout(r, 300));
          const sliceStableAfterUnbind =
            reduxStore.getState().mediaCache === frozenSlice;

          return {
            ok:
              hasDownloadCompleted &&
              hasCacheHit &&
              entryCount >= 1 &&
              totalRequests >= 2 &&
              sliceStableAfterUnbind,
            data: {
              actionCount: types.length,
              types: Array.from(new Set(types)),
              entryCount,
              totalRequests,
              sliceStableAfterUnbind,
            },
          };
        } finally {
          store.destroy();
        }
      },
    },
    {
      id: 'state-sync-zustand',
      label: 'State sync: native events → real Zustand store',
      fn: async () => {
        await backend.clear();
        const store = createBackendCacheStore(backend);
        try {
          // A REAL zustand store (vanilla - same core as the React hook),
          // built by spreading the slice into create(), exactly like the
          // docs show. Proves the slice's set() usage survives zustand's
          // real shallow-merge semantics and does not clobber foreign slices.
          const zStore = createZustandStore<Record<string, unknown>>((set) => ({
            ...createZustandSlice(store)(set),
            unrelated: 'untouched',
          }));
          let notifications = 0;
          const unsubZ = zStore.subscribe(() => {
            notifications += 1;
          });

          await backend.get(TEST_URL_A);
          await backend.get(TEST_URL_B);

          // Poll: Android bridge metrics refreshes can land late.
          const deadline = Date.now() + 3000;
          let urls: string[] = [];
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            const entries = zStore.getState()
              .cacheEntries as CacheSnapshot['entries'];
            urls = Object.values(entries).map((e) => e.url);
            if (urls.includes(TEST_URL_A) && urls.includes(TEST_URL_B)) break;
          }
          unsubZ();

          const state = zStore.getState();
          const unrelatedSurvived = state.unrelated === 'untouched';
          return {
            ok:
              urls.includes(TEST_URL_A) &&
              urls.includes(TEST_URL_B) &&
              notifications > 0 &&
              unrelatedSurvived,
            data: {
              entryUrls: urls,
              notifications,
              unrelatedSurvived,
            },
          };
        } finally {
          store.destroy();
        }
      },
    },
    {
      id: 'state-sync-mobx',
      label: 'State sync: native events → real MobX observable + reaction',
      fn: async () => {
        await backend.clear();
        const store = createBackendCacheStore(backend);
        try {
          // A REAL makeAutoObservable target driven by MobX's real
          // runInAction. A reaction() tracks cacheEntries so we prove the
          // binding's writes are visible to MobX's dependency graph - not
          // just that fields got assigned on a plain object.
          const initial = store.getSnapshot();
          class CacheState {
            cacheState: CacheSnapshot;
            cacheMetrics: CacheSnapshot['metrics'];
            cacheDownloads: CacheSnapshot['downloads'];
            cacheQueue: CacheSnapshot['queue'];
            cacheEntries: CacheSnapshot['entries'];
            constructor(snap: CacheSnapshot) {
              this.cacheState = snap;
              this.cacheMetrics = snap.metrics;
              this.cacheDownloads = snap.downloads;
              this.cacheQueue = snap.queue;
              this.cacheEntries = snap.entries;
              makeAutoObservable(this);
            }
          }
          const target = new CacheState(initial);

          const reactionFires: number[] = [];
          const disposeReaction = mobxReaction(
            () => Object.keys(target.cacheEntries).length,
            () => reactionFires.push(Date.now()),
          );

          const unsub = createMobxBinding(store).syncToObservable(
            target,
            mobxRunInAction,
          );

          await backend.get(TEST_URL_A);
          await backend.get(TEST_URL_A);

          // Poll: Android bridge metrics refreshes can land late.
          const deadline = Date.now() + 3000;
          let entryCount = 0;
          let totalRequests = 0;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            entryCount = Object.keys(target.cacheEntries).length;
            totalRequests = target.cacheMetrics.totalRequests;
            if (entryCount >= 1 && totalRequests >= 2 && reactionFires.length > 0) {
              break;
            }
          }
          unsub();
          disposeReaction();

          const lastEventType = target.cacheState.lastEvent?.type;
          const stateRefChanged = target.cacheState !== initial;
          const entriesRefChanged = target.cacheEntries !== initial.entries;

          return {
            ok:
              reactionFires.length > 0 &&
              stateRefChanged &&
              entriesRefChanged &&
              entryCount >= 1 &&
              totalRequests >= 2 &&
              // last native event should be cacheHit (second get is a hit)
              (lastEventType === 'cacheHit' ||
                lastEventType === 'downloadCompleted'),
            data: {
              reactionFires: reactionFires.length,
              lastEventType,
              entryCount,
              totalRequests,
              stateRefChanged,
              entriesRefChanged,
            },
          };
        } finally {
          store.destroy();
        }
      },
    },
    {
      id: 'state-sync-entries',
      label: 'State sync: entries populated from native getEntry',
      fn: async () => {
        await backend.clear();
        const store = createBackendCacheStore(backend);
        try {
          await backend.get(TEST_URL_A);
          await new Promise((r) => setTimeout(r, 500));

          const snap = store.getSnapshot();
          const entries: StoreEntry[] = Object.values(snap.entries);
          const found = entries.find((e: StoreEntry) => e.cacheKey === TEST_URL_A);
          return {
            ok: !!found && found.size > 0 && found.complete,
            data: {
              entryCount: entries.length,
              firstKey: found?.cacheKey,
              firstSize: found?.size,
              complete: found?.complete,
            },
          };
        } finally {
          store.destroy();
        }
      },
    },
    {
      // RN analogue of the web CacheStore activeCount-staleness bug: terminal
      // download events can fire before the queue decrements its active
      // counter, leaving a phantom in-flight download in the snapshot.
      // createBackendCacheStore derives activeCount from native stats()
      // refreshes (a separate implementation from the web store's
      // scheduleQueueReconcile fix), so it needs its own on-device proof.
      id: 'state-sync-active-count-settles',
      label: 'State sync: activeCount returns to 0 after downloads settle',
      fn: async () => {
        await backend.clear();
        const store = createBackendCacheStore(backend);
        try {
          let sawActive = false;
          const unsub = store.subscribe(() => {
            if (store.getSnapshot().activeCount > 0) sawActive = true;
          });

          await Promise.all([backend.get(TEST_URL_A), backend.get(TEST_URL_B)]);

          // Poll until the post-completion stats refresh lands.
          const deadline = Date.now() + 5000;
          let activeCount = -1;
          let queued = -1;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            const snap = store.getSnapshot();
            activeCount = snap.activeCount;
            queued = snap.queue.queued;
            if (activeCount === 0 && queued === 0) break;
          }
          unsub();

          return {
            ok: activeCount === 0 && queued === 0,
            data: { activeCount, queued, sawActive },
          };
        } finally {
          store.destroy();
        }
      },
    },
    {
      // Reports which index transport the store is actually using on this
      // platform/arch (JSI host object vs bridge), alongside proof that the
      // store hydrates entries either way. iOS installs `__mc_index` eagerly;
      // Android installs it lazily on first body read - so we do a get()
      // first, then probe. A silent fallback to the bridge would show up
      // here as jsiInstalled=false on a new-arch build.
      id: 'state-sync-jsi-transport',
      label: 'State sync: report JSI fast path vs bridge + store hydration',
      fn: async () => {
        await backend.clear();
        const store = createBackendCacheStore(backend);
        try {
          await backend.get(TEST_URL_A);

          const deadline = Date.now() + 3000;
          let entryCount = 0;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            entryCount = Object.keys(store.getSnapshot().entries).length;
            if (entryCount >= 1) break;
          }

          // Transport is informational (old arch legitimately lacks JSI);
          // hydration is the hard assertion.
          const jsiInstalled = isJSIIndexInstalled();
          return {
            ok: entryCount >= 1,
            data: { jsiInstalled, entryCount, platform: Platform.OS },
          };
        } finally {
          store.destroy();
        }
      },
    },
    // ── bind() parity for hybrid SDKs (C13 from PRE_RELEASE_AUDIT) ──
    //
    // Native SDKs (Android `MediaCache.bind`, iOS `MediaCache.bind(url:)`) ship
    // a single-call SWR + auto-update primitive backed by an internal
    // `entryRevalidated` listener. Hybrid SDKs (RN/Flutter/Capacitor) do *not*
    // ship `bind()` - instead, the `entryRevalidated` event is exposed as a
    // first-class native bridge event, and users compose the same workflow
    // themselves: SWR get → wait for `entryRevalidated` → cache-only get.
    //
    // This test asserts that compose-it-yourself workflow actually works
    // end-to-end through the RN bridge - i.e. the event fires for the right
    // key, and the subsequent cache-only get returns the freshly revalidated
    // bytes.
    {
      id: 'bind-equivalence-via-events',
      label:
        'bind() parity (RN): SWR get → entryRevalidated → cache-only get returns fresh bytes',
      fn: async () => {
        const mcCache = await createTestCache({ name: 'bind_parity_test' });
        const url = `${TEST_SERVER}/swr/changed`;
        const events: Array<{ cacheKey: string; sizeBytes?: number }> = [];

        const unsubscribe = mcCache.on('entryRevalidated', (e) => {
          events.push({ cacheKey: e.cacheKey, sizeBytes: e.sizeBytes });
        });

        try {
          await mcCache.invalidate(url);

          // 1. Cold SWR get → primes cache with v1 body + ETag "swr-v1".
          const r1 = await mcCache.get(url, {
            strategy: 'stale-while-revalidate',
          });
          if (!r1) {
            return { ok: false, error: 'cold get returned null' };
          }
          if (r1.fromCache) {
            return {
              ok: false,
              error: `cold get must not be from cache, got fromCache=${r1.fromCache}`,
            };
          }
          const v1Size = r1.sizeBytes;

          // 2. Stale-in-window SWR get → returns v1 from cache, fires
          //    background revalidation. The server sees If-None-Match:
          //    "swr-v1" and replies 200 with v2 body + ETag "swr-v2"
          //    (see /swr/changed in test-server/index.js).
          const r2 = await mcCache.get(url, {
            strategy: 'stale-while-revalidate',
          });
          if (!r2 || !r2.fromCache) {
            return {
              ok: false,
              error: `stale get must serve from cache, got fromCache=${r2?.fromCache}`,
            };
          }

          // 3. Wait for the revalidation event to fire. Native backend
          //    needs ~2s for the conditional GET to round-trip on the
          //    emulator's slow loopback.
          await new Promise((r) => setTimeout(r, 2500));

          const matched = events.filter(
            (e) => e.cacheKey === url || e.cacheKey === r1.cacheKey,
          );
          if (matched.length === 0) {
            return {
              ok: false,
              error: `expected entryRevalidated for ${url}, got ${events.length} events: ${JSON.stringify(events.slice(0, 5))}`,
            };
          }

          // 4. SWR get → returns the freshly revalidated v2 body from cache.
          //    This is the second half of the bind() recipe: the event
          //    told the user the cache now holds new bytes, and the next
          //    read serves them synchronously. We use SWR (not cache-only)
          //    because /swr/changed responds with `max-age=0,
          //    stale-while-revalidate=3600` - which makes the entry
          //    perpetually stale-in-window, so the strict `cache-only`
          //    strategy (which honours TTL) misses, while SWR returns the
          //    cached v2 immediately. A second background revalidation
          //    will fire (304 this time, since etag is now "swr-v2") but
          //    cannot affect the bytes we just read.
          const r3 = await mcCache.get(url, {
            strategy: 'stale-while-revalidate',
          });
          if (!r3) {
            return {
              ok: false,
              error: 'post-revalidation get returned null',
            };
          }
          if (!r3.fromCache) {
            return {
              ok: false,
              error: `post-revalidation get must serve from cache, got fromCache=${r3.fromCache}`,
            };
          }
          if (r3.sizeBytes === v1Size) {
            return {
              ok: false,
              error: `bytes did not change after revalidation: v1Size=${v1Size}, post=${r3.sizeBytes}`,
            };
          }

          return {
            ok: true,
            data: {
              eventCount: matched.length,
              v1Size,
              v2Size: r3.sizeBytes,
              cacheKey: r1.cacheKey,
            },
          };
        } finally {
          unsubscribe();
          await mcCache.destroy();
        }
      },
    },
    // ── Reactive SWR through the backend cache store (C14 from PRE_RELEASE_AUDIT) ──
    //
    // Closes the C14 audit gap. The previous `bind-equivalence-via-events`
    // case proved that the *raw* `entryRevalidated` event reaches JS through
    // the bridge. This case proves the *higher-level* reactive surface that
    // `useCachedEntry` consumes - `createBackendCacheStore` - actually
    // re-notifies subscribers and re-pulls metadata when SWR background
    // revalidation overwrites the cached bytes.
    //
    // Pre-fix behaviour: store ignored `entryRevalidated`, so the snapshot
    // entry kept showing v1's size/etag forever even though the cache held v2.
    // Post-fix behaviour: store calls `refreshEntry(cacheKey)` on the event, and
    // the next snapshot reflects v2.
    {
      id: 'swr-store-revalidation',
      label:
        'Reactive SWR (C14): backend store snapshot updates after entryRevalidated',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/changed`;
        await backend.invalidate(url);

        const store = createBackendCacheStore(backend);
        let notifyCount = 0;
        const unsub = store.subscribe(() => {
          notifyCount++;
        });

        // Deadline-based poll - avoids fixed sleeps that race the bridge on a
        // cold first run (app warmup + JIT + bridge latency make event
        // propagation time highly variable; a fixed sleep flakes).
        const waitFor = async (
          predicate: () => boolean,
          timeoutMs: number,
        ): Promise<boolean> => {
          const start = Date.now();
          while (Date.now() - start < timeoutMs) {
            if (predicate()) return true;
            await new Promise((r) => setTimeout(r, 50));
          }
          return predicate();
        };

        try {
          // 1. Cold SWR get → primes the cache with v1 bytes + ETag "swr-v1".
          const r1 = await backend.get(url, {
            strategy: 'stale-while-revalidate',
          });
          const v1Size = r1.sizeBytes;
          // Wait for the store to catch up via cacheStored / downloadCompleted
          // (rather than guessing a fixed delay).
          await waitFor(() => store.getSnapshot().entries[r1.cacheKey] != null, 5000);
          const beforeRevalidate =
            store.getSnapshot().entries[r1.cacheKey] ?? null;
          const beforeNotify = notifyCount;

          // 2. Stale-in-window SWR get → returns v1, schedules background
          //    revalidation. Server sees If-None-Match: "swr-v1" → 200
          //    with v2 body + ETag "swr-v2".
          const r2 = await backend.get(url, {
            strategy: 'stale-while-revalidate',
          });
          if (!r2.fromCache) {
            return {
              ok: false,
              error: `stale get must serve from cache, got fromCache=${r2.fromCache}`,
            };
          }

          // 3. Wait for the conditional GET + entryRevalidated event to flow
          //    through to the store (size bumps to v2 and subscribers re-notify).
          await waitFor(() => {
            const e = store.getSnapshot().entries[r1.cacheKey];
            return !!e && e.size !== v1Size && notifyCount > beforeNotify;
          }, 8000);

          const afterSnap = store.getSnapshot();
          const afterEntry = afterSnap.entries[r1.cacheKey] ?? null;
          const afterNotify = notifyCount;

          if (!beforeRevalidate || !afterEntry) {
            return {
              ok: false,
              error: `entry missing from store: before=${!!beforeRevalidate}, after=${!!afterEntry}`,
            };
          }

          // The store should have:
          //   (a) re-notified subscribers at least once between t1 and t2
          //       (the entryRevalidated handler calls refreshEntry → notify)
          //   (b) updated the entry's reported size to match v2 on disk
          //   (c) stamped lastEvent.type as 'entryRevalidated' for the most
          //       recent change (or kept it sticky if no other event followed).
          const sizeChanged = afterEntry.size !== v1Size;
          const reNotified = afterNotify > beforeNotify;
          const lastEventType = afterSnap.lastEvent?.type ?? null;

          if (!reNotified) {
            return {
              ok: false,
              error: `store did not re-notify after revalidation: before=${beforeNotify}, after=${afterNotify}`,
            };
          }
          if (!sizeChanged) {
            return {
              ok: false,
              error: `store entry size unchanged after revalidation: v1=${v1Size}, after=${afterEntry.size}`,
            };
          }

          return {
            ok: true,
            data: {
              v1Size,
              v2Size: afterEntry.size,
              beforeNotify,
              afterNotify,
              lastEventType,
            },
          };
        } finally {
          unsub();
          store.destroy();
        }
      },
    },
    // ── useCachedMedia src/version stamping flips after SWR revalidation (C14) ──
    //
    // Pairs with `swr-store-revalidation` above. That case proves the *store
    // snapshot* updates after `entryRevalidated`. This case proves the *user
    // visible* result - the `(src, version)` pair that `useCachedMedia`
    // returns to consumers - changes accordingly, so a `<Image source={{ uri:
    // src }} />` will actually re-decode the new bytes off disk instead of
    // hitting RN's RCTImageLoader cache for the original URI.
    //
    // The hook itself is unit-tested in
    // `packages/media-cache/src/react-native/__tests__/use-cached-media.test.tsx`
    // (10 cases covering stamping priority, fragment replacement, error
    // surfacing, refresh imperative). This op mirrors the same derivation
    // inline against the live store so we test the *integration* path -
    // C++ → bridge → backend store → derived stamp - end to end without
    // needing to mount a hidden React subtree just to observe `src`.
    {
      id: 'usecachedmedia-revalidation',
      label:
        'useCachedMedia (C14): src + version flip after SWR background revalidation',
      fn: async () => {
        const url = `${TEST_SERVER}/swr/changed`;
        await backend.invalidate(url);

        const store = createBackendCacheStore(backend);

        // Mirror of `deriveVersion` + `stampUri` from `use-cached-media.ts`.
        // Kept inline so this op is self-contained; the hook's own unit tests
        // lock down the derivation rules.
        function snapshotDerived(cacheKey: string) {
          const entry: StoreEntry | undefined =
            store.getSnapshot().entries[cacheKey];
          if (!entry || !entry.src) return { src: null, version: null };
          let version: string | null = null;
          if (entry.etag) version = entry.etag;
          else if (entry.version) version = entry.version;
          else if (entry.size > 0 || entry.lastAccessedAt > 0) {
            version = `${entry.size}:${entry.lastAccessedAt}`;
          }
          if (!version) return { src: entry.src, version: null };
          const hashIdx = entry.src.indexOf('#');
          const base = hashIdx >= 0 ? entry.src.slice(0, hashIdx) : entry.src;
          return {
            src: `${base}#v=${encodeURIComponent(version)}`,
            version,
          };
        }

        // The actual `useCachedMedia` hook drives the store via
        // `store.resolve(url)` (under the hood: `useCachedEntry` →
        // `store.resolve` → `backend.get` → captures `result.src`). That
        // `result.src` is what gets written into `entry.src` in the snapshot
        // and is the *only* path that populates it. Calling `backend.get`
        // directly bypasses this step and leaves `entry.src = null`, which
        // would prevent any URI stamping - so this op must use the same
        // `store.resolve` API the hook uses.
        async function waitForResolveCached(
          cacheKey: string,
          timeoutMs: number,
        ): Promise<StoreEntry | null> {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const e = store.getSnapshot().entries[cacheKey];
            if (e?.src && !e.error) return e;
            await new Promise((r) => setTimeout(r, 50));
          }
          return store.getSnapshot().entries[cacheKey] ?? null;
        }

        // No `cacheKey` override → key === url; same convention as
        // `backend-store.ts#resolve`.
        const cacheKey = url;

        try {
          // 1. Cold SWR resolve → primes cache with v1 + ETag "swr-v1" and
          //    populates `entry.src` via the resolve path.
          store.resolve(url, { strategy: 'stale-while-revalidate' });
          const e1 = await waitForResolveCached(cacheKey, 5000);
          if (!e1) {
            return {
              ok: false,
              error: 'cold resolve did not reach resolveStatus=cached within 5s',
            };
          }
          const v1 = snapshotDerived(cacheKey);

          if (!v1.src || !v1.version) {
            return {
              ok: false,
              error: `expected stamped src after cold resolve, got src=${v1.src} version=${v1.version} (entry.src=${e1.src} etag=${e1.etag} size=${e1.size})`,
            };
          }
          if (!v1.src.includes('#v=')) {
            return {
              ok: false,
              error: `cold src must carry #v= fragment, got ${v1.src}`,
            };
          }

          // 2. Stale-in-window SWR get → returns v1, fires revalidation
          //    that the store observes via `entryRevalidated` (see C14 fix
          //    in backend-store.ts). Poll until the derived stamp flips rather
          //    than guessing a fixed delay (avoids a cold-run race).
          await backend.get(url, { strategy: 'stale-while-revalidate' });
          const revalDeadline = Date.now() + 8000;
          while (Date.now() < revalDeadline) {
            if (snapshotDerived(cacheKey).src !== v1.src) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          const v2 = snapshotDerived(cacheKey);

          if (!v2.src || !v2.version) {
            return {
              ok: false,
              error: `expected stamped src after revalidation, got src=${v2.src} version=${v2.version}`,
            };
          }
          if (v1.src === v2.src) {
            return {
              ok: false,
              error: `src must change after revalidation: v1=${v1.src} v2=${v2.src}`,
            };
          }
          if (v1.version === v2.version) {
            return {
              ok: false,
              error: `version must change after revalidation: v1=${v1.version} v2=${v2.version}`,
            };
          }

          return { ok: true, data: { v1, v2 } };
        } finally {
          store.destroy();
        }
      },
    },
    // ── Multi-instance isolation (C3 from PRE_RELEASE_AUDIT) ──
    {
      id: 'multi-instance-isolation',
      label:
        'Multi-instance: 2 caches → distinct ids, isolated storage, isolated event streams',
      fn: async () => {
        // Closes the C3 audit gap. Verifies that two caches with different
        // names are fully isolated:
        //   1. distinct cacheInstanceId (the JNI / RCT-bridge handle) - native
        //      only, the JS engine has no bridge handle
        //   2. independent storage (an entry in A is invisible to B)
        //   3. independent event streams (events on A do NOT leak to B)
        //   4. independent destroy() (destroying A leaves B usable)
        //
        // Uses a distinct test URL pinned to an instance-specific cache-buster
        // so any cross-talk via the shared HTTP path would still surface as
        // mismatched event keys.
        const SUFFIX = `mi-${Date.now()}`;
        const URL_FOR_A = `${TEST_SERVER}/image/a?${SUFFIX}-A`;
        const URL_FOR_B = `${TEST_SERVER}/image/b?${SUFFIX}-B`;

        const backendA = await createTestCache({
          name: `mi-test-a-${SUFFIX}`,
          maxSizeBytes: 50 * 1024 * 1024,
          logLevel: 'debug',
        });
        const backendB = await createTestCache({
          name: `mi-test-b-${SUFFIX}`,
          maxSizeBytes: 50 * 1024 * 1024,
          logLevel: 'debug',
        });

        const eventsA: Array<{ type: string; cacheKey: string }> = [];
        const eventsB: Array<{ type: string; cacheKey: string }> = [];
        const unsubs: Array<() => void> = [
          backendA.on('downloadCompleted', (e) =>
            eventsA.push({ type: 'downloadCompleted', cacheKey: e.cacheKey }),
          ),
          backendA.on('cacheStored', (e) =>
            eventsA.push({ type: 'cacheStored', cacheKey: e.cacheKey }),
          ),
          backendB.on('downloadCompleted', (e) =>
            eventsB.push({ type: 'downloadCompleted', cacheKey: e.cacheKey }),
          ),
          backendB.on('cacheStored', (e) =>
            eventsB.push({ type: 'cacheStored', cacheKey: e.cacheKey }),
          ),
        ];

        try {
          // 1) Distinct instance ids - the bridge handle must differ.
          const idA = nativeInstanceId(backendA);
          const idB = nativeInstanceId(backendB);
          const isNative = backendA instanceof NativeMediaCache;
          if (isNative && (idA == null || idB == null)) {
            return {
              ok: false,
              error: `cacheInstanceId missing - A=${idA} B=${idB}`,
            };
          }
          if (isNative && idA === idB) {
            return {
              ok: false,
              error: `instance ids must differ but both are ${idA}`,
            };
          }

          // 2) Storage isolation - write to A, B must NOT see it.
          await backendA.get(URL_FOR_A);
          await new Promise((r) => setTimeout(r, 250)); // let events drain
          const aHasA = await backendA.has(URL_FOR_A);
          const bHasA = await backendB.has(URL_FOR_A);
          const aListAfterA = await backendA.listAll();
          const bListAfterA = await backendB.listAll();
          if (!aHasA || bHasA) {
            return {
              ok: false,
              error: `storage leak: A.has(URL_A)=${aHasA} expected true; B.has(URL_A)=${bHasA} expected false`,
            };
          }
          if (aListAfterA.length !== 1 || bListAfterA.length !== 0) {
            return {
              ok: false,
              error: `list leak: A.list=${aListAfterA.length} expected 1; B.list=${bListAfterA.length} expected 0`,
            };
          }

          // 3) Event isolation - A's downloadCompleted must NOT fire on B.
          //    Drop events captured up to here; we'll assert *only* B's URL goes to B.
          const aBaseline = eventsA.length;
          const bBaseline = eventsB.length;

          // Events carry the cache key, not the URL (the two differ once the
          // URL has unsorted params, a default port, upper-case host...), so
          // match on the key the get reports.
          const keyB = (await backendB.get(URL_FOR_B)).cacheKey;
          await new Promise((r) => setTimeout(r, 250));

          const newA = eventsA.slice(aBaseline);
          const newB = eventsB.slice(bBaseline);

          const aSawBKey = newA.some((e) => e.cacheKey === keyB);
          const bSawBKey = newB.some(
            (e) => e.type === 'downloadCompleted' && e.cacheKey === keyB,
          );
          if (aSawBKey || !bSawBKey) {
            return {
              ok: false,
              error: `event leak: A saw B's URL=${aSawBKey} expected false; B saw own URL=${bSawBKey} expected true`,
            };
          }

          // 4) Destroy isolation - destroying A must leave B usable.
          await backendA.destroy();
          let bStillUsable = false;
          try {
            const bList = await backendB.listAll();
            bStillUsable = bList.length === 1; // still has URL_FOR_B from step 3
          } catch (_err) {
            bStillUsable = false;
          }

          await backendB.destroy();

          return {
            ok: bStillUsable,
            data: {
              instanceIdA: idA,
              instanceIdB: idB,
              eventsAfromB: aSawBKey,
              eventsBfromOwn: bSawBKey,
              bUsableAfterAdestroy: bStillUsable,
              eventCountA: eventsA.length,
              eventCountB: eventsB.length,
            },
          };
        } finally {
          for (const u of unsubs) {
            try {
              u();
            } catch {
              /* listener already torn down with destroy() - fine */
            }
          }
        }
      },
    },
    // ── Plugin e2e (C++ factories from tester-plugins/demo_plugins.cpp) ──
    {
      id: 'plugin-loaded',
      label: 'Plugins: library loaded + all 4 factories registered',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        const loaded = await DemoPluginCounters.pluginsLoaded();
        return { ok: loaded === true, data: { loaded } };
      },
    },
    {
      id: 'plugin-size-guard',
      label: 'Plugins: size-guard caches a body within maxBytes, rejects one over it',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        // Through `createTestCache` rather than `MediaCache.create`, so the op
        // runs on web too: the low-level facade is native-only, and the
        // backend factory is where each engine gets its own half of the
        // plugin config. image/a is ~20 KB: 1 MB lets it through, 1 KB doesn't.
        // hook-counter goes first: a hook that throws stops the ones after it,
        // so it counts every write, the ones size-guard then rejects included.
        const sizeGuarded = (name: string, maxBytes: number) =>
          createTestCache({
            name: `${name}_${Date.now()}`,
            plugins: ['hook-counter', { type: 'size-guard', maxBytes }],
            webPlugins: [demoWebPlugins.hookCounter(), demoWebPlugins.sizeGuard(maxBytes)],
          });
        const counts = async () => ({
          writes: await DemoPluginCounters.getCounter('cacheWillWrite'),
          reads: await DemoPluginCounters.getCounter('cacheWillRead'),
          requests: await DemoPluginCounters.getCounter('requestWillStart'),
        });

        await DemoPluginCounters.reset();
        const within = await sizeGuarded('plugin_size_ok', 1024 * 1024);
        let accepted;
        try {
          const url = `${TEST_SERVER}/image/a?plugin-size-ok=${Date.now()}`;
          const r1 = await within.get(url);
          const r2 = await within.get(url);
          const bytesMatch = (await r1.data()).byteLength === (await r2.data()).byteLength;
          accepted = { r1Cache: r1.fromCache, r2Cache: r2.fromCache, bytesMatch, ...(await counts()) };
        } finally {
          await within.destroy();
        }

        await DemoPluginCounters.reset();
        const over = await sizeGuarded('plugin_size_reject', 1024);
        let rejected;
        try {
          const url = `${TEST_SERVER}/image/a?plugin-size-reject=${Date.now()}`;
          // One after the other: concurrent gets would share one download.
          let failures = 0;
          for (let attempt = 0; attempt < 2; attempt++) {
            failures += await over.get(url).then(() => 0, () => 1);
          }
          rejected = { failures, cached: await over.has(url), ...(await counts()) };
        } finally {
          await over.destroy();
        }

        return {
          ok:
            accepted.r1Cache === false && accepted.r2Cache === true && accepted.bytesMatch &&
            accepted.writes === 1 && accepted.reads === 1 && accepted.requests >= 2 &&
            rejected.failures === 2 && !rejected.cached && rejected.writes === 2 && rejected.reads === 0,
          data: { accepted, rejected },
        };
      },
    },
    {
      id: 'plugin-key-prefix',
      label: 'Plugins: key-prefix rewrites cache key via cacheKeyWillResolve',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.reset();
        const mc = await createTestCache({
          name: `plugin_prefix_${Date.now()}`,
          plugins: [{ type: 'key-prefix', prefix: 'demo/' }, 'hook-counter'],
          webPlugins: [demoWebPlugins.keyPrefix('demo/'), demoWebPlugins.hookCounter()],
        });
        try {
          const url = `${TEST_SERVER}/image/a?plugin-prefix=${Date.now()}`;
          const r = await mc.get(url);
          const keyResolves = await DemoPluginCounters.getCounter('cacheKeyWillResolve');
          const hasByResolvedKey = r?.cacheKey ? await mc.has(r.cacheKey) : false;
          return {
            ok: !!r && r.cacheKey.startsWith('demo/') && keyResolves >= 1 && hasByResolvedKey,
            data: { cacheKey: r?.cacheKey, keyResolves, hasByResolvedKey },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'plugin-evict-veto',
      label: 'Plugins: evict-veto protects "pinned/" keys via cacheWillEvict',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.reset();
        // Cache sized so 3 × ~12KB assets fit but a 4th forces eviction.
        const mc = await createTestCache({
          name: `plugin_veto_${Date.now()}`,
          maxSizeBytes: 40 * 1024,
          plugins: [
            { type: 'evict-veto', protectedPrefix: 'pinned/' },
            'hook-counter',
          ],
          webPlugins: [
            demoWebPlugins.evictVeto('pinned/'),
            demoWebPlugins.hookCounter(),
          ],
        });
        try {
          const urlFor = (tag: string) =>
            `${TEST_SERVER}/image/a?veto=${tag}-${Date.now()}`;
          await mc.get(urlFor('a'), { cacheKey: 'pinned/a' });
          await mc.get(urlFor('b'), { cacheKey: 'pinned/b' });
          await mc.get(urlFor('c'), { cacheKey: 'free/c' });
          await mc.get(urlFor('d'), { cacheKey: 'free/d' });
          const hasPinnedA = await mc.has('pinned/a');
          const hasPinnedB = await mc.has('pinned/b');
          const hasFreeC = await mc.has('free/c');
          const hasFreeD = await mc.has('free/d');
          const evictCalls = await DemoPluginCounters.getCounter('cacheWillEvict');
          return {
            ok: hasPinnedA && hasPinnedB && !(hasFreeC && hasFreeD) && evictCalls >= 1,
            data: { hasPinnedA, hasPinnedB, hasFreeC, hasFreeD, evictCalls },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── Custom strategy e2e (the C++ factory in
    //    tester-plugins/demo_strategies.cpp natively; its JS twin on web).
    //    `counted-cache-first` is cache-first with an `allowNetwork` option,
    //    and the handled counter tells "refused by the strategy" apart from
    //    "never reached it" (an unknown type, say).
    {
      id: 'strategy-custom-loaded',
      label: 'Strategies: demo library loaded + counted-cache-first registered',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        const loaded = await DemoPluginCounters.strategiesLoaded();
        return { ok: loaded === true, data: { loaded } };
      },
    },
    {
      id: 'strategy-custom-by-type',
      label: 'Strategies: a custom type resolves per request and from the stored entry',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetStrategyCounters();
        const type = 'counted-cache-first';
        const mc = await createTestCache({
          name: `strategy_by_type_${Date.now()}`,
          strategies: [{ type }],
          webStrategies: [new CountedCacheFirstWeb()],
        });
        try {
          const url = `${TEST_SERVER}/image/a?strategy-by-type=${Date.now()}`;
          const r1 = await mc.get(url, { strategy: type });
          // No strategy: the entry's stored type picks the strategy again.
          const r2 = await mc.get(url);
          const created = await DemoPluginCounters.strategyCreatedCount(type);
          const handled = await DemoPluginCounters.strategyHandledCount(type);
          return {
            ok: r1.fromCache === false && r2.fromCache === true && created === 1 && handled === 2,
            data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache, created, handled },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'strategy-custom-configured',
      label: 'Strategies: a configured instance carries its options to a bare-type request',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetStrategyCounters();
        const type = 'counted-cache-first';
        const mc = await createTestCache({
          name: `strategy_configured_${Date.now()}`,
          strategies: [{ type, allowNetwork: false }],
          webStrategies: [new CountedCacheFirstWeb(false)],
        });
        try {
          const url = `${TEST_SERVER}/image/a?strategy-configured=${Date.now()}`;
          let refused = false;
          try {
            await mc.get(url, { strategy: type });
          } catch {
            refused = true;
          }
          const cached = await mc.has(url);
          const created = await DemoPluginCounters.strategyCreatedCount(type);
          const handled = await DemoPluginCounters.strategyHandledCount(type);
          return {
            ok: refused && !cached && created === 1 && handled === 1,
            data: { refused, cached, created, handled },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'strategy-custom-request-options',
      label: 'Strategies: per-request options build a one-off instance, not a replacement',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetStrategyCounters();
        const type = 'counted-cache-first';
        const mc = await createTestCache({
          name: `strategy_request_options_${Date.now()}`,
          strategies: [{ type }],
          webStrategies: [new CountedCacheFirstWeb()],
        });
        try {
          const url = `${TEST_SERVER}/image/a?strategy-request-options=${Date.now()}`;
          // The JS engine ignores a custom descriptor's options (it resolves
          // the registered instance), so web passes the configured twin.
          const strict =
            Platform.OS === 'web' ? new CountedCacheFirstWeb(false) : { type, allowNetwork: false };
          let refused = false;
          try {
            await mc.get(url, { strategy: strict });
          } catch {
            refused = true;
          }
          const r2 = await mc.get(url, { strategy: type });
          const created = await DemoPluginCounters.strategyCreatedCount(type);
          const handled = await DemoPluginCounters.strategyHandledCount(type);
          return {
            ok: refused && r2.fromCache === false && created === 2 && handled === 2,
            data: { refused, r2Cache: r2.fromCache, created, handled },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── Custom eviction policy e2e (C++ factories from
    //    tester-plugins/demo_eviction_policies.cpp). Parallels the plugin
    //    ops above - same symbols, same RN bridge path, separate
    //    factory registry on the C++ side.
    {
      id: 'policy-loaded',
      label: 'Eviction policies: library loaded + all 3 factories registered',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        const loaded = await DemoPluginCounters.policiesLoaded();
        return { ok: loaded === true, data: { loaded } };
      },
    },
    {
      id: 'policy-priority-prefix',
      label: 'Eviction policies: priority-prefix protects "pinned/" on forced eviction',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetPolicyCounters();
        // Same cache size as plugin-evict-veto so a 4th ~12KB asset
        // forces eviction; priority-prefix must protect pinned/*.
        const mc = await NativeMediaCache.create({
          name: `policy_priority_${Date.now()}`,
          maxSizeBytes: 40 * 1024,
          evictionPolicy: { type: 'priority-prefix', protectedPrefix: 'pinned/' },
        });
        try {
          const urlFor = (tag: string) =>
            `${TEST_SERVER}/image/a?priority=${tag}-${Date.now()}`;
          await mc.get(urlFor('a'), { cacheKey: 'pinned/a' });
          await mc.get(urlFor('b'), { cacheKey: 'pinned/b' });
          await mc.get(urlFor('c'), { cacheKey: 'free/c' });
          await mc.get(urlFor('d'), { cacheKey: 'free/d' });
          const hasPinnedA = await mc.has('pinned/a');
          const hasPinnedB = await mc.has('pinned/b');
          const hasFreeC = await mc.has('free/c');
          const hasFreeD = await mc.has('free/d');
          const created = await DemoPluginCounters.policyCreatedCount('priority-prefix');
          const candidates = await DemoPluginCounters.policyCandidatesCount('priority-prefix');
          return {
            ok: hasPinnedA && hasPinnedB && !(hasFreeC && hasFreeD) && created >= 1 && candidates >= 1,
            data: { hasPinnedA, hasPinnedB, hasFreeC, hasFreeD, created, candidates },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'policy-evict-none',
      label: 'Eviction policies: evict-none preserves everything past budget',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetPolicyCounters();
        // Intentionally tight: 4 × ~12KB > 30KB budget, but the policy
        // refuses to surrender any candidate so every entry survives.
        const mc = await NativeMediaCache.create({
          name: `policy_none_${Date.now()}`,
          maxSizeBytes: 30 * 1024,
          evictionPolicy: { type: 'evict-none' },
        });
        try {
          const urlFor = (tag: string) =>
            `${TEST_SERVER}/image/a?none=${tag}-${Date.now()}`;
          await mc.get(urlFor('a'), { cacheKey: 'a' });
          await mc.get(urlFor('b'), { cacheKey: 'b' });
          await mc.get(urlFor('c'), { cacheKey: 'c' });
          await mc.get(urlFor('d'), { cacheKey: 'd' });
          const hasA = await mc.has('a');
          const hasB = await mc.has('b');
          const hasC = await mc.has('c');
          const hasD = await mc.has('d');
          const created = await DemoPluginCounters.policyCreatedCount('evict-none');
          const candidates = await DemoPluginCounters.policyCandidatesCount('evict-none');
          return {
            ok: hasA && hasB && hasC && hasD && created >= 1 && candidates === 0,
            data: { hasA, hasB, hasC, hasD, created, candidates },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── Custom C++ storage/index backend e2e (the EXAMPLE SQLite adapters
    //    from tester-plugins/sqlite_adapters_example.cpp). Proves the RN app
    //    can select a host-authored native backend by type name - "sqlite" is
    //    NOT in the cache core; it's compiled into the DemoPlugins pod / the
    //    app CMake from the shared example + a fetched amalgamation. Parallels
    //    the iOS/Android SqliteAdapterE2E tests.
    {
      id: 'sqlite-loaded',
      label: 'SQLite backend: example linked + "sqlite" factories registered',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        const loaded = await DemoPluginCounters.sqliteLoaded();
        return { ok: loaded === true, data: { loaded } };
      },
    },
    {
      id: 'sqlite-index',
      label: 'SQLite backend: index round-trips + persists via the C++ adapter',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetSqliteCounters();
        const name = `sqlite_index_${Date.now()}`;
        const url = `${TEST_SERVER}/image/a?sqlite-index=${Date.now()}`;
        // First instance caches through the SQLite index, then is destroyed so
        // the index flushes to disk.
        const mc1 = await NativeMediaCache.create({ name, indexAdapterType: 'sqlite' });
        let r1Cache: boolean;
        try {
          const r1 = await mc1.get(url);
          r1Cache = r1?.fromCache ?? false;
        } finally {
          await mc1.destroy();
        }
        // Cold reopen on the same name (same basePath) + same backend: the entry
        // must rehydrate from index.sqlite without re-downloading.
        const mc2 = await NativeMediaCache.create({ name, indexAdapterType: 'sqlite' });
        try {
          const persisted = await mc2.has(url);
          const indexCreated = await DemoPluginCounters.sqliteIndexCreatedCount();
          return {
            ok: r1Cache === false && persisted === true && indexCreated >= 1,
            data: { r1Cache, persisted, indexCreated },
          };
        } finally {
          await mc2.destroy();
        }
      },
    },
    {
      id: 'sqlite-storage',
      label: 'SQLite backend: bytes round-trip through the C++ storage adapter',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetSqliteCounters();
        const mc = await NativeMediaCache.create({
          name: `sqlite_storage_${Date.now()}`,
          storageAdapterType: 'sqlite',
        });
        try {
          const url = `${TEST_SERVER}/image/a?sqlite-storage=${Date.now()}`;
          const r1 = await mc.get(url);
          const r2 = await mc.get(url);
          const r1Cache = r1?.fromCache ?? false;
          const r2Cache = r2?.fromCache ?? false;
          const storageCreated = await DemoPluginCounters.sqliteStorageCreatedCount();
          // No file holds a SQLite body: data() reads it through the cache,
          // and the hit's src is a blob: (iOS) or content:// (Android) URL.
          const fetched = new Uint8Array(r1 ? await r1.data() : new ArrayBuffer(0));
          const cached = new Uint8Array(r2 ? await r2.data() : new ArrayBuffer(0));
          const sameBytes =
            fetched.length > 0 &&
            fetched.length === cached.length &&
            fetched.every((b, i) => b === cached[i]);
          const hitSrc = r2?.src ?? '';
          const srcLoadable = hitSrc.startsWith('blob:') || hitSrc.startsWith('content://');
          return {
            ok: r1Cache === false && r2Cache === true && storageCreated >= 1 && sameBytes && srcLoadable,
            data: { r1Cache, r2Cache, storageCreated, bytes: cached.length, sameBytes, hitSrc },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'sqlite-both',
      label: 'SQLite backend: both surfaces (index + storage) via C++ adapters',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        await DemoPluginCounters.resetSqliteCounters();
        const mc = await NativeMediaCache.create({
          name: `sqlite_both_${Date.now()}`,
          indexAdapterType: 'sqlite',
          storageAdapterType: 'sqlite',
        });
        try {
          const url = `${TEST_SERVER}/image/a?sqlite-both=${Date.now()}`;
          const r1 = await mc.get(url);
          const r2 = await mc.get(url);
          const r1Cache = r1?.fromCache ?? false;
          const r2Cache = r2?.fromCache ?? false;
          const indexCreated = await DemoPluginCounters.sqliteIndexCreatedCount();
          const storageCreated = await DemoPluginCounters.sqliteStorageCreatedCount();
          return {
            ok:
              r1Cache === false &&
              r2Cache === true &&
              indexCreated >= 1 &&
              storageCreated >= 1,
            data: { r1Cache, r2Cache, indexCreated, storageCreated },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // The EXAMPLE encrypting storage adapter (tester-plugins/xor_fs_adapter_example.cpp):
    // files keep the default layout but hold sealed bytes, so the hit has no
    // file and its body is read back through the adapter, decrypted.
    {
      id: 'xor-fs-storage',
      label: 'xor-fs backend: sealed bytes read back plain through the C++ adapter',
      fn: async () => {
        if (!DemoPluginCounters) {
          return { ok: false, error: 'DemoPluginCounters native module not found' };
        }
        const loaded = await DemoPluginCounters.xorFsLoaded();
        await DemoPluginCounters.resetXorFsCounters();
        const mc = await NativeMediaCache.create({
          name: `xor_fs_storage_${Date.now()}`,
          storageAdapterType: 'xor-fs',
          storageAdapterConfig: { key: 'rn-e2e-key' },
        });
        try {
          const url = `${TEST_SERVER}/image/a?xor-fs=${Date.now()}`;
          const r1 = await mc.get(url);
          const r2 = await mc.get(url);
          const r1Cache = r1?.fromCache ?? false;
          const r2Cache = r2?.fromCache ?? false;
          const created = await DemoPluginCounters.xorFsCreatedCount();
          const fetched = new Uint8Array(r1 ? await r1.data() : new ArrayBuffer(0));
          const cached = new Uint8Array(r2 ? await r2.data() : new ArrayBuffer(0));
          const sameBytes =
            fetched.length > 0 &&
            fetched.length === cached.length &&
            fetched.every((b, i) => b === cached[i]);
          const hitSrc = r2?.src ?? '';
          const srcLoadable = hitSrc.startsWith('blob:') || hitSrc.startsWith('content://');
          return {
            ok: loaded && r1Cache === false && r2Cache === true && created >= 1 && sameBytes && srcLoadable,
            data: { loaded, r1Cache, r2Cache, created, bytes: cached.length, sameBytes, hitSrc },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── Index persistence & coherence (index-persistence design §5) ──
    //
    // Exercises the config groups + flushIndex() end-to-end: through the RN
    // module → C++ core on a device, through the JS engine on web. Two
    // instances with the SAME name act as two "realms" over one shared index
    // (per-entry records, granular) - one directory on a device, one storage
    // adapter on web (see `webStorageFor`).
    {
      id: 'index-flush-through',
      label: 'Index: through-mode + flushIndex durable before shutdown',
      fn: async () => {
        const name = `idx_flush_${Date.now()}`;
        const url = `${TEST_SERVER}/image/a?idx-flush=${Date.now()}`;
        // Writer with through-mode persistence: every index mutation lands in
        // the backing store immediately - no debounce window to lose.
        const mcA = await createTestCache({
          name,
          indexPersistence: { mode: 'through' },
        });
        try {
          const r1 = await mcA.get(url);
          const miss = !(r1?.fromCache ?? true);
          await mcA.flushIndex(); // explicit durability point (no-op after through writes)
          // Second instance on the same name - WITHOUT destroying A first.
          // Pre-flush/through the entry would only be durable after destroy();
          // seeing it from a fresh load proves the records are already in the
          // shared store.
          const mcB = await createTestCache({ name });
          try {
            const visible = await mcB.has(url);
            return { ok: miss && visible === true, data: { miss, visible } };
          } finally {
            await mcB.destroy();
          }
        } finally {
          await mcA.destroy();
        }
      },
    },
    {
      id: 'index-coherence-readthrough',
      label: 'Index: readThrough sees cross-realm create + delete',
      fn: async () => {
        const name = `idx_coh_${Date.now()}`;
        const url = `${TEST_SERVER}/image/a?idx-coh=${Date.now()}`;
        // Realm A: writer (default coalesced persistence).
        //
        // `readThrough` without `shared` marks A as the eviction owner, and
        // every realm sharing an index must declare one flag or the other.
        // Left bare, A believes it owns the store alone: its flush claims the
        // whole set, which compacts the index into a new generation and moves
        // the pointer under B. Mirrors makeEvictionOwner() in the C++ test
        // (cpp/libmediacache/tests/test_index_coherence.cpp).
        const mcA = await createTestCache({
          name,
          indexCoherence: { readThrough: true },
        });
        // Realm B: reader with read-through - loaded BEFORE A's write, so it
        // can only see the entry by consulting the shared backend per read.
        const mcB = await createTestCache({
          name,
          indexCoherence: { readThrough: true },
        });
        try {
          const before = await mcB.has(url); // not written yet
          const r1 = await mcA.get(url);
          const miss = !(r1?.fromCache ?? true);
          await mcA.flushIndex(); // push A's records to the shared store
          const afterCreate = await mcB.has(url); // cross-realm create visible
          await mcA.invalidate(url);
          await mcA.flushIndex(); // push the removal
          const afterDelete = await mcB.has(url); // cross-realm delete visible
          return {
            ok: !before && miss && afterCreate === true && afterDelete === false,
            data: { before, miss, afterCreate, afterDelete },
          };
        } finally {
          await mcB.destroy();
          await mcA.destroy();
        }
      },
    },
    {
      id: 'etag-update',
      label: 'ETag: SWR 200 updates data',
      fn: async () => {
        await backend.clear();
        const r1 = await backend.get(`${TEST_SERVER}/etag/update`);
        const initialSize = r1.sizeBytes;
        const r2 = await backend.get(`${TEST_SERVER}/etag/update`, { strategy: 'stale-while-revalidate' });
        await new Promise(res => setTimeout(res, 2000));
        const r3 = await backend.get(`${TEST_SERVER}/etag/update`);
        const sizeChanged = r3.sizeBytes !== initialSize && r3.sizeBytes > 0;
        return {
          ok: !r1.fromCache && r2.fromCache && r3.fromCache && sizeChanged,
          data: { r1Cache: r1.fromCache, r2Cache: r2.fromCache, r3Cache: r3.fromCache, initialSize, finalSize: r3.sizeBytes },
        };
      },
    },

    // ── GetOptions.pinned + GetOptions.priority - per-request fields ──
    //
    // B5 of the cross-SDK config + per-request shape alignment closed
    // the parity gap on these two fields (priority added to Swift /
    // Kotlin / Flutter / Capacitor; pinned added to Flutter - see
    // PRE_RELEASE_AUDIT.md §C20-B5). These ops are the RN-side e2e
    // anchors that the CLI runner asserts against in
    // `e2e/cache-integration.test.ts`.
    //
    // Mirrors:
    //   • Swift  - MediaCacheTests.testGetWithPinnedOption / testPriorityOrdering
    //   • Kotlin - MediaCacheInstrumentedTest.getPinnedOptionPinsEntry / priorityOrdering
    //   • Flutter - integration_test/get_options_test.dart
    {
      id: 'getoptions-pinned-survives-eviction',
      label: 'GetOptions.pinned: pinned-at-fetch entry survives eviction',
      fn: async () => {
        // Budget sized so the pinned 20 KB asset + 1 unpinned 30 KB
        // asset fits but a 4th get forces eviction. With pinned/a
        // protected, only free/* should be evicted.
        const mc = await createTestCache({
          name: `getopts_pinned_${Date.now()}`,
          maxSizeBytes: 60 * 1024,
        });
        try {
          const urlFor = (path: string, tag: string) =>
            `${TEST_SERVER}${path}?pinned=${tag}-${Date.now()}`;
          // a is /image/a (20 KB) and pinned at fetch-time.
          await mc.get(urlFor('/image/a', 'a'), {
            pinned: true,
            cacheKey: 'pinned/a',
          });
          // b/c/d are 30 KB each (/image/c) - three of those plus
          // pinned/a is well over 60 KB so eviction is forced.
          await mc.get(urlFor('/image/c', 'b'), { cacheKey: 'free/b' });
          await mc.get(urlFor('/image/c', 'c'), { cacheKey: 'free/c' });
          await mc.get(urlFor('/image/c', 'd'), { cacheKey: 'free/d' });

          const hasPinnedA = await mc.has('pinned/a');
          const hasFreeB = await mc.has('free/b');
          const hasFreeC = await mc.has('free/c');
          const hasFreeD = await mc.has('free/d');
          const entryA = await mc.getEntry('pinned/a');
          const pinnedFlag = entryA?.pinned === true;
          // At least one free/* entry must have been evicted to prove
          // the cache actually exceeded budget; pinned/a must survive.
          const someFreeEvicted = !(hasFreeB && hasFreeC && hasFreeD);
          return {
            ok: hasPinnedA && pinnedFlag && someFreeEvicted,
            data: {
              hasPinnedA,
              pinnedFlag,
              hasFreeB,
              hasFreeC,
              hasFreeD,
              someFreeEvicted,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'getoptions-priority-ordering',
      label: 'GetOptions.priority: high finishes before normal before low',
      fn: async () => {
        // maxConcurrentDownloads=1 forces the download manager to
        // serialise - only one slot, so priorities determine queue
        // order. We park the slot on a slow blocker first, then
        // enqueue three siblings at low/normal/high so the queue must
        // re-order them before the blocker finishes.
        const mc = await createTestCache({
          name: `getopts_prio_${Date.now()}`,
          maxConcurrentDownloads: 1,
        });
        try {
          const tag = `${Date.now()}`;
          // 6 s of blocker, not 1.5: the window has to cover three bridge
          // round-trips on whatever device this runs on, and on a CI emulator
          // it did not. Nothing here is idle time - the siblings drain the
          // moment it ends.
          const blockerUrl =
            `${TEST_SERVER}/image/a?prio=blocker-${tag}&__delay_ms=6000`;
          const lowUrl = `${TEST_SERVER}/image/a?prio=low-${tag}`;
          const normalUrl = `${TEST_SERVER}/image/a?prio=normal-${tag}`;
          const highUrl = `${TEST_SERVER}/image/a?prio=high-${tag}`;

          const order: string[] = [];
          const notes: string[] = [];
          const blocker = mc.get(blockerUrl, { priority: 'normal' });
          // Wait for the blocker to actually hold the only slot. This used to
          // be `sleep(50)`, and the whole assertion rests on it: with the slot
          // still free, the first sibling to arrive runs immediately and
          // priority never gets a say. That is exactly what a loaded CI
          // emulator produced for the Ionic twin of this op - `low` first,
          // order ["low","high","normal"], reported as a priority bug.
          const parked = await waitForQueue(mc, (s) => s.activeDownloads >= 1);
          if (!parked.ok) notes.push('blocker never took the slot');
          // Enqueue in inverse priority order so the assertion proves
          // priority - not enqueue-order - drives completion.
          const lowP = mc.get(lowUrl, { priority: 'low' }).then(() => {
            order.push('low');
          });
          const normalP = mc.get(normalUrl, { priority: 'normal' }).then(() => {
            order.push('normal');
          });
          const highP = mc.get(highUrl, { priority: 'high' }).then(() => {
            order.push('high');
          });
          // All three have to be waiting *together* before the slot frees, or
          // the queue never has to choose between them. Checked rather than
          // assumed, so that a device too slow to get them there says so
          // instead of failing as a wrong order.
          const queued = await waitForQueue(mc, (s) => s.queuedDownloads >= 3);
          if (!queued.ok) {
            notes.push(`only ${queued.queuedDownloads}/3 siblings queued behind the blocker`);
          }
          await Promise.all([blocker, lowP, normalP, highP]);

          const orderOk =
            order.length === 3 &&
            order[0] === 'high' &&
            order[1] === 'normal' &&
            order[2] === 'low';
          return {
            ok: orderOk && notes.length === 0,
            data: { order, notes },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    // ── CachedMedia body methods (data() / text() / json()) ───────
    //
    // Drive the body-reader API end-to-end: through the real RN bridge on
    // Android and iOS, through the JS engine on web. Each op builds its own
    // cache (the public hook returns `entry.media` with the same body
    // methods, but a cache of its own keeps these ops independent of the
    // React adapter). The JSI and bridge-fallback ops below are about how
    // the native engine moves the bytes, so they build a NativeMediaCache.
    //
    // Each test cleans up its instance with `destroy()` so the JNI/iOS
    // bridge state stays test-isolated.

    {
      // A ranged read had no op on any platform. It is registered here as well
      // as on Capacitor because `range` is a core feature both facades declare,
      // and the gap that hid a shape mismatch on the other binding's streaming
      // paths was the absence of coverage, not the binding.
      id: 'range-get-window',
      label: 'get({ range }): returns exactly the window',
      fn: async () => {
        // A `/media/` fixture, because those are the Range-aware routes: the
        // `/image/` ones answer 200 with the whole body, which sends the engine
        // down its "server ignored Range" fallback and caches everything - a
        // real window never gets tested.
        const url = assetUrl('long');
        const WINDOW = 64 * 1024;
        const mc = await createTestCache({ name: `range_get_${Date.now()}` });
        try {
          const r = await mc.get(url, { range: { fromBytes: 0, toBytes: WINDOW } });
          // A ranged get persists the window under the same key; `readRange`
          // is how the backend contract says to read it back.
          const buf = await mc.readRange(url, 0, WINDOW);
          const fileBytes = await assetBytes('long');
          return {
            ok:
              buf?.byteLength === WINDOW &&
              r.sizeBytes === WINDOW &&
              r.sizeBytes < fileBytes,
            data: { byteLength: buf?.byteLength ?? 0, sizeBytes: r.sizeBytes, fileBytes },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'range-get-offset-window',
      label: 'get({ range }): honours a non-zero start',
      fn: async () => {
        const url = assetUrl('long');
        const START = 1024 * 1024;
        const WINDOW = 32 * 1024;
        const mc = await createTestCache({ name: `range_off_${Date.now()}` });
        try {
          const r = await mc.get(url, {
            range: { fromBytes: START, toBytes: START + WINDOW },
          });
          const buf = await mc.readRange(url, START, START + WINDOW);
          // Only the window is cached, so the entry holds the window rather
          // than everything up to it - which is what distinguishes a real
          // ranged fetch from a whole-file download that got sliced.
          const ranges = await mc.getBufferedRanges(url);
          return {
            ok:
              buf?.byteLength === WINDOW &&
              r.sizeBytes === WINDOW &&
              ranges.length === 1 &&
              ranges[0].fromBytes === START,
            data: { byteLength: buf?.byteLength ?? 0, sizeBytes: r.sizeBytes, ranges },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      // Passes on this binding already - its web backend hands the whole
      // config to the engine. Registered so the setting has coverage on both
      // hybrids rather than only on the one where it was broken.
      id: 'config-include-query-string-off',
      label: 'config: includeQueryString false is honoured',
      fn: async () => {
        const mc = await createTestCache({
          name: `inc_qs_${Date.now()}`,
          includeQueryString: false,
        });
        try {
          const signed = `${TEST_SERVER}/image/a?token=abc&v=1`;
          const resigned = `${TEST_SERVER}/image/a?token=zzz&v=9`;
          const first = await mc.get(signed);
          // A re-signed URL for the same asset is what this setting exists for.
          const second = await mc.get(resigned);
          return {
            ok: !!first && second?.fromCache === true,
            data: {
              firstFromCache: first?.fromCache,
              secondFromCache: second?.fromCache,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-data',
      label: 'CachedMedia.data(): returns binary bytes',
      fn: async () => {
        const mc = await createTestCache({ name: `body_data_${Date.now()}` });
        try {
          const r = await mc.get(`${TEST_SERVER}/image/a`);
          if (!r) return { ok: false, error: 'cache.get returned null' };
          const buf = await r.data();
          // /image/a is 20 KB of 0xAA bytes (deterministic test fixture).
          const view = new Uint8Array(buf);
          const allAA = view.length > 0 && view.every((b) => b === 0xAA);
          return {
            ok: buf instanceof ArrayBuffer && view.length === 20 * 1024 && allAA,
            data: {
              isArrayBuffer: buf instanceof ArrayBuffer,
              byteLength: view.length,
              firstByte: view[0],
              lastByte: view[view.length - 1],
              fromCache: r.fromCache,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-text',
      label: 'CachedMedia.text(): decodes UTF-8 incl. multibyte',
      fn: async () => {
        const mc = await createTestCache({ name: `body_text_${Date.now()}` });
        try {
          const r = await mc.get(`${TEST_SERVER}/text/sample`);
          if (!r) return { ok: false, error: 'cache.get returned null' };
          const txt = await r.text();
          // Exempt from the em-dash sweep: must match the server fixture byte
          // for byte (see test-server/index.js).
          const expected = 'hello, 世界 — résumé';
          return {
            ok: txt === expected,
            data: { length: txt.length, expectedLength: expected.length, sample: txt.slice(0, 32) },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-json',
      label: 'CachedMedia.json<T>(): parses JSON payload',
      fn: async () => {
        type Sample = { ok: boolean; n: number; msg: string; items: string[] };
        const mc = await createTestCache({ name: `body_json_${Date.now()}` });
        try {
          const r = await mc.get(`${TEST_SERVER}/json/sample`);
          if (!r) return { ok: false, error: 'cache.get returned null' };
          const parsed = await r.json<Sample>();
          const ok =
            parsed.ok === true &&
            parsed.n === 42 &&
            parsed.msg === 'hello, 世界' &&
            Array.isArray(parsed.items) &&
            parsed.items.length === 3 &&
            parsed.items[0] === 'a';
          return { ok, data: parsed };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-cache-hit-bytes-match',
      label: 'CachedMedia: bytes identical across miss + hit',
      fn: async () => {
        const mc = await createTestCache({ name: `body_consistency_${Date.now()}` });
        try {
          const url = `${TEST_SERVER}/image/b`;
          const r1 = await mc.get(url);
          if (!r1) return { ok: false, error: 'first get returned null' };
          const buf1 = new Uint8Array(await r1.data());

          const r2 = await mc.get(url);
          if (!r2) return { ok: false, error: 'second get returned null' };
          const buf2 = new Uint8Array(await r2.data());

          // Identical length AND identical first/last/random-mid bytes.
          // We avoid full-buffer comparison to keep the result payload
          // small (Detox extracts via getAttributes()).
          const sameLen = buf1.length === buf2.length;
          const mid = (buf1.length / 2) | 0;
          const sameContent =
            sameLen &&
            buf1[0] === buf2[0] &&
            buf1[mid] === buf2[mid] &&
            buf1[buf1.length - 1] === buf2[buf2.length - 1];

          return {
            ok: r1.fromCache === false && r2.fromCache === true && sameContent,
            data: {
              missFromCache: r1.fromCache,
              hitFromCache: r2.fromCache,
              len1: buf1.length,
              len2: buf2.length,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-jsi-installed',
      label: 'JSI fast path is live (globalThis.__mc_readBytes)',
      fn: async () => {
        // Touch the cache so the TurboModule constructs and `installJSI()`
        // gets a chance to run (lazy on first body read; eager on new arch
        // via getTurboModule's runtimeExecutor). Then check whether the
        // host fn made it onto the JS global.
        //
        // The test app runs Hermes + new arch on both Android and iOS
        // (gradle.properties: newArchEnabled=true, hermesEnabled=true;
        // Podfile.properties.json: "newArchEnabled": "true"), so the
        // JSI path MUST install. A failure here is a real regression -
        // either the native install threw, the runtime pointer was null,
        // or installJSI() ran on the wrong thread.
        const mc = await NativeMediaCache.create({ name: `body_jsi_check_${Date.now()}` });
        try {
          const r = await mc.get(`${TEST_SERVER}/text/sample`);
          if (!r) return { ok: false, error: 'cache.get returned null' };
          // Trigger attachBodyMethods → tryInstallJSI(). Awaiting a body
          // read also forces install attempt synchronously.
          await r.text();
          const installed =
            typeof (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes === 'function';
          return {
            ok: installed,
            error: installed
              ? undefined
              : 'globalThis.__mc_readBytes was not installed - JSI fast path is broken on this device',
            data: { jsiInstalled: installed },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-bridge-fallback-proves-path',
      label: 'CachedMedia body methods work via native bridge fallback (base64) when JSI is unavailable',
      fn: async () => {
        // Mirror image of `body-jsi-proves-path` - proves the *native
        // bridge* branch in `readCachedBytes()` (jsi-bridge.ts) returns
        // correct bytes/text/json too. This is what RN consumers on JSC,
        // arch transitions, or anywhere the JSI install threw will end
        // up exercising in production.
        //
        // We can't disable JSI install at the native level (it's already
        // run by the time this op fires), but we don't need to - we just
        // remove the JS-side dispatcher's view of the host fn:
        //
        //   1. Warm up so JSI is fully installed (lets us prove the test
        //      itself isn't masking a broken install).
        //   2. Stash + delete `globalThis.__mc_readBytes`. The next call
        //      to `readCachedBytes()` will skip tier 1 and dispatch to
        //      the bound `bridgeReader` we passed into `attachBodyMethods`.
        //   3. Replace `globalThis.fetch` with a trip-wire that throws
        //      on every call - proves we *aren't* falling all the way
        //      through to tier 3.
        //   4. Probe the native module once via the real public API to
        //      capture the raw base64 payload (counter signal: bridge
        //      route MUST hit the network module).
        //   5. Run `.data() / .text() / .json()` on fresh entries.
        //   6. Assert: fetch trip-wire never fired, JSI was never
        //      reachable mid-test, AND the bytes are correct (proves
        //      the bridge path isn't returning garbage).
        //   7. Restore both globals so subsequent ops are unaffected.
        type GlobalWithReadBytes = {
          __mc_readBytes?: (path: string) => ArrayBuffer;
          fetch: typeof fetch;
        };
        const g = globalThis as GlobalWithReadBytes;

        const mc = await NativeMediaCache.create({ name: `body_bridge_proof_${Date.now()}` });
        try {
          // 1. Warm up JSI install. If the device can install, we know
          //    the bridge fallback will only fire because of step 2.
          const warmup = await mc.get(`${TEST_SERVER}/text/sample`);
          if (!warmup) return { ok: false, error: 'warmup get returned null' };
          await warmup.text();
          const jsiWasInstalled = typeof g.__mc_readBytes === 'function';
          if (!jsiWasInstalled) {
            return {
              ok: false,
              error:
                'JSI was never installed - this op cannot prove the bridge fallback works because there is nothing to fall back from',
            };
          }

          // 2. Yank JSI from the JS-side dispatcher.
          const original = g.__mc_readBytes;
          g.__mc_readBytes = undefined;

          // 3. Trip-wire fetch - any fall-through to tier 3 is a bug.
          const originalFetch = g.fetch;
          let fetchCalls = 0;
          g.fetch = (() => {
            fetchCalls += 1;
            throw new Error('fetch was called - bridge fallback failed to dispatch');
          }) as unknown as typeof fetch;

          let textOk = false;
          let dataLen = 0;
          let jsonOk = false;
          let jsiSeenMidTest = false;
          try {
            // 4. Three body methods, three fresh `mc.get()` calls. Each
            //    routes through `attachBodyMethods` → `readCachedBytes`
            //    → `bridgeReader` (which is `nm.readBytes(instanceId, cacheKey)`
            //    bound at MediaCache construction time).
            const rData = await mc.get(`${TEST_SERVER}/image/a`);
            if (!rData) throw new Error('image get returned null');
            const buf = await rData.data();
            dataLen = buf.byteLength;
            if (typeof g.__mc_readBytes === 'function') jsiSeenMidTest = true;

            const rText = await mc.get(`${TEST_SERVER}/text/sample`);
            if (!rText) throw new Error('text get returned null');
            const txt = await rText.text();
            textOk = txt === 'hello, 世界 — résumé';
            if (typeof g.__mc_readBytes === 'function') jsiSeenMidTest = true;

            const rJson = await mc.get(`${TEST_SERVER}/json/sample`);
            if (!rJson) throw new Error('json get returned null');
            const parsed = await rJson.json<{ ok: boolean; n: number }>();
            jsonOk = parsed.ok === true && parsed.n === 42;
            if (typeof g.__mc_readBytes === 'function') jsiSeenMidTest = true;
          } finally {
            // 7. Restore globals.
            g.fetch = originalFetch;
            g.__mc_readBytes = original;
          }

          return {
            ok:
              fetchCalls === 0 &&
              !jsiSeenMidTest &&
              dataLen === 20 * 1024 &&
              textOk &&
              jsonOk,
            data: { fetchCalls, jsiSeenMidTest, dataLen, textOk, jsonOk },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    {
      id: 'body-jsi-proves-path',
      label: 'CachedMedia body methods actually USE the JSI host fn (not fetch)',
      fn: async () => {
        // Strongest guarantee that the JSI path - not the fetch fallback
        // - is what the body methods are exercising on-device:
        //   1. Run a throwaway body read so `tryInstallJSI()` fires.
        //   2. Hard-assert `globalThis.__mc_readBytes` is now a function.
        //   3. Wrap the host fn with a spy that counts calls.
        //   4. Replace `globalThis.fetch` with one that throws on every
        //      call.
        //   5. Run `.data() / .text() / .json()` against fresh entries.
        //      If the JSI dispatch in `readCachedBytes()` (jsi-bridge.ts)
        //      ever falls through to fetch, every method will throw and
        //      this op fails. If it stays on the JSI branch, the spy
        //      counter is bumped 3× and the bytes round-trip cleanly.
        //   6. Restore original fetch + host fn so subsequent ops are
        //      unaffected.
        type GlobalWithReadBytes = {
          __mc_readBytes?: (path: string) => ArrayBuffer;
          fetch: typeof fetch;
        };
        const g = globalThis as GlobalWithReadBytes;

        const mc = await NativeMediaCache.create({ name: `body_jsi_proof_${Date.now()}` });
        try {
          // 1. Force the JSI install attempt.
          const warmup = await mc.get(`${TEST_SERVER}/text/sample`);
          if (!warmup) return { ok: false, error: 'warmup get returned null' };
          await warmup.text();

          // 2. Hard-fail when the host fn isn't installed. The test app
          //    runs new arch + Hermes on both platforms - anything else
          //    is a regression.
          const original = g.__mc_readBytes;
          if (typeof original !== 'function') {
            return {
              ok: false,
              error: 'globalThis.__mc_readBytes not installed - cannot prove JSI path is in use',
            };
          }

          // 3. Spy wrapper.
          let jsiCalls = 0;
          g.__mc_readBytes = (path: string): ArrayBuffer => {
            jsiCalls += 1;
            return original(path);
          };

          // 4. Trip-wire fetch - any fall-through to the fetch path will
          //    throw and bubble up as the op's error.
          const originalFetch = g.fetch;
          let fetchCalls = 0;
          g.fetch = (() => {
            fetchCalls += 1;
            throw new Error('fetch was called - JSI fast path failed to dispatch');
          }) as unknown as typeof fetch;

          let textOk = false;
          let dataLen = 0;
          let jsonOk = false;
          try {
            // 5. Three body methods, three fresh `mc.get()` calls so each
            //    `attachBodyMethods` invocation really does its own read.
            const rData = await mc.get(`${TEST_SERVER}/image/a`);
            if (!rData) throw new Error('image get returned null');
            const buf = await rData.data();
            dataLen = buf.byteLength;

            const rText = await mc.get(`${TEST_SERVER}/text/sample`);
            if (!rText) throw new Error('text get returned null');
            const txt = await rText.text();
            textOk = txt === 'hello, 世界 — résumé';

            const rJson = await mc.get(`${TEST_SERVER}/json/sample`);
            if (!rJson) throw new Error('json get returned null');
            const parsed = await rJson.json<{ ok: boolean; n: number }>();
            jsonOk = parsed.ok === true && parsed.n === 42;
          } finally {
            // 6. Restore globals - leaving a throwing fetch in place
            //    would break every subsequent op in the test run.
            g.fetch = originalFetch;
            g.__mc_readBytes = original;
          }

          return {
            ok:
              jsiCalls === 3 &&
              fetchCalls === 0 &&
              dataLen === 20 * 1024 &&
              textOk &&
              jsonOk,
            data: { jsiCalls, fetchCalls, dataLen, textOk, jsonOk },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── put() Detox ops ─────────────────────────────────────────────
    // Mirror the §put-without-url / §put-persists-defaults rows in
    // TEST_MATRIX.md. Each op exercises one branch of the cross-SDK
    // `MediaCache.put` contract end-to-end through the RN bridge and
    // back through the JS facade.
    {
      id: 'put-with-url',
      label: 'put: stores entry against url',
      fn: async () => {
        await backend.clear();
        // Fixed bytes so the assertion can verify the round-trip
        // through the base64 bridge picked up the right payload size.
        const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const url = `${TEST_SERVER}/put/a`;
        const cacheKey = await backend.put(url, data);
        const entry = await backend.getEntry(cacheKey);
        return {
          ok: entry != null && entry.complete && entry.totalSize === 8,
          data: {
            cacheKey,
            totalSize: entry?.totalSize,
            complete: entry?.complete,
            url: entry?.url,
          },
        };
      },
    },
    {
      id: 'put-without-url',
      label: 'put: cacheKey-only entry (no refetch URL)',
      fn: async () => {
        await backend.clear();
        const data = new Uint8Array([10, 20, 30, 40]);
        const cacheKey = await backend.put(null, data, { cacheKey: 'put-keyless' });
        const entry = await backend.getEntry(cacheKey);
        return {
          // URL must be empty for keyless puts so the strategy engine
          // skips refetch on expiry. `refetchable` is the JS-side flag
          // surfaced via requestDefaults - should be false here.
          ok:
            entry != null &&
            entry.complete &&
            entry.totalSize === 4 &&
            entry.requestDefaults.refetchable === false &&
            (!entry.url || entry.url === ''),
          data: {
            cacheKey,
            url: entry?.url,
            refetchable: entry?.requestDefaults.refetchable,
          },
        };
      },
    },
    {
      id: 'put-missing-cache-key-rejects',
      label: 'put: throws when url=null and no cacheKey',
      fn: async () => {
        let threw = false;
        try {
          await backend.put(null, new Uint8Array([0]), {});
        } catch (e) {
          threw = true;
        }
        return { ok: threw, data: { threw } };
      },
    },
    {
      id: 'put-persists-defaults',
      label: 'put: options are persisted as requestDefaults',
      fn: async () => {
        await backend.clear();
        const data = new Uint8Array([1, 2, 3]);
        const url = `${TEST_SERVER}/put/with-defaults`;
        const cacheKey = await backend.put(url, data, {
          strategy: 'stale-while-revalidate',
          priority: 'high',
          ignoreServerHeaders: true,
          headers: { 'X-Test': 'put' },
          credentials: 'include',
        });
        const entry = await backend.getEntry(cacheKey);
        const rd = entry?.requestDefaults;
        return {
          ok:
            rd?.strategy === 'stale-while-revalidate' &&
            rd?.priority === 'high' &&
            rd?.ignoreServerHeaders === true &&
            rd?.credentials === 'include' &&
            rd?.headers?.['X-Test'] === 'put' &&
            rd?.refetchable === true,
          data: rd ?? null,
        };
      },
    },
    {
      id: 'put-then-get-cache-only',
      label: 'put + get(cache-only): returns stored bytes without fetch',
      fn: async () => {
        await backend.clear();
        const data = new Uint8Array([99, 98, 97, 96, 95]);
        const cacheKey = await backend.put(null, data, {
          cacheKey: 'put-then-get',
        });
        const r = await backend.get('put-then-get', {
          strategy: 'cache-only',
          cacheKey: 'put-then-get',
        });
        return {
          ok:
            r != null &&
            r.fromCache === true &&
            r.sizeBytes === 5 &&
            r.cacheKey === cacheKey,
          data: { fromCache: r?.fromCache, sizeBytes: r?.sizeBytes, cacheKey: r?.cacheKey },
        };
      },
    },
    {
      id: 'put-from-file-copy',
      label: 'put: { path } copy mode leaves source in place',
      fn: async () => {
        // Lazy-imported so the JS backend (web) can skip these ops cleanly -
        // expo-file-system has no web shim that exposes a real on-disk path.
        const FileSystem = await import('expo-file-system');
        await backend.clear();
        const srcPath =
          (FileSystem.cacheDirectory ?? '') + `mc-put-src-${Date.now()}-c.bin`;
        await FileSystem.writeAsStringAsync(srcPath, 'aGVsbG8tZmlsZS1jb3B5', {
          encoding: FileSystem.EncodingType.Base64,
        });

        const url = `${TEST_SERVER}/put-file/copy.bin`;
        const cacheKey = await backend.put(url, { path: srcPath, move: false }, {});

        const srcInfo = await FileSystem.getInfoAsync(srcPath);
        const entry = await backend.getEntry(cacheKey);
        // Cleanup source no matter what the assertions said.
        if (srcInfo.exists) {
          try { await FileSystem.deleteAsync(srcPath, { idempotent: true }); } catch {}
        }
        return {
          ok:
            cacheKey === url &&
            srcInfo.exists === true &&
            entry?.totalSize === 15 &&
            entry?.requestDefaults.refetchable === true,
          data: { cacheKey, srcExists: srcInfo.exists, totalSize: entry?.totalSize },
        };
      },
    },
    {
      id: 'put-from-file-move',
      label: 'put: { path, move } unlinks source after install',
      fn: async () => {
        const FileSystem = await import('expo-file-system');
        await backend.clear();
        const srcPath =
          (FileSystem.cacheDirectory ?? '') + `mc-put-src-${Date.now()}-m.bin`;
        await FileSystem.writeAsStringAsync(srcPath, 'bW92ZS1tZQ==', {
          encoding: FileSystem.EncodingType.Base64,
        });

        const url = `${TEST_SERVER}/put-file/move.bin`;
        const cacheKey = await backend.put(url, { path: srcPath, move: true }, {});

        const srcInfo = await FileSystem.getInfoAsync(srcPath);
        const entry = await backend.getEntry(cacheKey);
        return {
          ok:
            cacheKey === url &&
            srcInfo.exists === false &&
            entry?.totalSize === 7,
          data: { cacheKey, srcExists: srcInfo.exists, totalSize: entry?.totalSize },
        };
      },
    },
    {
      id: 'put-from-file-then-cache-only-get',
      label: 'put({path}) + get(cache-only): serves installed bytes',
      fn: async () => {
        const FileSystem = await import('expo-file-system');
        await backend.clear();
        const srcPath =
          (FileSystem.cacheDirectory ?? '') + `mc-put-src-${Date.now()}-l.bin`;
        await FileSystem.writeAsStringAsync(srcPath, 'bG9jYWwtYXNzZXQ=', {
          encoding: FileSystem.EncodingType.Base64,
        });

        const ck = 'put-from-file:asset/1';
        const cacheKey = await backend.put(null, { path: srcPath, move: true }, {
          cacheKey: ck,
        });
        const r = await backend.get(ck, { strategy: 'cache-only', cacheKey: ck });
        return {
          ok:
            cacheKey === ck &&
            r != null &&
            r.fromCache === true &&
            r.sizeBytes === 11,
          data: { cacheKey, fromCache: r?.fromCache, sizeBytes: r?.sizeBytes },
        };
      },
    },
    // ── JSI binary-put fast path ───────────────────────────────────
    // Mirror of the write-side fast path documented in
    // `media-cache-react-native/src/jsi-bridge.ts`. Verifies on a real
    // device that:
    //   1. The native `installJSI()` call actually installed
    //      `globalThis.__mc_writeBytes` (proves the JSI install
    //      landed end-to-end through the TurboModule registration).
    //   2. A multi-KB binary put round-trips byte-for-byte through
    //      the JSI host fn (proves the C++ side reads the
    //      `jsi::ArrayBuffer` zero-copy and writes the right bytes
    //      to disk).
    //
    // First we trigger a put - that primes the install via
    // `tryInstallJSI(this._nm)` - then read the global. If the host
    // fn is missing, JS still falls back to the bridge `put` so
    // correctness is preserved; this op is the canary that surfaces
    // the install regression.
    {
      id: 'put-binary-jsi-fast-path',
      label: 'put: __mc_writeBytes JSI fast path round-trips bytes',
      fn: async () => {
        // A NativeMediaCache on purpose: `__mc_writeBytes` is the native
        // engine's JSI host fn, and the JS engine has no bridge to bypass.
        const mc = await NativeMediaCache.create({
          name: `put_jsi_${Date.now()}`,
        });
        try {
          // 4 KB fixture - large enough that base64 transit cost would
          // be visible (~5.5 KB encoded, JSON-marshalled), small
          // enough to keep the e2e quick. The per-byte pattern lets
          // the assertion verify the C++ side reads the buffer at
          // offset 0 with the right size (no off-by-one or stride
          // bug).
          const sizeBytes = 4096;
          const bytes = new Uint8Array(sizeBytes);
          for (let i = 0; i < sizeBytes; i++) bytes[i] = i & 0xff;

          const url = `${TEST_SERVER}/put-binary-jsi/${Date.now()}.bin`;
          const cacheKey = await mc.put(url, bytes);

          // Snapshot the install state AFTER the first put so any
          // platform-specific eager install in `getTurboModule:`
          // (iOS bridgeless) has had a JS-thread tick to land.
          const writeBytesInstalled =
            typeof (globalThis as { __mc_writeBytes?: unknown }).__mc_writeBytes ===
            'function';
          const readBytesInstalled =
            typeof (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes ===
            'function';

          // Round-trip the bytes through `data()` (which itself
          // prefers the JSI read path). Reading via the cache means
          // we exercise both the write-fast-path and the
          // read-fast-path together - the symmetric pair the SDK now
          // offers.
          const cached = await mc.get(url, { strategy: 'cache-only' });
          const buf = cached ? await cached.data() : null;
          const got = buf ? new Uint8Array(buf) : null;

          let bytesMatch = false;
          if (got && got.length === sizeBytes) {
            bytesMatch = true;
            for (let i = 0; i < sizeBytes; i++) {
              if (got[i] !== bytes[i]) { bytesMatch = false; break; }
            }
          }

          return {
            ok: writeBytesInstalled && bytesMatch && cacheKey === url,
            data: {
              writeBytesInstalled,
              readBytesInstalled,
              sizeBytes: got?.length,
              bytesMatch,
              cacheKey,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    // ── Handle (cache.get → awaitable + observable) ─────────────────
    //
    // Exercises the unified Handle surface introduced 2026-05-05 (see
    // PRE_RELEASE_AUDIT §P). Every member used below is on the shared
    // handle contract, so the ops run as written on every platform: the
    // native Handle across the RN bridge on iOS / Android, the JS core's on
    // web.
    {
      id: 'handle-await',
      label: 'Handle: await resolves to CachedMedia',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-handle-await-${Date.now()}` });
        try {
          const handle = mc.get(TEST_URL_A);
          // Awaitable: same shape as the old Promise-returning API.
          // Synchronous `.cacheKey` is available the moment the handle is
          // created - used for per-key event filtering on bindings
          // that don't have an O(1) native index yet.
          const keyAtCreate = handle.cacheKey;
          const result = await handle;
          return {
            ok: !!result && result.cacheKey === keyAtCreate,
            data: {
              keyAtCreate,
              resolvedCacheKey: result?.cacheKey,
              fromCache: result?.fromCache,
              hasSrc: typeof result?.src === 'string' && result.src.length > 0,
              status: handle.status,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-on-progress',
      label: 'Handle.on(downloadProgress) per-key',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-handle-prog-${Date.now()}` });
        try {
          // Force a fresh download: clear first, then hit a delayed
          // endpoint so progress events get a chance to fire even on
          // a fast emulator (a sub-millisecond download would resolve
          // before the listener is fully attached).
          await mc.clear();
          const url = `${TEST_URL_A}?__delay_ms=200`;
          const handle = mc.get(url);
          const events: Array<{
            type: string;
            percent: number;
            bytesReceived: number;
            totalBytes: number;
            keyMatches: boolean;
          }> = [];
          const off = handle.on('downloadProgress', (e) => {
            events.push({
              type: e.type,
              percent: e.percent ?? 0,
              // The contract carries bytes received as `sizeBytes` on progress.
              bytesReceived: e.sizeBytes ?? 0,
              totalBytes: e.totalBytes ?? 0,
              keyMatches: e.cacheKey === handle.cacheKey,
            });
          });
          const result = await handle;
          off();

          // Allow zero events on impossibly-fast platforms; the contract
          // we care about is "every event we DID get matches this key
          // and carries the new fields". A single progress tick is
          // typical for 20 KB over loopback even with __delay_ms=200.
          const allMatch = events.every((e) => e.keyMatches);
          const anyHasBytes = events.some((e) => e.bytesReceived > 0);
          return {
            ok: !!result && allMatch,
            data: {
              eventCount: events.length,
              allCacheKeysMatch: allMatch,
              anyHasBytes,
              first: events[0] ?? null,
              last: events[events.length - 1] ?? null,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-once-completed',
      label: 'Handle.once(downloadCompleted) resolves',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-handle-once-${Date.now()}` });
        try {
          await mc.clear();
          const handle = mc.get(`${TEST_URL_A}?__delay_ms=50`);
          // `once` should resolve when the download terminates
          // successfully; race with the awaited entry so the test fails
          // fast if neither side ever fires.
          const oncePromise = handle.once('downloadCompleted', { timeoutMs: 10000 });
          const [entry, completedEvent] = await Promise.all([
            handle,
            oncePromise,
          ]);
          return {
            ok: !!entry && completedEvent.cacheKey === handle.cacheKey,
            data: {
              entryKey: entry?.cacheKey,
              completedKey: completedEvent.cacheKey,
              completedType: completedEvent.type,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-cancel-flips-state',
      label: 'Handle.cancel() flips status to cancelled',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-handle-cancel-${Date.now()}` });
        try {
          await mc.clear();
          // Long-ish delay so the cancel actually races the download.
          // We intentionally cancel BEFORE the await so we observe the
          // state transition rather than the resolved entry.
          const handle = mc.get(`${TEST_URL_C}?__delay_ms=2000`);
          const initialStatus = handle.status;
          handle.cancel();
          const afterStatus = handle.status;
          // Cancellation can race the resolution: either we get a
          // cancelled state immediately, or a fast loopback already
          // resolved before the cancel landed. Both are acceptable -
          // we're asserting that `cancel()` is non-blocking and
          // updates the synchronous state observably.
          let awaited: 'resolved' | 'rejected' | null = null;
          let awaitErr: string | null = null;
          let awaitErrName: string | null = null;
          try {
            await handle;
            awaited = 'resolved';
          } catch (e: any) {
            awaited = 'rejected';
            awaitErr = e?.message ?? String(e);
            awaitErrName = e?.name ?? null;
          }
          // A cancel that landed rejects, as the JS core's does, under the same
          // error name - it no longer resolves `null`.
          const cancelRejected =
            afterStatus !== 'cancelled' || (awaited === 'rejected' && awaitErrName === 'AbortError');
          return {
            ok:
              initialStatus === 'loading' &&
              (afterStatus === 'cancelled' || afterStatus === 'cached') &&
              cancelRejected,
            data: { initialStatus, afterStatus, awaited, awaitErr, awaitErrName, status: handle.status },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // ── Blocking-call lanes (refcounted-cancellation-design §4.3) ──
    // Every native `get()` occupies a thread until its download ends, so the
    // bindings run them on bounded lanes. These three cases pin the properties
    // that ceiling has to keep: work queued past it still completes, a cancelled
    // caller does not take the download away from a live one, and cheap calls do
    // not queue behind parked fetches. The JS engine has no lanes, but the same
    // three properties are what a caller relies on there, so they run on web too.
    {
      id: 'lane-over-ceiling-concurrency',
      label: 'Lane: more concurrent gets than the ceiling all still resolve',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-lane-width-${Date.now()}` });
        try {
          await mc.clear();
          // Comfortably over the widest ceiling any device gets (32), each URL
          // distinct so none of them dedupe onto one download, and each slow
          // enough that the early ones are still parked when the late ones are
          // submitted - otherwise the lane would never actually fill.
          const N = 48;
          const token = `lane-width-${Date.now()}`;
          const started = Date.now();
          const results = await Promise.all(
            Array.from({ length: N }, (_unused, i) =>
              mc.get(`${TEST_URL_A}?${token}=${i}&__delay_ms=150`),
            ),
          );
          const elapsedMs = Date.now() - started;
          const sizes = results.map((r) => r?.sizeBytes ?? 0);
          const cacheKeys = new Set(results.map((r) => r?.cacheKey ?? ''));
          return {
            ok:
              results.length === N &&
              sizes.every((s) => s > 0) &&
              cacheKeys.size === N,
            data: {
              N,
              resolved: results.length,
              distinctCacheKeys: cacheKeys.size,
              smallestSizeBytes: Math.min(...sizes),
              elapsedMs,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'lane-cancel-leaves-survivor',
      label: 'Lane: cancelling callers does not take the download from the last one',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-lane-cancel-${Date.now()}` });
        try {
          await mc.clear();
          const resetResp = await fetch(`${TEST_SERVER}/_counts/reset`, { method: 'POST' });
          if (!resetResp.ok) throw new Error('counter reset failed');

          // K under the narrowest ceiling (8) so every caller is admitted at
          // once and registers with the core. Were some still queued in the
          // lane, the admitted ones could all cancel before the queued ones
          // arrived, the download would end with nobody waiting, and the second
          // wave would refetch - a legitimate outcome, but not the one under
          // test here.
          const K = 6;
          const token = `lane-cancel-${Date.now()}`;
          const url = `${TEST_URL_B}?${token}=1&__delay_ms=1500`;
          const startedAt = Date.now();
          const handles = Array.from(
            { length: K },
            () => mc.get(url),
          );
          // Give them a moment to reach the core, then all but the last leaves.
          await new Promise((r) => setTimeout(r, 250));
          const leaving = handles.slice(0, K - 1);
          for (const h of leaving) h.cancel();

          const survivor = handles[K - 1]!;
          let survivorSize = 0;
          let survivorError: string | null = null;
          try {
            const res = await survivor;
            survivorSize = res?.sizeBytes ?? 0;
          } catch (e: any) {
            survivorError = e?.message ?? String(e);
          }
          // Had the 1500 ms transfer finished inside the 250 ms before the
          // cancels, everything below would hold trivially. This is what makes
          // the case meaningful: the cancels landed mid-download.
          const elapsedMs = Date.now() - startedAt;
          // Drained after the survivor so a cancelled handle's rejection cannot
          // be reported as an unhandled rejection.
          const cancelledStatuses = await Promise.all(
            leaving.map(async (h) => {
              try {
                await h;
              } catch {
                // expected for a cancelled caller
              }
              return h.status;
            }),
          );

          const encodedUrl = encodeURIComponent(url.replace(TEST_SERVER, ''));
          const httpResp = await fetch(`${TEST_SERVER}/_counts?url=${encodedUrl}`);
          const httpJson = (await httpResp.json()) as { count: number };

          return {
            ok:
              survivorError === null &&
              survivorSize > 0 &&
              httpJson.count === 1 &&
              elapsedMs > 1200,
            data: {
              K,
              cancelled: K - 1,
              survivorSize,
              survivorError,
              httpRequests: httpJson.count,
              elapsedMs,
              cancelledStatuses,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    // The imperative counterpart to the case above: `cache.cancelDownload(cacheKey)`
    // is a statement about the download, so every caller sharing it loses it.
    {
      id: 'cache-cancel-download-stops-sharers',
      label: 'cancelDownload(cacheKey) stops a download for every caller sharing it',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-cache-cancel-${Date.now()}` });
        try {
          await mc.clear();
          const K = 3;
          const url = `${TEST_URL_B}?cache-cancel=${Date.now()}&__delay_ms=3000`;
          const startedAt = Date.now();
          const handles = Array.from({ length: K }, () => mc.get(url));
          await new Promise((r) => setTimeout(r, 250));
          await mc.cancelDownload(handles[0]!.cacheKey);
          const outcomes = await Promise.all(
            handles.map(async (h) => {
              try {
                await h;
                return 'resolved';
              } catch (e: any) {
                return e?.name ?? 'Error';
              }
            }),
          );
          const elapsedMs = Date.now() - startedAt;
          const statuses = handles.map((h) => h.status);
          const cached = await mc.has(handles[0]!.cacheKey);
          return {
            ok:
              outcomes.every((o) => o === 'AbortError') &&
              statuses.every((s) => s === 'cancelled') &&
              !cached &&
              elapsedMs < 2500,
            data: { K, outcomes, statuses, cached, elapsedMs },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'cache-cancel-all-downloads',
      label: 'cancelAllDownloads() stops every download in flight',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-cache-cancel-all-${Date.now()}` });
        try {
          await mc.clear();
          const token = `cache-cancel-all=${Date.now()}`;
          const startedAt = Date.now();
          const handles = [TEST_URL_A, TEST_URL_B, TEST_URL_C].map((u) =>
            mc.get(`${u}?${token}&__delay_ms=3000`),
          );
          await new Promise((r) => setTimeout(r, 250));
          await mc.cancelAllDownloads();
          const outcomes = await Promise.all(
            handles.map(async (h) => {
              try {
                await h;
                return 'resolved';
              } catch (e: any) {
                return e?.name ?? 'Error';
              }
            }),
          );
          const elapsedMs = Date.now() - startedAt;
          return {
            ok: outcomes.every((o) => o === 'AbortError') && elapsedMs < 2500,
            data: { outcomes, statuses: handles.map((h) => h.status), elapsedMs },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'lane-split-keeps-cheap-calls-live',
      label: 'Lane: a cheap call answers while the lane is full of parked gets',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-lane-split-${Date.now()}` });
        try {
          await mc.clear();
          // Enough parked fetches to fill the narrowest ceiling, held long
          // enough that a `stats()` sharing their lane could not possibly
          // answer first. Ordering rather than a stopwatch, so a slow emulator
          // cannot make this flaky.
          const token = `lane-split-${Date.now()}`;
          const order: string[] = [];
          const parked = Array.from({ length: 10 }, (_unused, i) =>
            // `Promise.resolve` because a handle is only `PromiseLike` - it has
            // `then` and no `catch`, and either outcome should mark the order.
            Promise.resolve(mc.get(`${TEST_URL_C}?${token}=${i}&__delay_ms=3000`)).then(
              (r) => {
                order.push('get');
                return r;
              },
              () => {
                order.push('get');
                return null;
              },
            ),
          );

          const stats = await mc.stats();
          order.push('stats');
          const statsAnsweredFirst = order[0] === 'stats';

          await Promise.all(parked);
          return {
            ok: statsAnsweredFirst && typeof stats?.entryCount === 'number',
            data: {
              statsAnsweredFirst,
              completionOrder: order.slice(0, 3),
              entryCount: stats?.entryCount,
            },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-set-priority',
      label: 'Handle.setPriority does not throw',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({
          name: `mctest-handle-prio-${Date.now()}`,
          maxConcurrentDownloads: 1,
        });
        try {
          await mc.clear();
          const handle = mc.get(`${TEST_URL_A}?__delay_ms=300`);
          // No-throw across all four priorities. The native side may
          // ignore the call once the download is past the queue head;
          // what we're pinning here is that the bridge plumbing exists
          // on iOS / Android and accepts every priority literal.
          handle.setPriority('high');
          handle.setPriority('normal');
          handle.setPriority('low');
          handle.setPriority('background');
          const entry = await handle;
          return { ok: !!entry, data: { resolvedCacheKey: entry?.cacheKey } };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-throttle-every',
      label: 'Handle.on every:200 caps progress rate',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-handle-thr-${Date.now()}` });
        try {
          await mc.clear();
          // We need *some* progress traffic to throttle, hence the
          // delay. The throttler's contract is that successive
          // `downloadProgress` deliveries are at least `every` ms
          // apart, plus the leading event is delivered for free,
          // plus terminal events bypass throttling - none of which is
          // strict timing-sensitive enough to be flaky on emulators.
          const handle = mc.get(`${TEST_URL_C}?__delay_ms=400`);
          const stamps: number[] = [];
          const off = handle.on(
            'downloadProgress',
            () => { stamps.push(Date.now()); },
            { everyMs: 200, leading: true, trailing: true },
          );
          await handle;
          off();

          // Successive deliveries should be >= ~150 ms apart (200 ms
          // throttle minus a small slack for timer skew). The leading
          // delivery and any terminal-bypass deliveries don't have
          // to obey, so we only check internal gaps.
          const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
          const allGapsRespectThrottle = gaps.every((g) => g >= 150);
          return {
            ok: allGapsRespectThrottle,
            data: { count: stamps.length, gaps, allGapsRespectThrottle },
          };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-cadence-retune',
      label: 'cache.on everyMs retunes the producer (raw sibling observes)',
      fn: async (): Promise<Result> => {
        // A cadence subscription's fine `everyMs` must retune the *producer*,
        // observed by a RAW sibling that requested no cadence of its own - so
        // the extra ticks can only come from the source emit rate, not
        // consumer-side filtering. Mirrors `progress-cadence-e2e.test.ts`,
        // Swift `testProgressCadence_*` and Kotlin `handleCadence_*`.
        //
        // On-device determinism. Two facts make a naive `handle.on`-after-`get`
        // variant flaky on a real device: (1) the native `on` +
        // `setProgressCadence` bridge calls are async, so a sub-second download
        // finishes before they land and the raw sibling observes *nothing*
        // (the earlier all-zeros failure); (2) the C++ producer gate is created
        // when the download starts. We defeat both by driving the cadence
        // through a *keyless* `cache.on(…, { everyMs })` global floor and a raw
        // keyless `cache.on(…)` observer, registered and allowed to SETTLE
        // BEFORE `get(...)`, plus a slow throttle that paces the download over
        // ~2 s. The producer is therefore already tuned when the first byte
        // lands, and the coarse (leading + terminal) vs fine (per-chunk)
        // separation is unambiguous. The per-key `handle.on` retune path is
        // covered by the unit + C++ suites.
        const settle = () => new Promise((r) => setTimeout(r, 120));
        // ~1.17 MB @ 4000 kbps ≈ 2.3 s, paced in the server's 16 KB chunks
        // (~70 producer ticks when fine). Distinct `__cad` tokens → distinct
        // keys → each phase re-downloads cold.
        const countRawTicks = async (
          cache: MediaCache,
          url: string,
          withFine: boolean,
        ): Promise<number> => {
          let raw = 0;
          // Keyless observer + (optional) keyless fine cadence floor, both
          // registered and settled BEFORE the download so the producer gate is
          // created already tuned. The settle is for the bridge; on web the
          // subscriptions are synchronous and it costs only the wait.
          const offRaw = cache.on('downloadProgress', () => { raw += 1; });
          const offFine = withFine
            ? cache.on('downloadProgress', () => {}, { everyMs: 1 })
            : undefined;
          await settle();
          await cache.get(url);
          await settle(); // drain trailing producer ticks
          offRaw();
          if (offFine) offFine();
          return raw;
        };

        // JS → bridge → C++ producer on a device; the JS core's emitter
        // (`registerProgressCadence`) on web, whose producer resolves
        // min(configDefault, everyMs).
        const mc = await createTestCache({
          name: `mctest-cadence-${Date.now()}`,
          downloadProgressIntervalMs: 5000,
        });
        try {
          await mc.clear();
          const paced = (tok: string) => `${assetUrl('faststart', 4000)}&__cad=${Platform.OS}-${tok}`;
          const baseline = await countRawTicks(mc, paced('base'), false);
          const retuned = await countRawTicks(mc, paced('fine'), true);
          // The fine floor above is withdrawn on dispose, so a fresh raw-only
          // download relaxes back toward the coarse baseline.
          const relaxed = await countRawTicks(mc, paced('relax'), false);
          const ok = retuned > baseline && relaxed < retuned;
          return { ok, data: { platform: Platform.OS, baseline, retuned, relaxed } };
        } finally {
          await mc.destroy();
        }
      },
    },
    {
      id: 'handle-onchange-fires',
      label: 'Handle.onChange fires for status transitions',
      fn: async (): Promise<Result> => {
        const mc = await createTestCache({ name: `mctest-handle-onch-${Date.now()}` });
        try {
          await mc.clear();
          const handle = mc.get(`${TEST_URL_A}?__delay_ms=50`);
          const transitions: string[] = [];
          // `onChange` fires immediately with the current state, then
          // again on every observable transition - version monotonically
          // increases so consumers can drop stale snapshots in React
          // `useSyncExternalStore` etc.
          const off = handle.onChange((s) => transitions.push(s.status));
          const entry = await handle;
          // Give the lifecycle subscription a tick to settle before we
          // unsubscribe, since the final `cached` transition is fired
          // after the awaited resolve on some bindings.
          await new Promise((r) => setTimeout(r, 50));
          off();

          const sawLoading = transitions.includes('loading');
          const sawCached = transitions.includes('cached');
          return {
            ok: !!entry && sawLoading && sawCached,
            data: { transitions, sawLoading, sawCached },
          };
        } finally {
          await mc.destroy();
        }
      },
    },

    // ── Video playback ops (mount real components; §V1/V2/V3) ────────────────
    {
      // V1.1 - cold progressive stream: ranges grow from 0, playback advances.
      id: 'video-stream-cold',
      label: 'video: cold stream MP4',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'faststart';
        const source: StreamingVideoSource = {
          cacheKey: 'v-cold',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          // Liveness (playhead advances) AND the cache-state proof (an
          // onCacheProgress push with byte ranges). The cache-progress event is
          // pushed on its own cadence, so it can lag the first playback tick -
          // wait for both rather than bailing the instant maxTime passes 2s.
          const live = await waitFor(
            () => events.maxTime >= 2 && events.ranges.length > 0,
            30000,
          );
          return {
            ok: live && events.loaded && events.ranges.length > 0,
            data: {
              duration: events.duration,
              maxTime: events.maxTime,
              rangeCount: events.ranges.length,
              firstStart: events.ranges[0]?.fromBytes ?? -1,
              totalSize: events.totalSize,
            },
          };
        });
      },
    },
    {
      // V7.7 - cacheProgress event parity. Subscribes to onCacheProgress while a
      // cold progressive stream plays and returns the observed push *sequence*
      // invariants as the verdict. The SAME op id runs on the native C++ core
      // (Detox) and the web JS core (RN-web Playwright); both must return an
      // identical verdict - proving the two cores present one push contract
      // (gated push, monotonic cachedBytes, ranges from byte 0, percent 0..100).
      // This is the automated dual-core parity check for §6.4 / audit exit
      // criteria, and the regression guard for the original RN-Android bug
      // (poll under URL key vs subscribe under cacheKey → silent progress).
      id: 'video-cache-progress-parity',
      label: 'video: cacheProgress parity (V7.7)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'faststart';
        const source: StreamingVideoSource = {
          cacheKey: 'v-progress-parity',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          // Require real playback AND at least one pushed cache-progress event
          // carrying byte ranges - no polling anywhere in this path.
          const live = await waitFor(
            () =>
              events.maxTime >= 2 &&
              events.progressCount > 0 &&
              events.ranges.length > 0,
            30000,
          );
          const firstStart = events.ranges[0]?.fromBytes ?? -1;
          // Normalised, core-agnostic verdict. `ok` gates only on invariants
          // that MUST hold identically on both cores; raw counts/sizes are in
          // `data` for diffing but not asserted for equality (coalescing cadence
          // legitimately differs between the C++ and JS coalescers).
          const ok =
            live &&
            events.loaded &&
            events.progressCount > 0 &&
            events.progressMonotonic &&
            events.percentInRange &&
            firstStart === 0;
          return {
            ok,
            data: {
              pushCount: events.progressCount,
              monotonic: events.progressMonotonic,
              percentInRange: events.percentInRange,
              firstStart,
              rangeCount: events.ranges.length,
              sawTotalSize: events.totalSize > 0,
              cachedBytes: events.cachedBytes,
              maxTime: events.maxTime,
            },
          };
        });
      },
    },
    {
      // V1.2 - warm replay, network alive: 0 new media requests.
      id: 'video-stream-warm',
      label: 'video: warm replay (0 reqs)',
      fn: async (): Promise<Result> => {
        const id: VideoAssetId = 'faststart';
        await backend.clear();
        await primeFullyCached(id, 'v-warm');
        await ctlReset();
        const source: StreamingVideoSource = {
          cacheKey: 'v-warm',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(() => events.maxTime >= 2, 30000);
          const reqs = await ctlRangeReqCount(mediaPath(id));
          return {
            ok: live && reqs === 0,
            data: { maxTime: events.maxTime, mediaRequests: reqs },
          };
        });
      },
    },
    {
      // V1.3 - warm replay, network DEAD (blackhole): cached span still plays.
      id: 'video-stream-offline',
      label: 'video: offline replay',
      fn: async (): Promise<Result> => {
        const id: VideoAssetId = 'faststart';
        await backend.clear();
        await primeFullyCached(id, 'v-offline');
        await ctlReset();
        await ctlBlackhole(true);
        const source: StreamingVideoSource = {
          cacheKey: 'v-offline',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        try {
          return await withVideo(
            { kind: 'stream', source },
            async ({ events, waitFor }) => {
              const live = await waitFor(() => events.maxTime >= 2, 30000);
              return {
                ok: live && events.maxTime >= 2,
                data: { maxTime: events.maxTime },
              };
            },
          );
        } finally {
          await ctlBlackhole(false);
        }
      },
    },
    {
      // V1.4 - non-faststart (moov-last) still decodes.
      id: 'video-stream-slowstart',
      label: 'video: moov-last MP4',
      fn: async (): Promise<Result> => {
        await backend.clear();
        const id: VideoAssetId = 'slowstart';
        const source: StreamingVideoSource = {
          cacheKey: 'v-slow',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
        };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(() => events.maxTime >= 2, 30000);
          return {
            ok: live && events.maxTime >= 2,
            data: { duration: events.duration, maxTime: events.maxTime },
          };
        });
      },
    },
    {
      // V1.6 - WebM (VP9). Decodes on Android; iOS AVPlayer may fail gracefully.
      id: 'video-stream-webm',
      label: 'video: WebM (VP9)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        const id: VideoAssetId = 'webm';
        const source: StreamingVideoSource = {
          cacheKey: 'v-webm',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
        };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          await waitFor(() => events.maxTime >= 2, 30000);
          const decoded = events.maxTime >= 2;
          // Per plan V1.6: WebM decodes on Android/web; iOS AVPlayer has no
          // native VP9 guarantee, so a non-decode there is a documented graceful
          // failure (the op returning at all proves no crash).
          const expectDecode = Platform.OS !== 'ios';
          return {
            ok: expectDecode ? decoded : true,
            data: { decoded, platform: Platform.OS, maxTime: events.maxTime },
          };
        });
      },
    },
    {
      // V1.7 - mid-file cold seek: jump to 75% before it is buffered; buffered
      // ranges show two islands (no linear walk).
      id: 'video-stream-cold-seek',
      label: 'video: cold seek 75%',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'long';
        const source: StreamingVideoSource = {
          cacheKey: 'v-seek',
          url: assetUrl(id, 600),
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        return withVideo(
          { kind: 'stream', source },
          async ({ events, seekTo, waitFor }) => {
            await waitFor(() => events.loaded, 30000);
            const seekTarget = events.duration * 0.75;
            seekTo(seekTarget);
            const live = await waitFor(
              () => events.maxTime >= seekTarget + 1,
              30000,
            );
            const islands = events.ranges.length;
            return {
              ok: live && events.maxTime >= seekTarget,
              data: {
                seekTarget,
                maxTime: events.maxTime,
                rangeIslands: islands,
              },
            };
          },
        );
      },
    },
    {
      // V2.1 - download-then-play: entry complete before first frame, playback
      // is off the local file (0 media requests during play).
      id: 'video-download-then-play',
      label: 'video: download-then-play',
      fn: async (): Promise<Result> => {
        await backend.clear();
        const id: VideoAssetId = 'faststart';
        const source: StreamingVideoSource = {
          cacheKey: 'v-dl',
          url: assetUrl(id),
          mimeType: VIDEO_ASSETS[id].mimeType,
        };
        return withVideo(
          { kind: 'download', source },
          async ({ events, waitFor }) => {
            const loaded = await waitFor(() => events.loaded, 30000);
            const has = await backend.has('v-dl');
            const entry = await backend.getEntry('v-dl');
            await ctlReset();
            const live = await waitFor(() => events.maxTime >= 2, 30000);
            const reqsDuringPlay = await ctlRangeReqCount(mediaPath(id));
            return {
              ok: loaded && has && live && reqsDuringPlay === 0,
              data: {
                has,
                size: entry?.totalSize ?? null,
                expectedBytes: await assetBytes(id),
                maxTime: events.maxTime,
                reqsDuringPlay,
              },
            };
          },
        );
      },
    },
    {
      // V1.10 - two videos, two keys, concurrently (list/feed scenario). Both
      // must play, and there must be NO cross-talk in cached ranges: each
      // player's onCacheProgress reports only its OWN asset (distinct totalSize
      // per key, cachedBytes bounded by that asset, ranges from byte 0). Uses two
      // different MP4 fixtures whose byte sizes differ, so a crossed subscription
      // would surface as the wrong totalSize on a key.
      id: 'video-multi-concurrent',
      label: 'video: two concurrent',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const idA: VideoAssetId = 'faststart';
        const idB: VideoAssetId = 'frag';
        const bytesA = await assetBytes(idA);
        const bytesB = await assetBytes(idB);
        const a: StreamingVideoSource = {
          cacheKey: 'v-multi-a',
          url: assetUrl(idA),
          mimeType: VIDEO_ASSETS[idA].mimeType,
          downloadMode: 'progressive',
        };
        const b: StreamingVideoSource = {
          cacheKey: 'v-multi-b',
          url: assetUrl(idB),
          mimeType: VIDEO_ASSETS[idB].mimeType,
          downloadMode: 'progressive',
        };
        return withDualVideo(a, b, async ({ eventsA, eventsB, waitFor }) => {
          const bothLive = await waitFor(
            () =>
              eventsA.maxTime >= 2 &&
              eventsB.maxTime >= 2 &&
              eventsA.ranges.length > 0 &&
              eventsB.ranges.length > 0,
            45000,
          );
          const firstStartA = eventsA.ranges[0]?.fromBytes ?? -1;
          const firstStartB = eventsB.ranges[0]?.fromBytes ?? -1;
          // Cross-talk guards: each key sees only its own asset's size + bytes.
          // (bytesA !== bytesB, so a crossed subscription fails the totalSize check.)
          const noCrossTalk =
            eventsA.totalSize === bytesA &&
            eventsB.totalSize === bytesB &&
            eventsA.cachedBytes > 0 &&
            eventsA.cachedBytes <= bytesA &&
            eventsB.cachedBytes > 0 &&
            eventsB.cachedBytes <= bytesB &&
            firstStartA === 0 &&
            firstStartB === 0;
          // Diagnostics from the persisted index (not gated - bridge shape varies).
          const entryA = (await backend.getEntry('v-multi-a')) as
            | { cachedBytes?: number }
            | null;
          const entryB = (await backend.getEntry('v-multi-b')) as
            | { cachedBytes?: number }
            | null;
          return {
            ok: bothLive && noCrossTalk,
            data: {
              maxTimeA: eventsA.maxTime,
              maxTimeB: eventsB.maxTime,
              totalSizeA: eventsA.totalSize,
              totalSizeB: eventsB.totalSize,
              fileBytesA: bytesA,
              fileBytesB: bytesB,
              cachedBytesA: eventsA.cachedBytes,
              cachedBytesB: eventsB.cachedBytes,
              firstStartA,
              firstStartB,
              indexBytesA: entryA?.cachedBytes ?? null,
              indexBytesB: entryB?.cachedBytes ?? null,
            },
          };
        });
      },
    },
    {
      // V1.11 - teardown mid-download. Mount a throttled progressive stream, let
      // it buffer a PARTIAL span, then unmount while the download is still in
      // flight (withVideo's finally tears the component/session down). Must not
      // crash; the partial ranges must persist in the cache index; and the op
      // must re-run cleanly (a fresh mount on the same key plays again → the
      // prior session was destroyed and nothing is wedged).
      id: 'video-teardown-mid-download',
      label: 'video: teardown mid-DL',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'long';
        const totalBytes = await assetBytes(id);
        // Throttle at ~2500 kbps - above the fixture's ~1.29 Mbps content rate so
        // pass-2 playback reaches 2 s in a few seconds (keeping the DetoxSync
        // idle-wait short), yet the fetch-ahead window is still filling at the
        // ~1 s unmount, so the teardown is genuinely mid-download.
        const source: StreamingVideoSource = {
          cacheKey: 'v-teardown',
          url: assetUrl(id, 2500),
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        // Pass 1: buffer a partial span, then let withVideo unmount mid-download.
        let partialAtTeardown = 0;
        await withVideo(
          { kind: 'stream', source },
          async ({ events, waitFor }) => {
            await waitFor(
              () =>
                events.loaded &&
                events.cachedBytes > 0 &&
                events.progressCount > 0,
              30000,
            );
            partialAtTeardown = events.cachedBytes;
            return null;
          },
        );
        // After unmount: the partial ranges must have persisted to the index,
        // and must be strictly partial (throttle guarantees the file didn't
        // fully land in the ~pass-1 window).
        await sleep(200); // let the teardown flush settle
        const persisted = (await backend.getEntry('v-teardown')) as
          | { cachedBytes?: number; complete?: boolean }
          | null;
        const persistedBytes = persisted?.cachedBytes ?? 0;
        const partialPersisted =
          persistedBytes > 0 && persistedBytes < totalBytes;
        // Pass 2: re-run cleanly - a fresh mount on the same key plays again.
        const reran = await withVideo(
          { kind: 'stream', source },
          async ({ events, waitFor }) => {
            return waitFor(() => events.maxTime >= 2, 30000);
          },
        );
        return {
          ok: partialAtTeardown > 0 && partialPersisted && reran,
          data: {
            partialAtTeardown,
            persistedBytes,
            totalBytes,
            complete: persisted?.complete ?? null,
            reran,
          },
        };
      },
    },
    {
      // V5.1 - prefetchBytes, no play. A detached `prefetchStream` warms the
      // head [0, ~256 KB] and then STOPS (no fetch-ahead without a player).
      // Mirrors native VideoPlaybackE2ETest.v5_1: head warmed, bounded, no
      // runaway download, ranges start at byte 0.
      id: 'video-prefetch-bytes',
      label: 'video: prefetch bytes (V5.1)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'long';
        const cacheKey = 'v5-1';
        const url = assetUrl(id);
        const fileBytes = await assetBytes(id);
        const TARGET = 256 * 1024;
        await backend.prefetchStream(url, { cacheKey: cacheKey, prefetchBytes: TARGET });
        const cached = await waitCachedBytes(backend, cacheKey, TARGET);
        const settled = await assertRequestsSettled(mediaPath(id));
        const ranges = await backend.getBufferedRanges(cacheKey);
        const rangesOk = ranges[0]?.fromBytes === 0;
        const ok =
          rangesOk &&
          cached >= TARGET &&
          cached < TARGET + 2 * 1024 * 1024 && // bounded (native slack)
          cached < fileBytes &&
          settled;
        return {
          ok,
          data: {
            cached,
            target: TARGET,
            firstStart: ranges[0]?.fromBytes ?? -1,
            rangeCount: ranges.length,
            fileBytes,
            settled,
          },
        };
      },
    },
    {
      // V5.2 - prefetchSeconds → duration-proportional head. `prefetchSeconds: 5`
      // warms ≈ bytes(5s) of the head (proportional band + chunk slack, since the
      // RN package doesn't expose the moov time→byte oracle). Mirrors native
      // VideoPlaybackE2ETest.v5_2.
      id: 'video-prefetch-seconds',
      label: 'video: prefetch seconds (V5.2)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'long';
        const cacheKey = 'v5-2';
        const url = assetUrl(id);
        const fileBytes = await assetBytes(id);
        const durationSec = VIDEO_ASSETS[id].approxDurationSec;
        const SECONDS = 5;
        // Lower bound: a quarter of the naive proportional estimate (native formula).
        const minExpected = Math.floor((fileBytes * SECONDS) / durationSec / 4);
        await backend.prefetchStream(url, { cacheKey: cacheKey, prefetchSeconds: SECONDS });
        const cached = await waitCachedBytes(backend, cacheKey, minExpected);
        const settled = await assertRequestsSettled(mediaPath(id));
        const ranges = await backend.getBufferedRanges(cacheKey);
        const rangesOk = ranges[0]?.fromBytes === 0;
        const ok =
          rangesOk &&
          cached >= minExpected &&
          cached < fileBytes * 0.75 &&
          settled;
        return {
          ok,
          data: {
            cached,
            minExpected,
            firstStart: ranges[0]?.fromBytes ?? -1,
            fileBytes,
            settled,
          },
        };
      },
    },
    {
      // V5.3 - cache-level videoPrefetch defaults apply when the session omits
      // per-call prefetch opts. A cache created with videoPrefetch.prefetchBytes
      // = 256 KB, then prefetchStream WITHOUT opts, must warm the same bounded
      // head as V5.1 - both cores fall back to the cache-level default
      // (media_cache.cpp: prefetchBytes>0 ? … : config_.videoPrefetch.prefetchBytes;
      // video/stream.ts on the JS engine).
      id: 'video-prefetch-config-default',
      label: 'video: prefetch cfg default (V5.3)',
      fn: async (): Promise<Result> => {
        const TARGET = 256 * 1024;
        const cache = await createTestCache({
          name: `v5-3-${Date.now()}`,
          videoPrefetch: { prefetchBytes: TARGET },
        });
        try {
          await ctlReset();
          const id: VideoAssetId = 'long';
          const cacheKey = 'v5-3';
          const url = assetUrl(id);
          const fileBytes = await assetBytes(id);
          // No per-call prefetch opts → the session inherits the cache-level
          // default. Only the cacheKey is supplied (it's not a prefetch opt, so
          // prefetchBytes still falls back to config_.videoPrefetch).
          await cache.prefetchStream(url, { cacheKey: cacheKey });
          const cached = await waitCachedBytes(cache, cacheKey, TARGET);
          const ranges = await cache.getBufferedRanges(cacheKey);
          const settled = await assertRequestsSettled(mediaPath(id));
          const ok =
            ranges[0]?.fromBytes === 0 &&
            cached >= TARGET &&
            cached < TARGET + 2 * 1024 * 1024 &&
            cached < fileBytes &&
            settled;
          return {
            ok,
            data: {
              cached,
              target: TARGET,
              firstStart: ranges[0]?.fromBytes ?? -1,
              fileBytes,
              settled,
            },
          };
        } finally {
          await cache.destroy();
        }
      },
    },
    {
      // Two players streaming one file share its downloads. When one stops, the
      // other must keep getting its bytes: only the last reader of a file may
      // cancel them. Mirrors native closingOneReaderLeavesAnotherReaderOfTheFileItsBytes.
      id: 'video-shared-reader-stop',
      label: 'video: one reader stopping keeps the other',
      fn: async (): Promise<Result> => {
        if (typeof backend.stream !== 'function') {
          return { ok: false, error: 'this backend has no stream()' };
        }
        await backend.clear();
        await ctlReset();
        const cacheKey = 'shared-reader';
        // 250 KB/s, so the downloads are still running when the first reader stops.
        const url = assetUrl('long', 2000);
        const HEAD = { from: 0, to: 1024 * 1024 };
        const LATER = { from: 2 * 1024 * 1024, to: 2 * 1024 * 1024 + 256 * 1024 };
        const first = await backend.stream(url, { cacheKey, prefetchBytes: HEAD.to });
        const second = await backend.stream(url, { cacheKey, prefetchBytes: HEAD.to });
        // Only the native handle takes ranges; the web one warms the head alone.
        const native = second as Partial<StreamHandle>;
        native.requestRange?.(LATER.from, LATER.to);
        await sleep(500);
        await (first as Partial<StreamHandle>).stopDownloads?.();
        await first.destroy();
        try {
          const covered = async (want: { from: number; to: number }) =>
            (await second.getBufferedRanges()).some(
              (r) => r.fromBytes <= want.from && r.toBytes >= want.to - 1,
            );
          let headArrived = false;
          let laterArrived: boolean | null = native.requestRange ? false : null;
          const deadline = Date.now() + 30000;
          while (Date.now() < deadline) {
            headArrived = await covered(HEAD);
            if (laterArrived === false) laterArrived = await covered(LATER);
            if (headArrived && laterArrived !== false) break;
            await sleep(200);
          }
          return {
            ok: headArrived && laterArrived !== false,
            data: {
              headArrived,
              laterArrived,
              ranges: await second.getBufferedRanges(),
            },
          };
        } finally {
          await second.destroy();
        }
      },
    },
    {
      // V5.6 - prefetch-then-play interop: a detached head warm of [0, 512 KB],
      // then playback on the SAME key consumes the warmed head with ZERO
      // re-fetch of [0, 512 KB]. Reset the range log AFTER the warm and BEFORE
      // play (native pattern), then assert every new request starts at/after the
      // warmed head. Mirrors native VideoPlaybackE2ETest.v5_6.
      id: 'video-prefetch-then-play',
      label: 'video: prefetch-then-play (V5.6)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'long';
        const cacheKey = 'v5-6';
        const url = assetUrl(id);
        const HEAD = 512 * 1024;
        await backend.prefetchStream(url, { cacheKey: cacheKey, prefetchBytes: HEAD });
        const warmed = await waitCachedBytes(backend, cacheKey, HEAD);
        await sleep(500);
        await ctlReset(); // count only requests issued DURING play
        const source: StreamingVideoSource = {
          cacheKey,
          url,
          mimeType: VIDEO_ASSETS[id].mimeType,
          downloadMode: 'progressive',
        };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(() => events.maxTime >= 2, 30000);
          const starts = await ctlRangeStarts(mediaPath(id));
          // No re-fetch of the warmed head: every request during play begins
          // at/after (head - one chunk of alignment slack).
          const noHeadRefetch = starts.every((s) => s >= HEAD - V5_CHUNK);
          return {
            ok: live && noHeadRefetch,
            data: {
              warmed,
              head: HEAD,
              maxTime: events.maxTime,
              startsDuringPlay: starts,
              minStart: starts.length ? Math.min(...starts) : -1,
            },
          };
        });
      },
    },
    // V5 coverage note (RN app): V5.1/V5.2/V5.3/V5.6 are covered above. The rest
    // are omitted for concrete reasons, not convenience:
    //   • V5.4 (detached warm releases the session - "count back to 0"): the RN
    //     package exposes no JS API to query the active streaming-session count,
    //     so the headline assertion isn't observable here. Its testable-on-RN
    //     properties are already covered - prefetchStream settling/no-runaway by
    //     V5.1's assertRequestsSettled, and cross-restart persistence by the
    //     native V8.12 restart-replay suite.
    //   • V5.5 / V5.8 (fetch-ahead WINDOW bound during playback): on iOS the
    //     AVPlayer buffer high-water mark exceeds the 4.8 MB `long` fixture, so a
    //     "no request beyond playhead+window" bound is not observable at fixture
    //     scale (same limitation documented for V1.8 on AVFoundation). The web
    //     core proves the window bound directly in video-prefetch.spec.ts (V5.5/
    //     V5.8) where playback is MSE-driven and observable.
    //   • V5.7 (HLS prefetchSeconds → segment-window warm): needs a manifest-aware
    //     warm verb (warmVideoSection) that isn't surfaced on the RN JS backend;
    //     the web core proves it in video-prefetch.spec.ts. Deferred on RN.
    {
      // V3.1 - cold HLS VOD play routed through the per-video store via the
      // `format` hint: after a couple seconds of playback the parent entry holds
      // a media-playlist member AND TS segment members (one cache entry per
      // video, not one per segment URL). Mirrors native
      // VideoPlaybackE2ETest.v3_1_hlsColdPlayCompositeMembers.
      id: 'video-hls-cold-members',
      label: 'video: HLS cold members (V3.1)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'hls';
        const url = assetUrl(id);
        const source: StreamingVideoSource = { cacheKey: url, url, format: 'hls' };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(
            () => events.loaded && events.maxTime >= 1,
            45000,
          );
          const members = await compositeList(backend, url);
          const ids = members.map((m) => m.id);
          const hasPlaylist = ids.some((i) => i.includes('.m3u8') || i === 'manifest');
          const hasSegment = ids.some((i) => i.includes('.ts'));
          return {
            ok: live && hasPlaylist && hasSegment,
            data: {
              maxTime: events.maxTime,
              memberCount: ids.length,
              hasPlaylist,
              hasSegment,
              members: ids.slice(0, 12),
            },
          };
        });
      },
    },
    {
      // Adaptive cacheProgress. The adaptive libraries own the MSE buffer, but
      // every segment still lands in the cache as a composite member, and that
      // coverage is what a buffer bar over cached bytes needs. On web it
      // reported nothing at all until the producer existed - the subscription
      // in `<StreamingVideo>` and everything downstream of it were already
      // there with no producer upstream, so nothing failed and the bar sat at
      // zero.
      //
      // `totalSize` is asserted to be 0 rather than merely tolerated: a
      // manifest states segment counts and durations and never byte lengths,
      // so there is no total to report, and the native core says the same for
      // a composite parent. A non-zero total here would mean someone had
      // started guessing.
      id: 'video-hls-cache-progress',
      label: 'video: HLS cacheProgress from composite coverage',
      fn: async () => {
        await backend.clear();
        await ctlReset();
        const url = assetUrl('hls' as VideoAssetId);
        const source: StreamingVideoSource = { cacheKey: url, url, format: 'hls' };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          // Two pushes, not one: the manifest is itself a cached member, so a
          // single push proves only that the hook fired on it. The second is
          // what says coverage grows as segments land.
          const pushed = await waitFor(
            () => events.progressCount >= 2 && events.cachedBytes > 0,
            45000,
          );
          return {
            ok:
              pushed &&
              events.progressMonotonic &&
              events.percentInRange &&
              events.totalSize === 0 &&
              events.ranges.length > 0 &&
              events.ranges[0].fromBytes === 0,
            data: {
              progressCount: events.progressCount,
              cachedBytes: events.cachedBytes,
              totalSize: events.totalSize,
              monotonic: events.progressMonotonic,
              rangeCount: events.ranges.length,
              firstStart: events.ranges[0]?.fromBytes ?? -1,
            },
          };
        });
      },
    },
    {
      // V3.2 - warm HLS replay: a second play of a fully-cached VOD re-fetches
      // ZERO TS segments. Both plays pin the SAME rendition via the `bitrate`
      // option (`'highest'`) - ExoPlayer's `setMaxVideoBitrate` - so the warm
      // replay is deterministic regardless of the runtime bandwidth estimate
      // (previously this leaned on ExoPlayer happening to re-pick the highest
      // variant). Cold phase gates on ">=5 .ts members present" (the whole pinned
      // variant). Mirrors native v3_2.
      id: 'video-hls-warm-replay',
      label: 'video: HLS warm replay 0 seg (V3.2)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'hls';
        const url = assetUrl(id);
        const source: StreamingVideoSource = {
          cacheKey: url,
          url,
          format: 'hls',
          options: { bitrate: 'highest' },
        };
        // Cold: play until the chosen variant's segments are all cached.
        const cachedSegs = await withVideo(
          { kind: 'stream', source },
          async () => {
            let segs = 0;
            const start = Date.now();
            while (Date.now() - start < 45000) {
              const members = await compositeList(backend, url);
              segs = members.filter((m) => m.id.includes('.ts') && m.present).length;
              if (segs >= 5) break;
              await sleep(500);
            }
            return segs;
          },
        );
        await sleep(300);
        await ctlReset(); // count only warm-phase requests
        // Warm: replay; the cached variant must serve every TS segment.
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(
            () => events.loaded && events.maxTime >= 1,
            45000,
          );
          await sleep(1500); // give ExoPlayer time to (not) issue segment requests
          const tsFetches = await ctlCountContains('.ts');
          return {
            ok: live && cachedSegs >= 5 && tsFetches === 0,
            data: { cachedSegs, tsFetchesDuringWarm: tsFetches, maxTime: events.maxTime },
          };
        });
      },
    },
    {
      // V3.11 - custom cacheKey: an HLS `source.cacheKey` that differs from the URL
      // becomes the composite parent identity. Members land under the key, NOT
      // under the manifest URL. Mirrors web adaptive-playback.spec V3.11.
      id: 'video-hls-custom-cachekey',
      label: 'video: HLS custom cacheKey members (V3.11)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const url = assetUrl('hls');
        const cacheKey = `logical-hls-${Date.now()}`;
        const source: StreamingVideoSource = { cacheKey, url, format: 'hls' };
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(
            () => events.loaded && events.maxTime >= 1,
            45000,
          );
          const underKey = (await compositeList(backend, cacheKey)).map((m) => m.id);
          const underUrl = await compositeList(backend, url);
          const hasPlaylist = underKey.some((i) => i.includes('.m3u8') || i === 'manifest');
          const hasSegment = underKey.some((i) => i.includes('.ts'));
          return {
            ok: live && hasPlaylist && hasSegment && underUrl.length === 0,
            data: {
              maxTime: events.maxTime,
              underKeyCount: underKey.length,
              underUrlCount: underUrl.length,
              hasPlaylist,
              hasSegment,
              members: underKey.slice(0, 12),
            },
          };
        });
      },
    },
    {
      // V3.12 - custom cacheKey shares distinct manifest URLs: two plays with the
      // SAME `source.cacheKey` but DIFFERENT manifest URLs (query variants) resolve to
      // one composite entry, so the warm replay re-fetches ZERO .ts segments -
      // proving URL ≠ identity end-to-end. Mirrors web V3.12.
      id: 'video-hls-custom-cachekey-shared',
      label: 'video: HLS custom cacheKey shares URLs, warm 0 seg (V3.12)',
      fn: async (): Promise<Result> => {
        await backend.clear();
        await ctlReset();
        const url = assetUrl('hls');
        const cacheKey = `shared-hls-${Date.now()}`;
        const sourceA: StreamingVideoSource = {
          cacheKey,
          url: `${url}?sig=a`,
          format: 'hls',
          options: { bitrate: 'highest' },
        };
        const sourceB: StreamingVideoSource = {
          cacheKey,
          url: `${url}?sig=b`,
          format: 'hls',
          options: { bitrate: 'highest' },
        };
        // Cold: play manifest A until the pinned variant's segments are cached.
        const cachedSegs = await withVideo(
          { kind: 'stream', source: sourceA },
          async () => {
            let segs = 0;
            const start = Date.now();
            while (Date.now() - start < 45000) {
              const members = await compositeList(backend, cacheKey);
              segs = members.filter((m) => m.id.includes('.ts') && m.present).length;
              if (segs >= 5) break;
              await sleep(500);
            }
            return segs;
          },
        );
        await sleep(300);
        await ctlReset(); // count only warm-phase requests
        // Warm: play manifest B (different URL, same key) - segments must serve
        // from the shared entry, so zero .ts re-fetches.
        return withVideo({ kind: 'stream', source: sourceB }, async ({ events, waitFor }) => {
          const live = await waitFor(
            () => events.loaded && events.maxTime >= 1,
            45000,
          );
          await sleep(1500);
          const tsFetches = await ctlCountContains('.ts');
          return {
            ok: live && cachedSegs >= 5 && tsFetches === 0,
            data: { cachedSegs, tsFetchesDuringWarm: tsFetches, maxTime: events.maxTime },
          };
        });
      },
    },
    {
      // V4.1 + V4.2 - cold DASH VOD play caches init + media (.m4s) segments as
      // members of one parent entry, then a warm replay re-fetches ZERO .m4s.
      // Both plays pin the SAME single representation via `bitrate: 'lowest'`
      // (ExoPlayer `setMaxVideoBitrate(1)` → smallest rendition only) so the warm
      // replay is deterministic. `'highest'`/`'auto'` is a NO-OP (uncapped ABR),
      // which lets ExoPlayer sample multiple renditions and flakes the warm
      // 0-fetch check. Mirrors native v4_1_dashColdPlayMembersThenWarmReplay.
      id: 'video-dash-cold-warm',
      label: 'video: DASH cold members + warm 0 (V4.1/4.2)',
      fn: async (): Promise<Result> => {
        // DASH is Android + web only (test-plan matrix V4). iOS AVPlayer has no
        // DASH demuxer - the RN view deliberately routes `format:'dash'` to the
        // progressive fallback (which can't decode an .mpd), so there is nothing
        // to assert here. iOS DASH graceful-fallback is V4.4's concern.
        if (Platform.OS === 'ios') {
          return {
            ok: true,
            data: { _skipped: 'ios (AVPlayer has no DASH support - Android/web only)' },
          };
        }
        await backend.clear();
        await ctlReset();
        const id: VideoAssetId = 'dash';
        const url = assetUrl(id);
        const source: StreamingVideoSource = {
          cacheKey: url,
          url,
          format: 'dash',
          options: { bitrate: 'lowest' },
        };
        // Cold: play until enough media segments are cached.
        const cold = await withVideo(
          { kind: 'stream', source },
          async ({ events, waitFor }) => {
            const live = await waitFor(
              () => events.loaded && events.maxTime >= 1,
              45000,
            );
            let segs = 0;
            let ids: string[] = [];
            const start = Date.now();
            while (Date.now() - start < 45000) {
              const members = await compositeList(backend, url);
              ids = members.map((m) => m.id);
              segs = members.filter((m) => m.id.includes('.m4s') && m.present).length;
              if (segs >= 5) break;
              await sleep(500);
            }
            return { live, segs, hasM4s: ids.some((i) => i.includes('.m4s')), members: ids.slice(0, 12) };
          },
        );
        await sleep(300);
        // What the cache is holding at the moment the warm pass starts, read
        // after the cold player has gone. Without it, a warm replay that
        // re-fetches everything is ambiguous between "the segments were never
        // retained" and "they were there and playback went around them" - and
        // on a slow emulator both are plausible.
        const warmStartMembers = (await compositeList(backend, url)).filter(
          (m) => m.id.includes('.m4s') && m.present,
        ).length;
        await ctlReset();
        // Warm: replay; cached representation must serve every .m4s segment.
        return withVideo({ kind: 'stream', source }, async ({ events, waitFor }) => {
          const live = await waitFor(
            () => events.loaded && events.maxTime >= 1,
            45000,
          );
          await sleep(1500);
          const m4sFetches = await ctlCountContains('.m4s');
          return {
            ok:
              cold.live &&
              cold.hasM4s &&
              cold.segs >= 5 &&
              live &&
              warmStartMembers >= 5 &&
              m4sFetches === 0,
            data: {
              coldSegs: cold.segs,
              coldHasM4s: cold.hasM4s,
              coldMembers: cold.members,
              warmStartMembers,
              m4sFetchesDuringWarm: m4sFetches,
              m4sFetchedDuringWarm: m4sFetches > 0 ? await ctlUrlsContaining('.m4s') : [],
              warmMaxTime: events.maxTime,
            },
          };
        });
      },
    },
    {
      // V3.13 - bitrate:'lowest' pins the LOW HLS rendition: only v240 segments
      // are fetched/cached, ZERO v480. Proves the `bitrate` keyword threads
      // through to real ABR selection (ExoPlayer setMaxVideoBitrate / AVPlayer
      // preferredPeakBitRate). Runs on iOS too (native suite pins v240 via
      // preferredPeakBitRate). Mirrors web V3.12.
      id: 'video-hls-bitrate-lowest',
      label: 'video: HLS bitrate lowest pins low rendition (V3.13)',
      fn: async (): Promise<Result> => {
        return bitratePinsLowRendition({
          url: assetUrl('hls'),
          format: 'hls',
          bitrate: 'lowest',
          lowNeedle: 'v240_',
          highNeedle: 'v480_',
          segExt: '.ts',
        });
      },
    },
    {
      // V3.14 - numeric bitrate cap ("500k") selects the highest HLS rendition
      // ≤ cap. 380k (v240) < 500k < 900k (v480) → the cap admits only v240, so
      // v480 is never fetched. Proves numeric parsing threads through. Mirrors
      // web V3.12b.
      id: 'video-hls-bitrate-numeric',
      label: 'video: HLS numeric bitrate cap pins low rendition (V3.14)',
      fn: async (): Promise<Result> => {
        return bitratePinsLowRendition({
          url: assetUrl('hls'),
          format: 'hls',
          bitrate: '500k',
          lowNeedle: 'v240_',
          highNeedle: 'v480_',
          segExt: '.ts',
        });
      },
    },
    {
      // V4.3 - bitrate:'lowest' pins the LOW DASH video representation: only
      // rep-1 (300k, seg_1_*) media segments are fetched/cached, ZERO rep-0
      // (800k, seg_0_*). Android-only (AVPlayer has no DASH demuxer). Mirrors
      // web + V3.13.
      id: 'video-dash-bitrate-lowest',
      label: 'video: DASH bitrate lowest pins low rendition (V4.3)',
      fn: async (): Promise<Result> => {
        if (Platform.OS === 'ios') {
          return { ok: true, data: { _skipped: 'ios (AVPlayer has no DASH demuxer - Android/web only)' } };
        }
        return bitratePinsLowRendition({
          url: assetUrl('dash'),
          format: 'dash',
          bitrate: 'lowest',
          lowNeedle: 'seg_1_',
          highNeedle: 'seg_0_',
          segExt: '.m4s',
        });
      },
    },
    {
      // V4.4 - numeric bitrate cap ("500k") on DASH admits only rep-1 (300k ≤
      // 500k < 800k rep-0), so rep-0 (seg_0_*) is never fetched. Android-only.
      // Mirrors V3.14.
      id: 'video-dash-bitrate-numeric',
      label: 'video: DASH numeric bitrate cap pins low rendition (V4.4)',
      fn: async (): Promise<Result> => {
        if (Platform.OS === 'ios') {
          return { ok: true, data: { _skipped: 'ios (AVPlayer has no DASH demuxer - Android/web only)' } };
        }
        return bitratePinsLowRendition({
          url: assetUrl('dash'),
          format: 'dash',
          bitrate: '500k',
          lowNeedle: 'seg_1_',
          highNeedle: 'seg_0_',
          segExt: '.m4s',
        });
      },
    },

    // ── Negative cache ─────────────────────────────────────────────────────
    // Driven through the per-request override rather than a cache-level
    // policy, because that is the one route that exists on both halves: the
    // JS backend on web and the native backend on device. It is also the
    // marshalling that gets its own bridge field, so it is worth the coverage.
    // The origin's request counter is the assertion throughout - a remembered
    // failure is only visible as the request that did not happen.
    {
      id: 'negative-cache-off-by-default',
      label: 'negativeCache: opt-in - both callers reach origin',
      fn: async () => {
        const token = `negoff-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        await failingGet(url);
        await failingGet(url);
        const hits = await ctlCountContains(token);
        return { ok: hits === 2, data: { hits } };
      },
    },
    {
      id: 'negative-cache-suppresses-404',
      label: 'negativeCache: a remembered 404 suppresses the next fetch',
      fn: async () => {
        const token = `negsup-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const opts = { negativeCache: { enabled: true } };
        await failingGet(url, opts);
        const afterFirst = await ctlCountContains(token);
        await failingGet(url, opts);
        const afterSecond = await ctlCountContains(token);
        return {
          ok: afterFirst === 1 && afterSecond === 1,
          data: { afterFirst, afterSecond },
        };
      },
    },
    {
      id: 'negative-cache-event-payload',
      label: 'negativeCache: the events carry status, count and retry time',
      fn: async () => {
        // Through `MediaCache.create`, which is where the payload used
        // to die: the backend seam copied four fields and dropped the rest,
        // so a subscriber was told something had been withheld and nothing
        // about what or until when. On web the same seam narrowed it too.
        const token = `negevt-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const opts = { negativeCache: { enabled: true } };
        const seen: Record<string, any>[] = [];
        const push = (e: unknown) => seen.push(e as Record<string, any>);
        const offRemembered = backend.on('failureRemembered', push);
        const offSuppressed = backend.on('fetchSuppressed', push);
        await sleep(50); // let the native registrations land
        try {
          await failingGet(url, opts);
          await failingGet(url, opts);
          await sleep(100); // events cross the bridge after the get settles
          const remembered = seen.find((e) => e.type === 'failureRemembered');
          const suppressed = seen.find((e) => e.type === 'fetchSuppressed');
          const now = Date.now();
          const ok =
            !!remembered &&
            !!suppressed &&
            remembered.httpStatus === 404 &&
            suppressed.httpStatus === 404 &&
            remembered.consecutiveFailures === 1 &&
            suppressed.consecutiveFailures === 1 &&
            typeof suppressed.suppressUntil === 'number' &&
            suppressed.suppressUntil > now;
          return { ok, data: { remembered, suppressed } };
        } finally {
          offRemembered();
          offSuppressed();
          await backend.clearFailure(url);
        }
      },
    },
    {
      id: 'negative-cache-consult-false',
      label: 'negativeCache: consult:false records without suppressing',
      fn: async () => {
        const token = `negcon-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const opts = { negativeCache: { enabled: true, consult: false } };
        await failingGet(url, opts);
        await failingGet(url, opts);
        const hits = await ctlCountContains(token);
        return { ok: hits === 2, data: { hits } };
      },
    },
    {
      id: 'negative-cache-clear-failure',
      label: 'negativeCache: clearFailure lets the next caller through',
      fn: async () => {
        const token = `negclr-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const opts = { negativeCache: { enabled: true } };
        await failingGet(url, opts);
        await failingGet(url, opts);
        const suppressed = await ctlCountContains(token);
        const cleared = await backend.clearFailure(url);
        await failingGet(url, opts);
        const afterClear = await ctlCountContains(token);
        return {
          ok: suppressed === 1 && cleared === true && afterClear === 2,
          data: { suppressed, cleared, afterClear },
        };
      },
    },
    {
      id: 'negative-cache-401-never-remembered',
      label: 'negativeCache: a 401 is never remembered',
      fn: async () => {
        // Authorisation failures describe the caller, not the asset, and the
        // caller can change without the cache hearing about it.
        const token = `negauth-${Date.now()}`;
        await ctlReset();
        await fetch(`${TEST_SERVER}/auth/reset`, { method: 'POST' });
        const url = `${TEST_SERVER}/auth/protected?t=${token}`;
        const opts = { negativeCache: { enabled: true } };
        await failingGet(url, opts);
        await failingGet(url, opts);
        const hits = await ctlCountContains(token);
        return { ok: hits === 2, data: { hits } };
      },
    },
    {
      id: 'negative-cache-remember-false',
      label: 'negativeCache: remember:false leaves nothing to suppress',
      fn: async () => {
        const token = `negrem-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const opts = { negativeCache: { enabled: true, remember: false } };
        await failingGet(url, opts);
        await failingGet(url, opts);
        const hits = await ctlCountContains(token);
        return { ok: hits === 2, data: { hits } };
      },
    },
  ];

  // Deep-link dispatch: expose the current ops table + result writer so the
  // Linking handler in App.tsx can invoke an op by id without a UI tap.
  const opsRef = useRef(ops);
  opsRef.current = ops;
  useEffect(() => {
    testRegistry.setOpProvider(() => opsRef.current);
    testRegistry.setResultWriter(setResult);
    return () => {
      testRegistry.setOpProvider(null);
      testRegistry.setResultWriter(null);
    };
  }, []);

  return (
    <ScrollView testID="scroll-container" style={styles.container}>
      <Text testID="result" style={styles.result}>
        {result}
      </Text>

      {/* Video harness - mounted only while a video op is running. Kept small
          but on-screen so the native player actually decodes. */}
      {videoHarness ? (
        <View testID="video-harness" style={styles.videoHarness}>
          {videoHarness.kind === 'stream' ? (
            <StreamingVideo
              ref={streamRef}
              source={videoHarness.source}
              cacheInstanceId={nativeInstanceId(backend) ?? 0}
              paused={videoHarness.paused}
              muted
              // No native transport controls in the harness. These ops assert
              // cache/playback *events* + ranges, not UI chrome - and on iOS the
              // AVPlayerViewController controls' slider-tint animation trips a
              // DetoxSync bug (`-[NSNull __detox_sync_untrackAnimation]`) that
              // crashes the app. controls={false} routes iOS to a plain
              // AVPlayerLayer (no controls VC, no animation); harmless on Android.
              controls={false}
              resizeMode="contain"
              style={styles.videoHarnessPlayer}
              onLoad={(d) => videoCbRef.current.onLoad?.(d)}
              onProgress={(d) => videoCbRef.current.onProgress?.(d)}
              onCacheProgress={(d) => videoCbRef.current.onCacheProgress?.(d)}
              onEnd={() => videoCbRef.current.onEnd?.()}
            />
          ) : (
            <CachedVideo
              source={videoHarness.source}
              cacheInstanceId={nativeInstanceId(backend) ?? 0}
              paused={videoHarness.paused}
              muted
              // See the StreamingVideo note above - avoid the AVKit controls VC
              // that crashes DetoxSync on iOS.
              controls={false}
              resizeMode="contain"
              style={styles.videoHarnessPlayer}
              onLoad={(d) => videoCbRef.current.onLoad?.(d)}
              onProgress={(d) => videoCbRef.current.onProgress?.(d)}
              onEnd={() => videoCbRef.current.onEnd?.()}
            />
          )}
        </View>
      ) : null}

      {/* V1.10 dual-video harness - two independent <StreamingVideo>s mounted at
          once, each wired to its own event sink (dualCbRef.a / .b). Only mounted
          while the multi-video op runs. */}
      {dualHarness ? (
        <View testID="video-harness-dual" style={styles.videoHarnessRow}>
          <StreamingVideo
            source={dualHarness.a}
            cacheInstanceId={nativeInstanceId(backend) ?? 0}
            muted
            controls={false}
            resizeMode="contain"
            style={styles.videoHarnessHalf}
            onLoad={(d) => dualCbRef.current.a.onLoad?.(d)}
            onProgress={(d) => dualCbRef.current.a.onProgress?.(d)}
            onCacheProgress={(d) => dualCbRef.current.a.onCacheProgress?.(d)}
            onEnd={() => dualCbRef.current.a.onEnd?.()}
          />
          <StreamingVideo
            source={dualHarness.b}
            cacheInstanceId={nativeInstanceId(backend) ?? 0}
            muted
            controls={false}
            resizeMode="contain"
            style={styles.videoHarnessHalf}
            onLoad={(d) => dualCbRef.current.b.onLoad?.(d)}
            onProgress={(d) => dualCbRef.current.b.onProgress?.(d)}
            onCacheProgress={(d) => dualCbRef.current.b.onCacheProgress?.(d)}
            onEnd={() => dualCbRef.current.b.onEnd?.()}
          />
        </View>
      ) : null}

      <View style={styles.buttons}>
        {ops.map((op) => (
          <TouchableOpacity
            key={op.id}
            testID={`btn-${op.id}`}
            style={styles.btn}
            onPress={() => run(op.label, op.fn)}
          >
            <Text style={styles.btnText}>{op.label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={styles.logContainer}>
        {log.map((line, i) => (
          <Text key={i} style={styles.logLine}>
            {line}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 16, backgroundColor: '#0a0a23' },
  result: {
    color: '#0f0',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 12,
    marginBottom: 12,
    minHeight: 40,
  },
  videoHarness: { height: 120, marginBottom: 12, borderRadius: 8, overflow: 'hidden' },
  videoHarnessPlayer: { width: '100%', height: 120, backgroundColor: '#000' },
  videoHarnessRow: {
    flexDirection: 'row',
    gap: 8,
    height: 120,
    marginBottom: 12,
  },
  videoHarnessHalf: {
    flex: 1,
    height: 120,
    backgroundColor: '#000',
    borderRadius: 8,
    overflow: 'hidden',
  },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  btn: {
    backgroundColor: '#1a1a4e',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#333',
  },
  btnText: { color: '#e0e0e0', fontSize: 13 },
  logContainer: { marginTop: 16 },
  logLine: {
    color: '#888',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 11,
    lineHeight: 16,
  },
});
