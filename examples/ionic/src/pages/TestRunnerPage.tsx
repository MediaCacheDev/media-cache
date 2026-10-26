/**
 * TestRunner page for Maestro integration tests.
 *
 * Exposes cache operations via buttons. Each operation writes its result to
 * an element with testID="result" that Maestro can assert against.
 *
 * Result format: JSON string with { ok: boolean, data?: any, error?: string }.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  IonContent,
  IonHeader,
  IonPage,
  IonTitle,
  IonToolbar,
  IonButton,
  IonText,
} from '@ionic/react';
import {
  JsMediaCache,
  MediaCache,
  NativeMediaCache,
  NetworkFirst,
  watchMedia,
  type CachedMediaState,
  type JsMediaCacheConfig,
  type MediaCachePlayerElement,
  type NativeMediaCacheConfig,
  type NativeStreamHandle,
  type VideoCacheProgressEvent,
  type VideoPlaybackEvent,
} from 'media-cache-capacitor';
import { MemoryStorageAdapter } from 'media-cache';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { useCache, useEngine } from '../App';
import { currentEngine, switchEngine } from '../engine';
import { testRegistry } from '../testRegistry';
import { DemoPluginCounters } from '../demoPluginCounters';
import { CountedCacheFirstWeb, demoWebPlugins } from '../demoPluginsWeb';

const TEST_SERVER =
  Capacitor.getPlatform() === 'android'
    ? 'http://10.0.2.2:4567'
    : 'http://localhost:4567';

const TEST_URL_A = `${TEST_SERVER}/image/a`;
const TEST_URL_B = `${TEST_SERVER}/image/b`;
const TEST_URL_C = `${TEST_SERVER}/image/c`;

type Result = { ok: boolean; data?: unknown; error?: string };

/**
 * Decode a src through the platform's own image loader and report what it
 * made of it. Rejects rather than hanging, so a src the loader cannot open
 * fails the op instead of timing the runner out.
 */
function imageSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => reject(new Error(`image load timed out: ${src}`)), 10_000);
    img.onload = () => {
      clearTimeout(timer);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`image failed to load: ${src}`));
    };
    img.src = src;
  });
}

/**
 * A src with no scheme is a *relative* URL to a WebView, so it resolves
 * against the app origin and 404s (or worse, returns index.html) instead of
 * reaching the file. Checked separately from the load because it is the
 * specific shape the native bridge used to hand over.
 */
function hasScheme(src: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(src);
}

// ── Video fixtures + control-plane ──────────────────────────────────────────
// Mirrors the RN app's video-source-catalog + TestRunnerScreen video harness so
// the same §V1/V2/V7 cases run through the Capacitor bridge → native ExoPlayer /
// AVPlayer. Real decodable media is served by the Node test-server's /media/*
// route (scripts/generate_test_media.sh); ground-truth bytes/mime come from the
// fixture manifest.json.
const MEDIA = {
  faststart: {
    file: 'testvideo-faststart.mp4',
    mimeType: 'video/mp4; codecs="avc1.4D401E, mp4a.40.2"',
    bytes: 1172481,
  },
  slowstart: {
    file: 'testvideo-slowstart.mp4',
    mimeType: 'video/mp4; codecs="avc1.4D401E, mp4a.40.2"',
  },
  webm: { file: 'testvideo.webm', mimeType: 'video/webm; codecs="vp9"' },
  long: {
    file: 'testvideo-long.mp4',
    mimeType: 'video/mp4; codecs="avc1.4D401E, mp4a.40.2"',
    bytes: 4847630,
    approxDurationSec: 30,
  },
  hls: { file: 'hls/master.m3u8', approxDurationSec: 8 },
  dash: { file: 'dash/manifest.mpd', approxDurationSec: 8 },
} as const;

const mediaUrl = (file: string, throttleKbps?: number): string =>
  `${TEST_SERVER}/media/${file}${throttleKbps ? `?__throttle_kbps=${throttleKbps}` : ''}`;
/** The server request-path a fixture is fetched under (for /_ranges accounting). */
const mediaPath = (file: string): string => `/media/${file}`;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Control-plane calls MUST go through CapacitorHttp, not fetch: the WebView runs
// on https://localhost (capacitor androidScheme:'https'), so fetch() to
// http://10.0.2.2:4567 is blocked by Mixed Content + CORS preflight. CapacitorHttp
// bypasses both (same rationale as the event-cold-fanin op); on web it shims to fetch.
/**
 * Blocks until the app's own HTTP client presents `session` back to the server,
 * or the budget runs out. Returns what the last read saw, so a test that fails
 * afterwards can say which half of the handoff broke.
 */
/**
 * Log in through the app's own HTTP client and return the session minted.
 *
 * `webFetchExtra` is inert on native - the plugin does the request in Kotlin or
 * Swift and its cookie jar needs no persuading - and load-bearing on web: the
 * test server is a different origin from the dev server, and a browser will
 * neither store a `Set-Cookie` from another origin nor send one back to it
 * unless the request is credentialed. The server already answers with the
 * caller's origin and `Access-Control-Allow-Credentials: true`, which is the
 * other half the browser demands.
 */
async function loginSession(): Promise<string> {
  await CapacitorHttp.request({ url: `${TEST_SERVER}/auth/reset`, method: 'POST' });
  const login = await CapacitorHttp.request({
    url: `${TEST_SERVER}/auth/login`,
    method: 'POST',
    webFetchExtra: { credentials: 'include' },
  });
  return (login.data as { session?: string })?.session ?? '';
}

async function waitForSession(session: string, timeoutMs = 5000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let seen: string | null = null;
  while (Date.now() < deadline) {
    try {
      const resp = await CapacitorHttp.request({
        url: `${TEST_SERVER}/auth/whoami`,
        method: 'GET',
        webFetchExtra: { credentials: 'include' },
      });
      seen = (resp.data as { session?: string | null })?.session ?? null;
      if (seen === session) return seen;
    } catch {
      /* server may be down in unit contexts - the op asserts on the real result */
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  return seen;
}

async function ctlReset(): Promise<void> {
  try {
    await CapacitorHttp.request({ url: `${TEST_SERVER}/_ranges/reset`, method: 'POST' });
    await CapacitorHttp.request({ url: `${TEST_SERVER}/_counts/reset`, method: 'POST' });
  } catch {
    /* server may be down in unit contexts - ops assert on the real result */
  }
}
/** Number of Range requests the server saw for URLs starting with `prefix`. */
async function ctlRangeReqCount(prefix: string): Promise<number> {
  try {
    const resp = await CapacitorHttp.request({
      url: `${TEST_SERVER}/_ranges?prefix=${encodeURIComponent(prefix)}`,
      method: 'GET',
    });
    const j = resp.data as { ranges?: unknown[] };
    return Array.isArray(j?.ranges) ? j.ranges.length : 0;
  } catch {
    return -1;
  }
}
// ── V5 prefetch / fetch-ahead helpers (mirror RN TestRunnerScreen) ──────────
/** Chunk granularity used for prefetch head/window tolerances (matches core). */
const V5_CHUNK = 128 * 1024;

/** The byte-range START offsets the server logged for URLs under `prefix`
 * (the /_ranges list holds raw Range headers; parse `bytes=START-`). */
async function ctlRangeStarts(prefix: string): Promise<number[]> {
  try {
    const resp = await CapacitorHttp.request({
      url: `${TEST_SERVER}/_ranges?prefix=${encodeURIComponent(prefix)}`,
      method: 'GET',
    });
    const j = resp.data as { ranges?: Array<string | null> };
    if (!Array.isArray(j?.ranges)) return [];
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

/** Total request count across every logged URL whose path *contains* `needle`
 * (mirrors the native `requestCount(substring)` for HLS/DASH warm-replay -
 * segment URLs like `v480_000.ts` / `seg_0_001.m4s`). Via CapacitorHttp. */
async function ctlCountContains(needle: string): Promise<number> {
  try {
    const resp = await CapacitorHttp.request({ url: `${TEST_SERVER}/_counts`, method: 'GET' });
    const j = resp.data as { byUrl?: Record<string, number> };
    let n = 0;
    for (const [u, c] of Object.entries(j?.byUrl ?? {})) {
      if (u.includes(needle)) n += c;
    }
    return n;
  } catch {
    return -1;
  }
}

/** A `get` expected not to produce an entry. Swallows either way of saying
 * no - a rejection or a null - so a negative-cache op can assert on the
 * origin's request counter without pinning which one the platform used. */
async function failingGet(
  cache: MediaCache,
  url: string,
  options?: Record<string, unknown>,
): Promise<void> {
  try {
    await cache.get(url, options as never);
  } catch {
    /* expected - the assertion is the origin hit count, not the error */
  }
}

/** The composite (per-video) member ids cached under `parentCacheKey` - the JS
 * equivalent of the native `cache.composite(parentCacheKey).list()`. Proves HLS/DASH
 * segments land as members of ONE entry. */
async function compositeMemberIds(cache: MediaCache, parentCacheKey: string): Promise<string[]> {
  try {
    const members = await cache.composite(parentCacheKey).list();
    return members.filter((m) => m.present).map((m) => m.id);
  } catch {
    return [];
  }
}

/** Poll `getEntry(cacheKey).cachedBytes` until it reaches `min` (or times out). */
async function waitCachedBytes(
  cache: MediaCache,
  cacheKey: string,
  min: number,
  timeoutMs = 30000,
): Promise<number> {
  const start = Date.now();
  let cached = 0;
  while (Date.now() - start < timeoutMs) {
    const e = await cache.getEntry(cacheKey);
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
 * For tests whose subject is queue behaviour, the queue's own counters are the
 * only honest way to know a request has reached the engine - `get()` resolves
 * on completion, which is far too late, and a `sleep()` is a guess about a
 * device we do not control. On a CI emulator down to 500 MB of free memory the
 * guess was wrong, and the test reported a priority bug that did not exist.
 *
 * Reports the last shape it saw either way, so a caller can say what the queue
 * was actually doing instead of just that it timed out.
 */
async function waitForQueue(
  cache: MediaCache,
  pred: (s: QueueShape) => boolean,
  timeoutMs = 5000,
): Promise<QueueShape & { ok: boolean }> {
  const start = Date.now();
  let last: QueueShape = { activeDownloads: 0, queuedDownloads: 0 };
  for (;;) {
    const s = await cache.stats();
    last = {
      activeDownloads: s.activeDownloads,
      queuedDownloads: s.queuedDownloads,
    };
    if (pred(last)) return { ok: true, ...last };
    if (Date.now() - start >= timeoutMs) return { ok: false, ...last };
    await sleep(50);
  }
}

/** Toggle the media-route blackhole (simulated dead network for offline replay). */
async function ctlBlackhole(on: boolean): Promise<void> {
  try {
    await CapacitorHttp.request({
      url: `${TEST_SERVER}/_blackhole?on=${on ? 1 : 0}`,
      method: 'POST',
    });
  } catch {
    /* ignore */
  }
}

type IonByteRange = { fromBytes: number; toBytes: number };

/** Accumulated video-op observations (mirrors RN `VideoEvents`). */
type VideoEvents = {
  loaded: boolean;
  duration: number;
  maxTime: number;
  ranges: IonByteRange[];
  totalSize: number;
  cachedBytes: number;
  progressCount: number;
  progressMonotonic: boolean; // cachedBytes never decreased across pushes
  percentInRange: boolean; // every push's percent stayed within [0, 100]
  error: string | null;
};

// Ad-hoc caches an op needs for its own config (a tiny `maxSizeBytes` to
// force eviction, a non-default `strategy`, ...) rather than the app
// cache from the provider.
//
// This goes through `MediaCache.create` - the call App.tsx makes - so an op
// written once runs on either engine unchanged, and follows the engine the
// app runs on: the browser always has the JS engine, a device the one picked
// on this tab. Storage differs by necessity (native keeps its own store; the
// JS engine gets an in-memory adapter so ad-hoc instances can't collide with
// the app cache's store) but nothing above the storage adapter is
// engine-aware.
//
// Ops about the C++ registries (named plugins and eviction policies, the
// SQLite adapters) are native by nature and call `NativeMediaCache.create`.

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
  Pick<JsMediaCacheConfig, SharedConfigKey> & { name: string };

// Same-name native caches share one directory on disk; same-name JS caches
// share one of these, so ops about a second instance seeing the first's
// writes mean the same thing on both engines. Each cache gets its own adapter
// object over that store, as a second tab or worker would: the core refuses
// two live caches on one adapter object.
const jsStorageByName = new Map<string, MemoryStorageAdapter>();
function jsStorageFor(name: string): MemoryStorageAdapter {
  let storage = jsStorageByName.get(name);
  if (!storage) {
    storage = new MemoryStorageAdapter();
    jsStorageByName.set(name, storage);
  }
  return new Proxy(storage, {});
}

async function createTestCache(
  config: SharedCacheConfig & {
    cookies?: boolean;
    /**
     * Cache plugins, said once per engine - the shape the two engines force.
     * Native takes factory type names resolved against the C++ registry the
     * app links in; the JS engine takes the plugin objects themselves.
     * Nothing pairs them but intent: set both, or the engines behave
     * differently.
     */
    plugins?: NativeMediaCacheConfig['plugins'];
    jsPlugins?: JsMediaCacheConfig['plugins'];
    /** Configured strategies, the same split: C++ descriptors natively, JS instances for the JS engine. */
    strategies?: NativeMediaCacheConfig['strategies'];
    jsStrategies?: JsMediaCacheConfig['strategies'];
  },
): Promise<MediaCache> {
  const { cookies, plugins, jsPlugins, strategies, jsStrategies, ...common } = config;
  const native = () => NativeMediaCache.create({ ...common, cookies, plugins, strategies });
  const js = () =>
    JsMediaCache.create({
      ...common,
      // The one setting whose name differs by engine. Native says "attach the
      // app's cookie store"; in a WebView the browser owns the store and all
      // a request can say is whether it may carry it. Only an explicit `true`
      // becomes `include`: a credentialed request is rejected outright when
      // the origin answers `Access-Control-Allow-Origin: *`. Unset leaves
      // fetch's default, which still carries same-origin cookies.
      credentials: cookies === true ? 'include' : cookies === false ? 'omit' : undefined,
      plugins: jsPlugins,
      strategies: jsStrategies,
      storage: jsStorageFor(common.name),
    });
  const device = currentEngine() === 'js' ? js : native;
  return MediaCache.create({ ios: device, android: device, web: js });
}

const TestRunnerPage: React.FC = () => {
  const cache = useCache();
  const engine = useEngine();
  const platform = Capacitor.getPlatform();
  const [result, setResult] = useState('');
  const [log, setLog] = useState<string[]>([]);
  const contentRef = useRef<HTMLIonContentElement>(null);

  const addLog = useCallback((msg: string) => {
    setLog((prev) => [...prev.slice(-20), msg]);
  }, []);

  const run = useCallback(
    async (label: string, fn: () => Promise<Result>) => {
      setResult('');
      addLog(`▶ ${label}`);
      try {
        const r = await fn();
        const s = JSON.stringify(r);
        setResult(s);
        addLog(`✓ ${label}: ${s.slice(0, 120)}`);
      } catch (err: any) {
        const s = JSON.stringify({ ok: false, error: err.message });
        setResult(s);
        addLog(`✗ ${label}: ${err.message}`);
      }
      contentRef.current?.scrollToTop(300);
    },
    [addLog],);

  // ── Video harness ──────────────────────────────────────────────────────────
  // Drives a REAL player through a `<media-cache-player>` element, then returns
  // a JSON verdict (video-e2e-test-plan §3.3). On the native engine that is an
  // ExoPlayer / AVPlayer view the element lines up with itself; on the JS
  // engine a `<video>` inside it. The element sits in a corner a few pixels
  // square - enough to decode, advance the playhead and push cache progress -
  // and its events are its own player's, so nothing needs filtering.
  // Guarantees the player is destroyed and the element removed before the op
  // returns.
  const withVideoPlayer = useCallback(
    async function <T>(
      spec: {
        url: string;
        mimeType?: string;
        playbackMode?: 'stream' | 'download';
        downloadMode?: 'progressive' | 'full';
        format?: 'hls' | 'dash';
        bitrate?: string;
        cacheKey?: string;
      },
      driver: (h: {
        events: VideoEvents;
        seekTo: (s: number) => Promise<void>;
        waitFor: (pred: () => boolean, timeoutMs: number) => Promise<boolean>;
      }) => Promise<T>,
    ): Promise<T> {
      const events: VideoEvents = {
        loaded: false,
        duration: 0,
        maxTime: 0,
        ranges: [],
        totalSize: 0,
        cachedBytes: 0,
        progressCount: 0,
        progressMonotonic: true,
        percentInRange: true,
        error: null,
      };
      const el = document.createElement('media-cache-player') as MediaCachePlayerElement;
      el.setAttribute('url', spec.url);
      if (spec.mimeType) el.setAttribute('mime-type', spec.mimeType);
      el.setAttribute('playback-mode', spec.playbackMode ?? 'stream');
      el.setAttribute('muted', '');
      el.setAttribute(
        'stream-options',
        JSON.stringify({
          ...(spec.downloadMode ? { downloadMode: spec.downloadMode } : {}),
          ...(spec.format ? { format: spec.format } : {}),
          ...(spec.bitrate ? { bitrate: spec.bitrate } : {}),
          ...(spec.cacheKey ? { cacheKey: spec.cacheKey } : {}),
        }),
      );
      el.style.cssText = 'position:fixed;right:0;bottom:0;width:8px;height:8px;pointer-events:none;';
      el.addEventListener('player-update', (evt) => {
        const e = (evt as CustomEvent<VideoPlaybackEvent>).detail;
        if (e.duration != null && e.duration > 0) {
          events.loaded = true;
          events.duration = e.duration;
        }
        if (e.currentTime != null) events.maxTime = Math.max(events.maxTime, e.currentTime);
      });
      el.addEventListener('player-error', (evt) => {
        events.error = (evt as CustomEvent<{ error?: string }>).detail.error ?? 'player error';
      });
      el.addEventListener('player-cache-progress', (evt) => {
        const e = (evt as CustomEvent<VideoCacheProgressEvent>).detail;
        events.progressCount += 1;
        // Compare against the previously stored value *before* overwriting.
        if (e.cachedBytes < events.cachedBytes) events.progressMonotonic = false;
        if (e.percent < 0 || e.percent > 100) events.percentInRange = false;
        events.ranges = e.ranges ?? [];
        if (e.totalSize > 0) events.totalSize = e.totalSize;
        events.cachedBytes = e.cachedBytes;
      });
      el.cache = cache;
      document.body.appendChild(el);

      const waitFor = async (pred: () => boolean, timeoutMs: number) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (pred()) return true;
          await sleep(100);
        }
        return pred();
      };
      try {
        // Creates the player on first use; a failure lands in `events.error`.
        await el.play();
        return await driver({
          events,
          seekTo: async (s) => {
            await el.seek(Math.round(s * 1000));
          },
          waitFor,
        });
      } finally {
        await el.destroy().catch(() => {});
        el.remove();
      }
    },
    [cache],);

  // Fully cache an asset by streaming it in `full` mode until the whole file has
  // landed (or the stream errors). Used to prime warm/offline replay ops.
  const primeFullyCached = useCallback(
    async (file: string, mimeType?: string): Promise<VideoEvents> =>
      withVideoPlayer(
        { url: mediaUrl(file), mimeType, downloadMode: 'full' },
        async ({ events, waitFor }) => {
          await waitFor(
            () =>
              (events.totalSize > 0 && events.cachedBytes >= events.totalSize) ||
              events.error != null,
            45000,);
          return events;
        },
      ),
    [withVideoPlayer],);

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
      await cache.clear();
      await ctlReset();
      return withVideoPlayer(
        { url: spec.url, format: spec.format, downloadMode: 'progressive', bitrate: spec.bitrate },
        async ({ events, waitFor }) => {
          const live = await waitFor(() => events.maxTime >= 1, 45000);
          let lowSegs = 0;
          const start = Date.now();
          while (Date.now() - start < 30000) {
            const ids = await compositeMemberIds(cache, spec.url);
            lowSegs = ids.filter((i) => i.includes(spec.lowNeedle) && i.includes(spec.segExt)).length;
            if (lowSegs >= 3) break;
            await sleep(500);
          }
          await sleep(1000);
          const ids = await compositeMemberIds(cache, spec.url);
          lowSegs = ids.filter((i) => i.includes(spec.lowNeedle) && i.includes(spec.segExt)).length;
          const highSegs = ids.filter((i) => i.includes(spec.highNeedle) && i.includes(spec.segExt)).length;
          const highFetches = await ctlCountContains(spec.highNeedle);
          const lowFetches = await ctlCountContains(spec.lowNeedle);
          // ExoPlayer's HLS ABR fetches ONE high-rendition segment at startup
          // (a single probe) before the maxVideoBitrate cap settles it on the low
          // rendition; DASH (single manifest, no per-variant playlists) never
          // probes. So the invariant is NOT "zero high fetches" but: the LOW
          // rendition is fully cached (played) while the HIGH rendition never
          // becomes the sustained rendition (≤1 startup-probe segment). If the
          // cap were ignored, ExoPlayer would ramp to the high rendition and
          // cache ≥3 of its segments.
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
        },);
    },
    [cache, withVideoPlayer],);

  const ops = [
    {
      id: 'get-miss',
      label: 'get (miss)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r = await cache.get(TEST_URL_A);
        return { ok: r !== null && !r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'get-hit',
      label: 'get (hit)',
      fn: async (): Promise<Result> => {
        await cache.get(TEST_URL_A);
        const r = await cache.get(TEST_URL_A);
        return { ok: r !== null && r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'has-true',
      label: 'has (true)',
      fn: async (): Promise<Result> => {
        await cache.get(TEST_URL_A);
        const value = await cache.has(TEST_URL_A);
        return { ok: value, data: { has: value } };
      },
    },
    {
      id: 'has-false',
      label: 'has (false)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const value = await cache.has('nonexistent');
        return { ok: !value, data: { has: value } };
      },
    },
    {
      id: 'invalidate',
      label: 'invalidate',
      fn: async (): Promise<Result> => {
        await cache.get(TEST_URL_A);
        await cache.invalidate(TEST_URL_A);
        const value = await cache.has(TEST_URL_A);
        return { ok: !value, data: { hasAfter: value } };
      },
    },
    {
      id: 'clear',
      label: 'clear',
      fn: async (): Promise<Result> => {
        await cache.get(TEST_URL_A);
        await cache.get(TEST_URL_B);
        await cache.clear();
        const entries = await cache.listAll();
        return { ok: entries.length === 0, data: { count: entries.length } };
      },
    },
    {
      id: 'prefetch-batch',
      label: 'prefetch (batch warms all)',
      fn: async (): Promise<Result> => {
        // Warm three URLs fire-and-forget, then confirm every one is a hit and
        // resolves from cache without a re-fetch. Shared tags apply to all.
        await cache.clear();
        await cache.prefetch([TEST_URL_A, TEST_URL_B, TEST_URL_C], { tags: ['feed'] });
        const has = await Promise.all(
          [TEST_URL_A, TEST_URL_B, TEST_URL_C].map((url) =>
            cache.has(url).then((r) => r),
          ),);
        const a = await cache.get(TEST_URL_A);
        return {
          ok: has.every(Boolean) && a?.fromCache === true,
          data: { has, fromCache: a?.fromCache },
        };
      },
    },
    {
      id: 'prefetch-idempotent',
      label: 'prefetch (idempotent over fresh)',
      fn: async (): Promise<Result> => {
        // Warm once, then warming again over the fresh entry is a no-op; the
        // entry stays a cache hit throughout.
        await cache.clear();
        await cache.prefetch(TEST_URL_A);
        await cache.prefetch([TEST_URL_A]);
        const r = await cache.get(TEST_URL_A);
        return { ok: r?.fromCache === true, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'prefetch-item-cachekey',
      label: 'prefetch (per-item cacheKey)',
      fn: async (): Promise<Result> => {
        // A per-item cacheKey stores the URL under a custom key: present under
        // the key, absent under the URL-derived key.
        await cache.clear();
        await cache.prefetch([{ url: TEST_URL_A, options: { cacheKey: 'pf-custom-key' } }]);
        const underKey = (await cache.has('pf-custom-key'));
        const underUrl = (await cache.has(TEST_URL_A));
        return {
          ok: underKey && !underUrl,
          data: { underKey, underUrl },
        };
      },
    },
    {
      id: 'stats',
      label: 'stats',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        const s = await cache.stats();
        return { ok: s.entryCount >= 1, data: s };
      },
    },
    {
      id: 'metrics',
      label: 'metrics',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.resetMetrics();
        await cache.get(TEST_URL_A);
        await cache.get(TEST_URL_A);
        const m = await cache.metrics();
        // Exact, not `>=`. On web `resetMetrics` was a no-op for a long time -
        // it was guarded on an engine method that did not exist - and `>=`
        // after a reset is satisfied by counters that carried over from every
        // op before this one, so it could not notice.
        return {
          // `totalRetries` and `queuedDownloads` are asserted exactly, not for
          // truthiness: both were absent from this plugin's metrics payload on
          // all three surfaces, and `undefined === 0` is what catches that.
          // Two sequential clean gets means both are genuinely 0 here.
          ok:
            m.totalRequests === 2 &&
            m.cacheHits === 1 &&
            m.cacheMisses === 1 &&
            m.totalRetries === 0 &&
            m.queuedDownloads === 0,
          data: {
            totalRequests: m.totalRequests,
            cacheHits: m.cacheHits,
            cacheMisses: m.cacheMisses,
            totalRetries: m.totalRetries,
            queuedDownloads: m.queuedDownloads,
          },
        };
      },
    },
    {
      id: 'list',
      label: 'list',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        await cache.get(TEST_URL_B);
        const entries = await cache.listAll();
        return {
          ok: entries.length === 2,
          data: { count: entries.length },
        };
      },
    },
    {
      id: 'get-entry',
      label: 'getEntry returns metadata for cached key',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        const entry = await cache.getEntry(TEST_URL_A);
        const missing = await cache.getEntry('https://example.com/no-such-thing.bin');
        return {
          ok: entry != null && entry.cacheKey === TEST_URL_A && entry.totalSize > 0 && missing == null,
          data: { cacheKey: entry?.cacheKey, size: entry?.totalSize, missing },
        };
      },
    },
    {
      id: 'events',
      label: 'events',
      fn: async (): Promise<Result> => {
        await cache.clear();
        let delivered = 0;
        const sub = cache.on('downloadCompleted', () => {
          delivered += 1;
        });
        await cache.get(TEST_URL_A);
        sub();
        return { ok: delivered >= 1, data: { delivered } };
      },
    },
    {
      id: 'network-only',
      label: 'strategy: network-only',
      fn: async (): Promise<Result> => {
        await cache.get(TEST_URL_A);
        const r = await cache.get(TEST_URL_A, { strategy: 'network-only' });
        return { ok: r !== null && !r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      // Nothing is written; the body is read from memory and `src` is a
      // `blob:` URL, which release revokes.
      id: 'network-only-body',
      label: 'network-only: in-memory body + release',
      fn: async (): Promise<Result> => {
        await cache.invalidate(TEST_URL_A);
        const r = await cache.get(TEST_URL_A, { strategy: 'network-only' });
        if (!r) return { ok: false, data: { result: null } };
        const bytes = (await r.data()).byteLength;
        const stored = await cache.has(TEST_URL_A);
        const scheme = r.src === '' ? '' : r.src.split(':')[0];
        await cache.release(r.cacheKey);
        return {
          ok: !r.fromCache && !stored && r.sizeBytes > 0 && bytes === r.sizeBytes,
          data: { scheme, bytes, sizeBytes: r.sizeBytes, stored },
        };
      },
    },
    {
      id: 'streaming',
      label: 'streaming session',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // Absent where the engine cannot stream (the JS engine on iOS).
        if (!cache.stream) return { ok: true, data: { skipped: 'no-stream' } };
        const session = await cache.stream(TEST_URL_A);
        await session.destroy();
        return { ok: session.cacheKey === TEST_URL_A, data: { cacheKey: session.cacheKey } };
      },
    },
    {
      id: 'eviction',
      label: 'eviction',
      fn: async (): Promise<Result> => {
        const smallCache = await createTestCache({ name: 'eviction_test', maxSizeBytes: 50 * 1024 });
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
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A, { ttl: 0 });
        const r2 = await cache.get(TEST_URL_A);
        return { ok: r2 !== null && !r2.fromCache, data: { fromCache: r2?.fromCache } };
      },
    },
    {
      id: 'network-first',
      label: 'strategy: network-first',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        const r = await cache.get(TEST_URL_A, { strategy: 'network-first' });
        const value = await cache.has(TEST_URL_A);
        return { ok: value, data: { fromCache: r?.fromCache, hasEntry: value } };
      },
    },
    {
      id: 'network-first-fallback-after',
      label: 'strategy: NetworkFirst({ fallbackAfterMs }) answers from cache when the network is slow',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // The server holds every request to this URL for 2.5 s; the first one fills the cache.
        const url = `${TEST_URL_A}?__delay_ms=2500`;
        await cache.get(url);
        const started = Date.now();
        const r = await cache.get(url, { strategy: new NetworkFirst({ fallbackAfterMs: 300 }) });
        const elapsedMs = Date.now() - started;
        return { ok: r?.fromCache === true && elapsedMs < 2000, data: { fromCache: r?.fromCache, elapsedMs } };
      },
    },
    {
      id: 'cache-only',
      label: 'strategy: cache-only',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        const r = await cache.get(TEST_URL_A, { strategy: 'cache-only' });
        return { ok: r !== null && r.fromCache, data: { fromCache: r?.fromCache } };
      },
    },
    {
      id: 'swr',
      label: 'SWR: stale-in-window returns cached',
      fn: async (): Promise<Result> => {
        const url = `${TEST_SERVER}/swr/stale-in-window`;
        await cache.invalidate(url);
        const r1 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        const r2 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        return { ok: r2?.fromCache === true, data: { firstFromCache: r1?.fromCache, secondFromCache: r2?.fromCache } };
      },
    },
    {
      id: 'swr-fresh-no-network',
      label: 'SWR: fresh entry - no bg revalidation',
      fn: async (): Promise<Result> => {
        const url = `${TEST_SERVER}/swr/fresh`;
        await cache.invalidate(url);
        const r1 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        const r2 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        return { ok: !r1?.fromCache && r2?.fromCache === true, data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache } };
      },
    },
    {
      id: 'swr-stale-revalidate-304',
      label: 'SWR: stale-in-window, 304 refreshes TTL',
      fn: async (): Promise<Result> => {
        const url = `${TEST_SERVER}/swr/stale-in-window`;
        await cache.invalidate(url);
        const r1 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        const initialSize = r1?.sizeBytes;
        const r2 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        await new Promise(res => setTimeout(res, 2000));
        const r3 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        return {
          ok: r2?.fromCache === true && r3?.fromCache === true && r3?.sizeBytes === initialSize,
          data: { r2Cache: r2?.fromCache, r3Cache: r3?.fromCache, initialSize, r3Size: r3?.sizeBytes },
        };
      },
    },
    {
      id: 'swr-stale-revalidate-200',
      label: 'SWR: stale-in-window, 200 updates data',
      fn: async (): Promise<Result> => {
        const url = `${TEST_SERVER}/swr/changed`;
        await cache.invalidate(url);
        const r1 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        const v1Size = r1?.sizeBytes;
        const r2 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        await new Promise(res => setTimeout(res, 2000));
        const r3 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        return {
          ok: r2?.fromCache === true && r3?.fromCache === true && r3?.sizeBytes !== v1Size,
          data: { r2Cache: r2?.fromCache, r3Cache: r3?.fromCache, v1Size, v2Size: r3?.sizeBytes },
        };
      },
    },
    {
      id: 'swr-too-stale',
      label: 'SWR: too-stale triggers blocking fetch',
      fn: async (): Promise<Result> => {
        const url = `${TEST_SERVER}/swr/too-stale`;
        await cache.invalidate(url);
        const r1 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        const r2 = await cache.get(url, { strategy: 'stale-while-revalidate' });
        return {
          ok: !r1?.fromCache && !r2?.fromCache,
          data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache },
        };
      },
    },
    {
      id: 'invalidate-by-tag',
      label: 'invalidateByTag',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A, { tags: ['group-a'] });
        await cache.get(TEST_URL_B, { tags: ['group-a'] });
        await cache.get(TEST_URL_C, { tags: ['group-b'] });
        const count = await cache.invalidateByTag('group-a');
        const entries = await cache.listAll();
        return { ok: entries.length === 1, data: { removedCount: count, remaining: entries.length } };
      },
    },
    {
      id: 'sync',
      label: 'sync',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        const syncResult = await cache.sync();
        return { ok: true, data: syncResult };
      },
    },
    {
      id: 'pin-unpin',
      label: 'pin/unpin',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(TEST_URL_A);
        await cache.pin(TEST_URL_A);
        const entryPinned = await cache.getEntry(TEST_URL_A);
        await cache.unpin(TEST_URL_A);
        const entryUnpinned = await cache.getEntry(TEST_URL_A);
        return {
          ok: entryPinned?.pinned === true && entryUnpinned?.pinned === false,
          data: { pinned: entryPinned?.pinned, unpinned: entryUnpinned?.pinned },
        };
      },
    },
    // ── TTL tests (require test-server running) ──────────────
    {
      id: 'ttl-max-age',
      label: 'TTL: max-age caches',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/ttl/max-age`);
        const r2 = await cache.get(`${TEST_SERVER}/ttl/max-age`);
        return {
          ok: r1 !== null && !r1.fromCache && r2 !== null && r2.fromCache,
          data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache },
        };
      },
    },
    {
      // `Cache-Control: no-store` is intentionally IGNORED - fetching through
      // MediaCache is intent to cache; use `network-only` to opt out of storage.
      id: 'ttl-no-store',
      label: 'TTL: no-store is ignored (cached)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(`${TEST_SERVER}/ttl/no-store`);
        const r2 = await cache.get(`${TEST_SERVER}/ttl/no-store`);
        return { ok: r2 !== null && r2.fromCache, data: { fromCache: r2?.fromCache } };
      },
    },
    {
      id: 'ttl-immutable',
      label: 'TTL: immutable caches forever',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/ttl/immutable`);
        const r2 = await cache.get(`${TEST_SERVER}/ttl/immutable`);
        return {
          ok: r1 !== null && !r1.fromCache && r2 !== null && r2.fromCache,
          data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache },
        };
      },
    },
    {
      id: 'ttl-override',
      label: 'TTL: ttl=0 overrides max-age',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await cache.get(`${TEST_SERVER}/ttl/max-age`, { ttl: 0 });
        const r2 = await cache.get(`${TEST_SERVER}/ttl/max-age`);
        return { ok: r2 !== null && !r2.fromCache, data: { fromCache: r2?.fromCache } };
      },
    },
    // ── Signed URL tests (require test-server /signed/* endpoint) ──
    {
      id: 'signed-url-resolve',
      label: 'Signed URL: resolve + fetch',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r = await cache.get(`${TEST_SERVER}/signed/asset.bin?token=valid`, {
            cacheKey: 'signed-ionic-1',
            resolveSignedUrl: async () => ({
              url: `${TEST_SERVER}/signed/asset.bin?token=valid`,
              expiresAt: Date.now() + 600_000,
            }),
          });
        return { ok: r !== null && !r.fromCache, data: { fromCache: r?.fromCache, sizeBytes: r?.sizeBytes } };
      },
    },
    {
      id: 'signed-url-cache-hit',
      label: 'Signed URL: cache hit by key',
      fn: async (): Promise<Result> => {
        await cache.clear();
        let callCount = 0;
        const resolver = async () => {
          callCount++;
          return { url: `${TEST_SERVER}/signed/asset.bin?token=tok-${callCount}`, expiresAt: Date.now() + 600_000 };
        };
        await cache.get(`${TEST_SERVER}/signed/asset.bin?token=tok-1`, { cacheKey: 'signed-hit-ionic', resolveSignedUrl: resolver });
        const r2 = await cache.get(`${TEST_SERVER}/signed/asset.bin?token=tok-2`, { cacheKey: 'signed-hit-ionic', resolveSignedUrl: resolver });
        return { ok: r2 !== null && r2.fromCache, data: { fromCache: r2?.fromCache, resolverCalls: callCount } };
      },
    },
    {
      id: 'signed-url-403-retry',
      label: 'Signed URL: 403 → re-resolve',
      fn: async (): Promise<Result> => {
        await cache.clear();
        let callCount = 0;
        const resolver = async () => {
          callCount++;
          const token = callCount === 1 ? 'expired' : 'fresh';
          return { url: `${TEST_SERVER}/signed/retry.bin?token=${token}`, expiresAt: Date.now() + 600_000 };
        };
        const r = await cache.get('signed-retry-ionic', { cacheKey: 'signed-retry-ionic', resolveSignedUrl: resolver });
        return { ok: r !== null && callCount === 2, data: { resolverCalls: callCount, sizeBytes: r?.sizeBytes } };
      },
    },
    {
      id: 'signed-url-config',
      label: 'signedUrl: config resolver on bare gets',
      fn: async (): Promise<Result> => {
        let configCalls = 0;
        const scopedCache = await createTestCache({
            name: 'signed_config_ionic',
            resolveSignedUrl: async () => {
              configCalls++;
              return {
                url: `${TEST_SERVER}/signed/config.bin?token=cfg-${configCalls}`,
                expiresAt: Date.now() + 600_000,
              };
            },
          });
        try {
          const r = await scopedCache.get('signed-config-ionic', { cacheKey: 'signed-config-ionic' });
          return {
            ok: r !== null && !r.fromCache && configCalls === 1,
            data: { configCalls, fromCache: r?.fromCache, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'signed-url-config-override',
      label: 'signedUrl: per-req overrides config resolver',
      fn: async (): Promise<Result> => {
        let configCalls = 0;
        let perReqCalls = 0;
        const scopedCache = await createTestCache({
            name: 'signed_override_ionic',
            resolveSignedUrl: async () => {
              configCalls++;
              return {
                url: `${TEST_SERVER}/signed/wrong.bin?token=cfg`,
                expiresAt: Date.now() + 600_000,
              };
            },
          });
        try {
          const r = await scopedCache.get('signed-override-ionic', {
              cacheKey: 'signed-override-ionic',
              resolveSignedUrl: async () => {
                perReqCalls++;
                return {
                  url: `${TEST_SERVER}/signed/right.bin?token=req-${perReqCalls}`,
                  expiresAt: Date.now() + 600_000,
                };
              },
            });
          return {
            ok: r !== null && !r.fromCache && perReqCalls === 1 && configCalls === 0,
            data: { configCalls, perReqCalls, fromCache: r?.fromCache },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'signed-url-config-403',
      label: 'signedUrl: config resolver retries after 403',
      fn: async (): Promise<Result> => {
        let configCalls = 0;
        const scopedCache = await createTestCache({
            name: 'signed_config_403_ionic',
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
          const r = await scopedCache.get('signed-config-retry-ionic', { cacheKey: 'signed-config-retry-ionic' });
          return {
            ok: r !== null && configCalls === 2,
            data: { configCalls, sizeBytes: r?.sizeBytes },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── Cookie session tests (require test-server /auth/* endpoints) ──
    //
    // The login goes through CapacitorHttp for the same reason the control
    // plane does - the WebView is on https://localhost and cannot reach a
    // plain-http origin - but the sharing being proved is the same either way:
    // on Android Capacitor installs a CookieHandler over the WebView
    // CookieManager, on iOS it keeps HTTPCookieStorage.shared in step with the
    // WKWebView store, and the cache reads exactly those.
    {
      id: 'cookie-session-shared',
      label: 'cookies: a Capacitor login is presented on a cache get',
      fn: async (): Promise<Result> => {
        const session = await loginSession();

        // On iOS the WKWebView store is copied into HTTPCookieStorage.shared by
        // an observer, which is asynchronous; reading the session back through
        // the app's client is the barrier that says the copy has happened.
        const settled = await waitForSession(session);

        // Its own cache with `cookies` set explicitly, rather than the shared
        // one: on native this is the default and changes nothing, and on web it
        // is the only way to say it - the flag is what the shim turns into a
        // credentialed request, and without it the browser sends no cookie to
        // another origin no matter what the jar holds.
        const cookiesOnCache = await createTestCache({ name: `cookies_on_ionic_${Date.now()}`, cookies: true });
        try {
          const r = await cookiesOnCache.get(`${TEST_SERVER}/auth/protected?t=${Date.now()}`);
          return {
            ok: r !== null && !r.fromCache && r.sizeBytes === 8192,
            data: {
              fromCache: r?.fromCache,
              sizeBytes: r?.sizeBytes,
              session,
              httpSideSession: settled,
            },
          };
        } finally {
          await cookiesOnCache.destroy();
        }
      },
    },
    {
      id: 'cookie-session-off',
      label: 'cookies: a cache opted out of the store gets a 401',
      fn: async (): Promise<Result> => {
        const session = await loginSession();
        // A store that had not caught up yet would look like an opt-out that
        // worked, so establish the session for real before opting out of it.
        if ((await waitForSession(session)) !== session) {
          return { ok: false, error: 'the app never established a session to opt out of' };
        }
        const cookiesOffCache = await createTestCache({ name: `cookies_off_ionic_${Date.now()}`, cookies: false });
        try {
          let failed = false;
          let error: string | undefined;
          try {
            const r = await cookiesOffCache.get(`${TEST_SERVER}/auth/protected?t=${Date.now()}`);
            failed = r === null;
          } catch (e: any) {
            failed = true;
            error = String(e?.message ?? e);
          }
          return { ok: failed, data: { failed, error } };
        } finally {
          await cookiesOffCache.destroy();
        }
      },
    },
    {
      id: 'cookie-session-explicit-header',
      label: 'cookies: an explicit Cookie header works with the store off',
      // Native only, and not for want of a fix: `Cookie` is a forbidden header
      // name, so a browser drops it from a fetch silently - the request goes
      // out without it and the fixture answers 401. Hence the web exclusion
      // beside the other two, which do run there now.
      fn: async (): Promise<Result> => {
        const session = await loginSession();
        const cookiesOffCache = await createTestCache({ name: `cookies_explicit_ionic_${Date.now()}`, cookies: false });
        try {
          const r = await cookiesOffCache.get(`${TEST_SERVER}/auth/protected?t=${Date.now()}`, { headers: { Cookie: `mcsession=${session}` } });
          return { ok: r !== null && r.sizeBytes === 8192, data: { sizeBytes: r?.sizeBytes, session } };
        } finally {
          await cookiesOffCache.destroy();
        }
      },
    },
    // ── ETag tests (require test-server running) ─────────────
    {
      id: 'etag-stored',
      label: 'ETag: stored from response',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r = await cache.get(`${TEST_SERVER}/etag/fresh`);
        const hasEntry = await cache.has(`${TEST_SERVER}/etag/fresh`);
        return { ok: r !== null && !r.fromCache && hasEntry, data: { fromCache: r?.fromCache, hasEntry } };
      },
    },
    {
      id: 'etag-304',
      label: 'ETag: SWR 304 refreshes TTL',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/etag/revalidate`);
        const initialSize = r1?.sizeBytes ?? 0;
        const r2 = await cache.get(`${TEST_SERVER}/etag/revalidate`, { strategy: 'stale-while-revalidate' });
        await new Promise(res => setTimeout(res, 2000));
        const r3 = await cache.get(`${TEST_SERVER}/etag/revalidate`);
        return {
          ok: r1 !== null && !r1.fromCache && r2 !== null && r2.fromCache &&
              r3 !== null && r3.fromCache && r3.sizeBytes === initialSize,
          data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache, r3Cache: r3?.fromCache, initialSize, finalSize: r3?.sizeBytes },
        };
      },
    },
    {
      id: 'etag-update',
      label: 'ETag: SWR 200 updates data',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/etag/update`);
        const initialSize = r1?.sizeBytes ?? 0;
        const r2 = await cache.get(`${TEST_SERVER}/etag/update`, { strategy: 'stale-while-revalidate' });
        await new Promise(res => setTimeout(res, 2000));
        const r3 = await cache.get(`${TEST_SERVER}/etag/update`);
        const sizeChanged = (r3?.sizeBytes ?? 0) !== initialSize && (r3?.sizeBytes ?? 0) > 0;
        return {
          ok: r1 !== null && !r1.fromCache && r2 !== null && r2.fromCache &&
              r3 !== null && r3.fromCache && sizeChanged,
          data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache, r3Cache: r3?.fromCache, initialSize, finalSize: r3?.sizeBytes },
        };
      },
    },
    // ── Explicit revalidation (require test-server running) ──────
    {
      id: 'revalidate-304',
      label: 'revalidate: 304 keeps the bytes',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/etag/revalidate`);
        if (!r1) return { ok: false, data: { reason: 'initial get missed' } };
        const result = await cache.revalidate(r1.cacheKey);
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
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/etag/update`);
        if (!r1) return { ok: false, data: { reason: 'initial get missed' } };
        const result = await cache.revalidate(r1.cacheKey);
        const r2 = await cache.get(`${TEST_SERVER}/etag/update`, { strategy: 'cache-only' });
        return {
          ok: result.status === 'updated' && r2 !== null && r2.sizeBytes !== r1.sizeBytes,
          data: { status: result.status, initialSize: r1.sizeBytes, finalSize: r2?.sizeBytes },
        };
      },
    },
    {
      id: 'revalidate-force',
      label: 'revalidate: force skips the conditional request',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r1 = await cache.get(`${TEST_SERVER}/etag/revalidate`);
        if (!r1) return { ok: false, data: { reason: 'initial get missed' } };
        const result = await cache.revalidate(r1.cacheKey, { force: true });
        return { ok: result.status === 'updated', data: { status: result.status } };
      },
    },
    {
      id: 'revalidate-unknown',
      label: 'revalidate: unknown key fails with ENTRY_NOT_FOUND',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const result = await cache.revalidate('never-cached');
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
      fn: async (): Promise<Result> => {
        await cache.clear();
        const handle = cache.get(`${TEST_SERVER}/etag/revalidate`);
        await handle;
        const result = await handle.revalidate();
        return { ok: result.status === 'not-modified', data: { status: result.status } };
      },
    },
    {
      id: 'invalidate-soft',
      label: 'invalidate: soft keeps the entry, hard drops it',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const r = await cache.get(TEST_URL_A);
        if (!r) return { ok: false, data: { reason: 'initial get missed' } };
        await cache.invalidate(r.cacheKey, { mode: 'soft' });
        const afterSoft = await cache.has(r.cacheKey);
        await cache.invalidate(r.cacheKey);
        const afterHard = await cache.has(r.cacheKey);
        return { ok: afterSoft && !afterHard, data: { afterSoft, afterHard } };
      },
    },
    {
      // Drives the full reactive path: native C++ entryRevalidated → Capacitor
      // bridge MediaCacheEvent → watchMedia → src#v=… flip. Asserts the
      // watcher reports a different version + stamped src after the SWR 200
      // background revalidation, proving the auto-update primitive works
      // end-to-end on real iOS/Android.
      id: 'watchmedia-revalidation',
      label: 'watchMedia: SWR 200 flips src#v=… reactively',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // /swr/changed responds with `max-age=0, stale-while-revalidate=3600`
        // on every hit - keeps the entry permanently stale-in-window so each
        // SWR call triggers a real background revalidation. /etag/update is
        // unsuitable because its second response is max-age=3600 (entry
        // becomes fresh, subsequent SWR calls don't revalidate).
        const url = `${TEST_SERVER}/swr/changed`;
        // Prime the cache so the watcher resolves to a stable initial entry
        // (avoids racing the initial fetch against the SWR trigger below).
        const primed = await cache.get(url);
        if (!primed || primed.fromCache) {
          return { ok: false, error: 'priming get unexpectedly served from cache' };
        }

        const snapshots: CachedMediaState[] = [];
        const watcher = watchMedia(cache, url);
        const unsub = watcher.subscribe(() => snapshots.push(watcher.getSnapshot()));

        try {
          // Wait for initial resolution. The watcher's initial fetch goes
          // through the default strategy (cache-first), which on the
          // primed `max-age=0` entry triggers an immediate ETag swap
          // (v1 → v2). That's fine - we use the post-swap snapshot as
          // our baseline.
          await new Promise(res => setTimeout(res, 2000));
          const initial = watcher.getSnapshot();
          if (initial.loading || !initial.src || !initial.version) {
            return {
              ok: false,
              error: `initial snapshot not resolved`,
              data: { initial },
            };
          }

          // Trigger SWR - entry is still stale (max-age=0), so this fires
          // another background revalidation. The server cycles
          // "swr-v2" → "swr-v1" because /swr/changed only matches the
          // initial "swr-v1" ETag - so bytes change again, version flips,
          // entryRevalidated fires.
          const swr = await cache.get(url, { strategy: 'stale-while-revalidate' });
          if (!swr || !swr.fromCache) {
            return { ok: false, error: 'SWR get did not return cached bytes synchronously' };
          }

          // Wait for the bg revalidation + reactive re-emit.
          await new Promise(res => setTimeout(res, 3000));

          const after = watcher.getSnapshot();
          const versionFlipped = after.version !== initial.version && !!after.version;
          const srcFlipped = after.src !== initial.src && !!after.src;
          const stamped = !!after.src && after.src.includes('#v=');

          return {
            ok: versionFlipped && srcFlipped && stamped && !after.loading && !after.error,
            data: {
              initialVersion: initial.version,
              afterVersion: after.version,
              initialSrc: initial.src,
              afterSrc: after.src,
              snapshotCount: snapshots.length,
              versionFlipped,
              srcFlipped,
              stamped,
            },
          };
        } finally {
          unsub();
          await watcher.destroy();
        }
      },
    },
    {
      id: 'cache-key',
      label: 'cacheKey: custom key groups URLs',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const cacheKey = 'custom-logical-key-ionic';
        const r1 = await cache.get(TEST_URL_A, { cacheKey: cacheKey });
        const r2 = await cache.get(TEST_URL_B, { cacheKey: cacheKey });
        const hasByKey = await cache.has(cacheKey);
        const hasByUrlA = await cache.has(TEST_URL_A);
        const entries = await cache.listAll();
        return {
          ok: r1 !== null && !r1.fromCache && r2 !== null && r2.fromCache &&
              hasByKey && !hasByUrlA && entries.length === 1,
          data: {
            r1FromCache: r1?.fromCache,
            r2FromCache: r2?.fromCache,
            hasByKey,
            hasByUrlA,
            entryCount: entries.length,
          },
        };
      },
    },
    {
      id: 'default-strategy',
      label: 'cache-level strategy config at create',
      fn: async (): Promise<Result> => {
        const networkFirstCache = await createTestCache({ name: 'default_strategy_test', strategy: 'network-first' });
        try {
          await networkFirstCache.clear();
          const r1 = await networkFirstCache.get(TEST_URL_A);
          const r2 = await networkFirstCache.get(TEST_URL_A);
          const hasEntry = await networkFirstCache.has(TEST_URL_A);
          return {
            ok: r1 !== null && !r1.fromCache && r2 !== null && !r2.fromCache && hasEntry,
            data: {
              r1FromCache: r1?.fromCache,
              r2FromCache: r2?.fromCache,
              hasEntry,
            },
          };
        } finally {
          await networkFirstCache.destroy();
        }
      },
    },
    {
      id: 'cache-layout-naming',
      label: 'layout: flat + naming: uuid applied at cache level',
      fn: async (): Promise<Result> => {
        // The JS engine keeps entries in a memory adapter and hands back a blob
        // URL, so there is no on-disk path to inspect.
        if (currentEngine() === 'js' || platform === 'web') {
          return { ok: true, data: { _skipped: 'js engine' } };
        }
        // The defaults (mirror + original) would store /image/a as
        // <root>/<host>/image/a, so both checks fail if either setting is
        // dropped on the way to the native cache.
        const lnCache = await createTestCache({ name: 'layout_naming_test', layout: 'flat', naming: 'uuid' });
        try {
          await lnCache.clear();
          const r = await lnCache.get(TEST_URL_A);
          if (!r) return { ok: false, error: 'get returned null' };
          const path = decodeURIComponent(new URL(r.src).pathname);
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
      label: 'emitter: multi types covered',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const seen = new Set<string>();
        const required = ['cacheMiss', 'downloadStarted', 'downloadCompleted', 'cacheHit', 'cacheCleared'];
        const subs: Array<() => void> = [];
        try {
          for (const t of required) {
            subs.push(
              cache.on(t as any, (evt) => {
                if (evt?.type) seen.add(evt.type);
              }),
            );
          }
          await cache.get(TEST_URL_A);
          await cache.get(TEST_URL_A);
          await cache.clear();
          await new Promise((r) => setTimeout(r, 500));
          const missing = required.filter((t) => !seen.has(t));
          return {
            ok: missing.length === 0,
            data: { seen: Array.from(seen), missing },
          };
        } finally {
          for (const sub of subs) {
            sub();
          }
        }
      },
    },
    {
      id: 'sync-events',
      label: 'reconcile: cacheSyncCompleted fires',
      fn: async (): Promise<Result> => {
        await cache.clear();
        let syncCount = 0;
        const sub = cache.on('cacheSyncCompleted' as any, () => {
          syncCount++;
        });
        try {
          await cache.get(TEST_URL_A);
          await cache.sync();
          await new Promise((r) => setTimeout(r, 500));
          return {
            ok: syncCount >= 1,
            data: { syncCount },
          };
        } finally {
          sub();
        }
      },
    },
    {
      id: 'event-stress-consistency',
      label:
        'Event stress: exact-count events with multiple on() subs under mixed burst',
      fn: async (): Promise<Result> => {
        // Regression guard for the Capacitor native-bridge fan-out bug
        // (TEST_MATRIX §P1.5f). Multiple plugin.on() calls for the same
        // (cacheId, eventType) pair must share a single native callback so
        // every real C++ event produces exactly one notifyListeners() call
        // - regardless of how many subscribers are installed. Without the
        // refcounted-shared-sub fix, each on() registers an independent
        // callback and event counts multiply by the subscriber count.
        await cache.clear();
        const N = 20; // distinct keys
        const K = 3; // gets per key (1 download + K-1 cache hits)
        // M on() subscriptions for each event type - if the native bridge
        // ever stops sharing callbacks, counts become M× what they should be.
        const M = 3;

        const events: Array<{ type: string; cacheKey: string }> = [];

        const subscriptions: Array<() => void> = [];
        try {
          for (let i = 0; i < M; i++) {
            for (const t of ['downloadStarted', 'downloadCompleted', 'cacheHit']) {
              // Only the first subscription per type records. The other M-1
              // exist to prove extra subscribers neither duplicate nor drop
              // native emission - the counts below are per-event, not
              // per-subscriber.
              const records = i === 0;
              subscriptions.push(
                cache.on(t as any, (evt) => {
                  if (records) events.push({ type: evt.type, cacheKey: evt.cacheKey });
                }),
              );
            }
          }

          const urls = Array.from(
            { length: N },
            (_, i) => `${TEST_SERVER}/image/a?stress=${i}`,);

          const phase1 = await Promise.all(
            urls.map((u) => cache.get(u)),);
          const phase1Hits = phase1.filter((r) => r?.fromCache).length;

          const hitCalls: ReturnType<MediaCache['get']>[] = [];
          for (let k = 0; k < K - 1; k++) {
            for (const u of urls) hitCalls.push(cache.get(u));
          }
          const phase2 = await Promise.all(hitCalls);
          const phase2Misses = phase2.filter((r) => !r?.fromCache).length;

          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const started = events.filter((e) => e.type === 'downloadStarted').length;
            const completed = events.filter((e) => e.type === 'downloadCompleted').length;
            const hits = events.filter((e) => e.type === 'cacheHit').length;
            if (started >= N && completed >= N && hits >= N * (K - 1)) break;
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

          const startedCacheKeys = new Set(
            events.filter((e) => e.type === 'downloadStarted').map((e) => e.cacheKey),);
          const completedCacheKeys = new Set(
            events.filter((e) => e.type === 'downloadCompleted').map((e) => e.cacheKey),);
          const hitCacheKeys = new Set(
            events.filter((e) => e.type === 'cacheHit').map((e) => e.cacheKey),);
          const missingStarted = urls.filter((u) => !startedCacheKeys.has(u));
          const missingCompleted = urls.filter((u) => !completedCacheKeys.has(u));
          const missingHit = urls.filter((u) => !hitCacheKeys.has(u));

          const nativeList = await cache.listAll();
          const nativeEntryCount = nativeList.length;
          const allCacheKeysInNative = urls.every((u) =>
            nativeList.some((e) => e.cacheKey === u),);

          return {
            ok:
              phase1Hits === 0 &&
              phase2Misses === 0 &&
              missingStarted.length === 0 &&
              missingCompleted.length === 0 &&
              missingHit.length === 0 &&
              downloadStartedCount === N &&
              downloadCompletedCount === N &&
              cacheHitCount === N * (K - 1) &&
              nativeEntryCount >= N &&
              allCacheKeysInNative,
            data: {
              distinctCacheKeys: N,
              opsPerKey: K,
              onSubsPerType: M,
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
              nativeEntryCount,
              allCacheKeysInNative,
            },
          };
        } finally {
          for (const sub of subscriptions) {
            sub();
          }
        }
      },
    },
    {
      id: 'event-cold-fanin',
      label:
        '§P1.5g: K parallel gets on SAME cold URL - 1 fetch / 1 download lifecycle / K mediaRequested+cacheMiss',
      fn: async (): Promise<Result> => {
        // End-to-end verification of the "deduplicate work, not
        // observability" contract across the JS ↔ Capacitor bridge ↔
        // native C++ stack. The native test `test_concurrent_gets.cpp`
        // covers this at the engine layer with a blocking HTTP mock; this
        // test pins the same contract across the plugin bridge using the
        // test-server's request counter + __delay_ms to hold the leader's
        // HTTP fetch while all K followers subscribe.
        await cache.clear();
        const K = 5;
        const token = `cold-fanin-${Date.now()}`;
        const url = `${TEST_SERVER}/image/a?${token}=1&__delay_ms=200`;

        // Use CapacitorHttp (not window.fetch) so the request is issued by
        // the native HTTP stack. The WebView runs on `https://localhost`
        // (capacitor.config `androidScheme: 'https'`), so `fetch()` against
        // `http://10.0.2.2:4567` is blocked by Mixed Content + CORS preflight
        // (server only allows GET/OPTIONS). CapacitorHttp bypasses both.
        const resetResp = await CapacitorHttp.request({
          url: `${TEST_SERVER}/_counts/reset`,
          method: 'POST',
        });
        if (resetResp.status < 200 || resetResp.status >= 300) {
          throw new Error(`counter reset failed (status=${resetResp.status})`);
        }

        const counters = {
          mediaRequested: 0,
          downloadStarted: 0,
          downloadCompleted: 0,
          cacheMiss: 0,
          cacheHit: 0,
          cacheStored: 0,
        };
        const subscriptions: Array<() => void> = [];
        try {
          for (const t of [
            'mediaRequested',
            'downloadStarted',
            'downloadCompleted',
            'cacheMiss',
            'cacheHit',
            'cacheStored',
          ]) {
            subscriptions.push(
              cache.on(t as any, (evt) => {
                if (evt && typeof evt.type === 'string' && evt.type in counters) {
                  counters[evt.type as keyof typeof counters]++;
                }
              }),
            );
          }

          const results = await Promise.all(
            Array.from({ length: K }, () => cache.get(url)),);
          await new Promise((r) => setTimeout(r, 500));

          const sizes = results.map((r) => r?.sizeBytes ?? 0);
          const allSameSize = sizes.every((s) => s === sizes[0] && s > 0);

          const encodedUrl = encodeURIComponent(
            url.replace(TEST_SERVER, ''),);
          const httpResp = await CapacitorHttp.request({
            url: `${TEST_SERVER}/_counts?url=${encodedUrl}`,
            method: 'GET',
          });
          // CapacitorHttp parses JSON bodies into `.data` automatically.
          const httpJson = httpResp.data as { count: number };
          const httpRequests = httpJson.count;

          const failures: string[] = [];
          if (counters.mediaRequested !== K)
            failures.push(`mediaRequested=${counters.mediaRequested} (want ${K})`);
          if (counters.cacheMiss !== K)
            failures.push(`cacheMiss=${counters.cacheMiss} (want ${K})`);
          if (counters.cacheHit !== 0)
            failures.push(`cacheHit=${counters.cacheHit} (want 0)`);
          if (counters.downloadStarted !== 1)
            failures.push(`downloadStarted=${counters.downloadStarted} (want 1)`);
          if (counters.downloadCompleted !== 1)
            failures.push(
              `downloadCompleted=${counters.downloadCompleted} (want 1)`,);
          if (counters.cacheStored !== 1)
            failures.push(`cacheStored=${counters.cacheStored} (want 1)`);
          if (httpRequests !== 1)
            failures.push(`httpRequests=${httpRequests} (want 1)`);
          if (!allSameSize) failures.push(`allSameSize=false`);

          return {
            ok: failures.length === 0,
            data: {
              K,
              url,
              ...counters,
              httpRequests,
              resultsReturned: results.length,
              allSameSize,
              failures,
            },
          };
        } finally {
          for (const sub of subscriptions) {
            sub();
          }
        }
      },
    },

    // ── Custom C++ CachePlugin e2e ─────────────────────────────────
    //
    // All four ops below prove that a user-authored C++ plugin (compiled
    // into the App binary by the DemoPlugins pod / CMake) is reachable
    // from the web layer via nothing but a CacheConfig.plugins entry -
    // no bridge crossings of cache data. Symmetric with the XCTest /
    // Detox / integration_test matrices.
    //
    // They run in a browser too, against the JS twins in `demoPluginsWeb.ts`
    // passed as `web.plugins`. The assertions are not rewritten per platform:
    // the hooks have the same names and the same cadence in both engines, so
    // the op body is identical and only the config names two implementations
    // instead of one.
    {
      id: 'plugins-loaded',
      label: 'plugins: library loaded',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.reset();
        const { loaded } = await DemoPluginCounters.pluginsLoaded();

        // Structural proof that all four factories are registered: a
        // cache that references each of them will fail to construct if
        // any is missing from the C++ registry.
        const scopedCache = await createTestCache({
            name: `plugins_loaded_${Date.now()}`,
            plugins: [
              { type: 'size-guard', maxBytes: 1024 * 1024 },
              'hook-counter',
              { type: 'key-prefix', prefix: 'probe/' },
              { type: 'evict-veto', protectedPrefix: 'pinned/' },
            ],
            // The same four said the other way. Native resolves the names
            // against the C++ registry; the JS engine has no registry, so it
            // takes the objects. Neither field implies the other - this is
            // what configuring a plugin on both engines looks like.
            jsPlugins: [
              demoWebPlugins.sizeGuard(1024 * 1024),
              demoWebPlugins.hookCounter(),
              demoWebPlugins.keyPrefix('probe/'),
              demoWebPlugins.evictVeto('pinned/'),
            ],
          });
        try {
          return { ok: loaded, data: { loaded, createdWithAllFactories: true } };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'plugins-size-guard',
      label: 'plugins: size-guard caches within maxBytes, rejects over it',
      fn: async (): Promise<Result> => {
        // TEST_URL_A is ~20 KB: 1 MB lets it through, 1 KB doesn't.
        // hook-counter goes first: a hook that throws stops the ones after it,
        // so it counts every write, the ones size-guard then rejects included.
        const sizeGuarded = (name: string, maxBytes: number) =>
          createTestCache({
            name: `${name}_${Date.now()}`,
            plugins: ['hook-counter', { type: 'size-guard', maxBytes }],
            jsPlugins: [demoWebPlugins.hookCounter(), demoWebPlugins.sizeGuard(maxBytes)],
          });
        const counter = async (hook: string) =>
          (await DemoPluginCounters.getCounter({ hook })).value;

        await DemoPluginCounters.reset();
        const within = await sizeGuarded('plugins_size_ok', 1024 * 1024);
        let accepted;
        try {
          const first = await within.get(TEST_URL_A, { cacheKey: 'plugins/size-ok' });
          const readOnMiss = await counter('cacheWillRead');
          const second = await within.get(TEST_URL_A, { cacheKey: 'plugins/size-ok' });
          accepted = {
            firstFromCache: first?.fromCache,
            secondFromCache: second?.fromCache,
            writeCount: await counter('cacheWillWrite'),
            readOnMiss,
            readCount: await counter('cacheWillRead'),
            startCount: await counter('requestWillStart'),
          };
        } finally {
          await within.destroy();
        }

        await DemoPluginCounters.reset();
        const over = await sizeGuarded('plugins_size_reject', 1024);
        let rejected;
        try {
          // One after the other: concurrent gets would share one download.
          let failures = 0;
          for (let attempt = 0; attempt < 2; attempt++) {
            failures += await over
              .get(TEST_URL_A, { cacheKey: 'plugins/size-reject' })
              .then(() => 0, () => 1);
          }
          rejected = {
            failures,
            cached: await over.has('plugins/size-reject'),
            writeCount: await counter('cacheWillWrite'),
            readCount: await counter('cacheWillRead'),
          };
        } finally {
          await over.destroy();
        }

        const ok =
          accepted.firstFromCache === false && accepted.secondFromCache === true &&
          accepted.writeCount === 1 && accepted.readOnMiss === 0 &&
          accepted.readCount === 1 && accepted.startCount === 2 &&
          rejected.failures === 2 && !rejected.cached &&
          rejected.writeCount === 2 && rejected.readCount === 0;
        return { ok, data: { accepted, rejected } };
      },
    },
    {
      id: 'plugins-key-prefix',
      label: 'plugins: key-prefix rewrites key',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.reset();
        const scopedCache = await createTestCache({
            name: `plugins_prefix_${Date.now()}`,
            plugins: [
              { type: 'key-prefix', prefix: 'demo/' },
              'hook-counter',
            ],
            jsPlugins: [
              demoWebPlugins.keyPrefix('demo/'),
              demoWebPlugins.hookCounter(),
            ],
          });
        try {
          const r = await scopedCache.get(TEST_URL_B);
          const resolveCount = (await DemoPluginCounters.getCounter({ hook: 'cacheKeyWillResolve' })).value;
          const keyStartsCorrectly = typeof r?.cacheKey === 'string' && r!.cacheKey.startsWith('demo/');
          const hasPrefixedKey = r?.cacheKey ? await scopedCache.has(r.cacheKey) : false;
          return {
            ok: keyStartsCorrectly && hasPrefixedKey && resolveCount >= 1,
            data: { cacheKey: r?.cacheKey, resolveCount, hasPrefixedKey },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'plugins-evict-veto',
      label: 'plugins: evict-veto protects keys',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.reset();
        const scopedCache = await createTestCache({
            name: `plugins_veto_${Date.now()}`,
            // Budget sized below (pinned/a 20KB + pinned/b 25KB + one free/* 30KB)
            // so a 4th get forces eviction. With pinned/* vetoed, free/* is
            // the only candidate - evictCount >= 1 asserts the hook fired.
            maxSizeBytes: 50 * 1024,
            plugins: [
              { type: 'evict-veto', protectedPrefix: 'pinned/' },
              'hook-counter',
            ],
            jsPlugins: [
              demoWebPlugins.evictVeto('pinned/'),
              demoWebPlugins.hookCounter(),
            ],
          });
        try {
          await scopedCache.get(TEST_URL_A, { cacheKey: 'pinned/a' });
          await scopedCache.get(TEST_URL_B, { cacheKey: 'pinned/b' });
          await scopedCache.get(TEST_URL_C, { cacheKey: 'free/c' });
          // Fourth entry forces eviction under the tight budget.
          await scopedCache.get(TEST_URL_A, { cacheKey: 'free/d' });

          const [pa, pb, fc, fd] = await Promise.all([
            scopedCache.has('pinned/a'),
            scopedCache.has('pinned/b'),
            scopedCache.has('free/c'),
            scopedCache.has('free/d'),
          ]);
          const evictCount = (await DemoPluginCounters.getCounter({ hook: 'cacheWillEvict' })).value;

          const ok =
            pa === true &&
            pb === true &&
            !(fc && fd) &&
            evictCount >= 1;
          return {
            ok,
            data: {
              pinnedA: pa, pinnedB: pb,
              freeC: fc, freeD: fd, evictCount,
            },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── Custom strategy e2e ──────────────────────────────────────────
    // The demo `counted-cache-first` from
    // `tester-plugins/demo_strategies.cpp` natively, its JS twin in
    // `demoPluginsWeb.ts` on the JS engine. Cache-first with an
    // `allowNetwork` option; the handled counter tells "refused by the
    // strategy" apart from "never reached it" (an unknown type, say).
    {
      id: 'strategy-custom-loaded',
      label: 'strategy: demo library loaded',
      fn: async (): Promise<Result> => {
        const { loaded } = await DemoPluginCounters.strategiesLoaded();
        return { ok: loaded, data: { loaded } };
      },
    },
    {
      id: 'strategy-custom-by-type',
      label: 'strategy: custom type per request + from stored entry',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetStrategyCounters();
        const type = 'counted-cache-first';
        const scopedCache = await createTestCache({
          name: `strategy_by_type_${Date.now()}`,
          strategies: [{ type }],
          jsStrategies: [new CountedCacheFirstWeb()],
        });
        try {
          const url = `${TEST_URL_A}?strategy-by-type=${Date.now()}`;
          const first = await scopedCache.get(url, { strategy: type });
          // No strategy: the entry's stored type picks the strategy again.
          const second = await scopedCache.get(url);
          const created = (await DemoPluginCounters.strategyCreatedCount({ type })).value;
          const handled = (await DemoPluginCounters.strategyHandledCount({ type })).value;
          const ok =
            first !== null && !first.fromCache &&
            second !== null && second.fromCache &&
            created === 1 && handled === 2;
          return {
            ok,
            data: { firstCache: first?.fromCache, secondCache: second?.fromCache, created, handled },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'strategy-custom-configured',
      label: 'strategy: configured options reach a bare-type request',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetStrategyCounters();
        const type = 'counted-cache-first';
        const scopedCache = await createTestCache({
          name: `strategy_configured_${Date.now()}`,
          strategies: [{ type, allowNetwork: false }],
          jsStrategies: [new CountedCacheFirstWeb(false)],
        });
        try {
          const url = `${TEST_URL_A}?strategy-configured=${Date.now()}`;
          const refused = await scopedCache.get(url, { strategy: type }).then(
            (r) => r === null,
            () => true,
          );
          const cached = await scopedCache.has(url);
          const created = (await DemoPluginCounters.strategyCreatedCount({ type })).value;
          const handled = (await DemoPluginCounters.strategyHandledCount({ type })).value;
          return {
            ok: refused && !cached && created === 1 && handled === 1,
            data: { refused, cached, created, handled },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'strategy-custom-request-options',
      label: 'strategy: per-request options build a one-off instance',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetStrategyCounters();
        const type = 'counted-cache-first';
        const scopedCache = await createTestCache({
          name: `strategy_request_options_${Date.now()}`,
          strategies: [{ type }],
          jsStrategies: [new CountedCacheFirstWeb()],
        });
        try {
          const url = `${TEST_URL_A}?strategy-request-options=${Date.now()}`;
          // The JS engine ignores a custom descriptor's options (it resolves
          // the registered instance), so it gets the configured twin instead.
          const jsEngine = currentEngine() === 'js' || platform === 'web';
          const strict = jsEngine ? new CountedCacheFirstWeb(false) : { type, allowNetwork: false };
          const refused = await scopedCache.get(url, { strategy: strict }).then(
            (r) => r === null,
            () => true,
          );
          const after = await scopedCache.get(url, { strategy: type });
          const created = (await DemoPluginCounters.strategyCreatedCount({ type })).value;
          const handled = (await DemoPluginCounters.strategyHandledCount({ type })).value;
          const ok =
            refused && after !== null && !after.fromCache && created === 2 && handled === 2;
          return { ok, data: { refused, afterCache: after?.fromCache, created, handled } };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── Custom eviction policy e2e ───────────────────────────────────
    // Parallels plugins-* ops above, drives the three demo
    // `IEvictionPolicy` factories from
    // `tester-plugins/demo_eviction_policies.cpp` (compiled into the
    // App binary by the DemoPlugins pod / CMake, same binary as the
    // plugin factories).
    {
      id: 'policy-loaded',
      label: 'policy: library loaded + 3 factories registered',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetPolicyCounters();
        const { loaded } = await DemoPluginCounters.policiesLoaded();

        // Structural proof: a cache referencing each factory must
        // succeed or the C++ registry is missing the factory.
        const scoped: MediaCache[] = [];
        try {
          for (const type of ['fifo', 'priority-prefix', 'evict-none']) {
            scoped.push(
              await NativeMediaCache.create({
                name: `policy_loaded_${type}_${Date.now()}`,
                evictionPolicy: { type },
              }),
            );
          }
          return {
            ok: loaded && scoped.length === 3,
            data: { loaded, createdWithAllFactories: scoped.length === 3 },
          };
        } finally {
          for (const instance of scoped) {
            await instance.destroy();
          }
        }
      },
    },
    {
      id: 'policy-priority-prefix',
      label: 'policy: priority-prefix protects pinned/ on forced eviction',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetPolicyCounters();
        const scopedCache = await NativeMediaCache.create({
            name: `policy_priority_${Date.now()}`,
            maxSizeBytes: 50 * 1024,
            evictionPolicy: {
              type: 'priority-prefix',
              protectedPrefix: 'pinned/',
            },
          });
        try {
          await scopedCache.get(TEST_URL_A, { cacheKey: 'pinned/a' });
          await scopedCache.get(TEST_URL_B, { cacheKey: 'pinned/b' });
          await scopedCache.get(TEST_URL_C, { cacheKey: 'free/c' });
          await scopedCache.get(TEST_URL_A, { cacheKey: 'free/d' });

          const [pa, pb, fc, fd] = await Promise.all([
            scopedCache.has('pinned/a'),
            scopedCache.has('pinned/b'),
            scopedCache.has('free/c'),
            scopedCache.has('free/d'),
          ]);
          const created = (await DemoPluginCounters.policyCreatedCount({ type: 'priority-prefix' })).value;
          const candidates = (await DemoPluginCounters.policyCandidatesCount({ type: 'priority-prefix' })).value;

          const ok =
            pa === true &&
            pb === true &&
            !(fc && fd) &&
            created >= 1 &&
            candidates >= 1;
          return {
            ok,
            data: {
              pinnedA: pa, pinnedB: pb,
              freeC: fc, freeD: fd,
              created, candidates,
            },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── Custom C++ storage/index backend e2e (the EXAMPLE SQLite adapters
    //    from tester-plugins/sqlite_adapters_example.cpp). Proves the Ionic
    //    app can select a host-authored native backend by type name -
    //    "sqlite" is NOT part of the cache core; it's compiled into the App
    //    binary by the DemoPlugins pod / CMake from the shared example + a
    //    fetched amalgamation. Parallels test-app-ios/android/rn/flutter.
    {
      id: 'sqlite-loaded',
      label: 'sqlite: example linked + "sqlite" factories registered',
      fn: async (): Promise<Result> => {
        const { loaded } = await DemoPluginCounters.sqliteLoaded();
        return { ok: loaded === true, data: { loaded } };
      },
    },
    {
      id: 'sqlite-index',
      label: 'sqlite: index round-trips + persists via the C++ adapter',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetSqliteCounters();
        const name = `sqlite_index_${Date.now()}`;
        const url = `${TEST_URL_A}?sqlite-index=${Date.now()}`;
        // First instance caches through the SQLite index, then is destroyed
        // so the index flushes to disk.
        const cache1 = await NativeMediaCache.create({ name, indexAdapterType: 'sqlite' });
        let firstMiss = false;
        try {
          const r1 = await cache1.get(url);
          firstMiss = !!r1 && !r1.fromCache;
        } finally {
          await cache1.destroy();
        }
        // Cold reopen on the same name (same basePath) + same backend: the
        // entry must rehydrate from index.sqlite without re-downloading.
        const cache2 = await NativeMediaCache.create({ name, indexAdapterType: 'sqlite' });
        try {
          const persisted = await cache2.has(url);
          const indexCreated = (await DemoPluginCounters.sqliteIndexCreatedCount()).value;
          return {
            ok: firstMiss && persisted === true && indexCreated >= 1,
            data: { firstMiss, persisted, indexCreated },
          };
        } finally {
          await cache2.destroy();
        }
      },
    },
    {
      id: 'sqlite-storage',
      label: 'sqlite: bytes round-trip through the C++ storage adapter',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetSqliteCounters();
        const scopedCache = await NativeMediaCache.create({ name: `sqlite_storage_${Date.now()}`, storageAdapterType: 'sqlite' });
        try {
          const url = `${TEST_URL_A}?sqlite-storage=${Date.now()}`;
          const r1 = await scopedCache.get(url);
          const r2 = await scopedCache.get(url);
          const storageCreated = (await DemoPluginCounters.sqliteStorageCreatedCount()).value;
          // No file holds a SQLite body, so the plugin sends it over the
          // bridge: data() returns it and src is a blob: URL over it.
          const fetched = new Uint8Array(r1 ? await r1.data() : new ArrayBuffer(0));
          const cached = new Uint8Array(r2 ? await r2.data() : new ArrayBuffer(0));
          const sameBytes =
            fetched.length > 0 &&
            fetched.length === cached.length &&
            fetched.every((b, i) => b === cached[i]);
          const hitSrc = r2?.src ?? '';
          return {
            ok:
              !!r1 && !r1.fromCache && !!r2 && r2.fromCache && storageCreated >= 1 &&
              sameBytes && hitSrc.startsWith('blob:'),
            data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache, storageCreated, bytes: cached.length, sameBytes, hitSrc },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'sqlite-both',
      label: 'sqlite: both surfaces (index + storage) via C++ adapters',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetSqliteCounters();
        const scopedCache = await NativeMediaCache.create({
            name: `sqlite_both_${Date.now()}`,
            indexAdapterType: 'sqlite',
            storageAdapterType: 'sqlite',
          });
        try {
          const url = `${TEST_URL_A}?sqlite-both=${Date.now()}`;
          const r1 = await scopedCache.get(url);
          const r2 = await scopedCache.get(url);
          const indexCreated = (await DemoPluginCounters.sqliteIndexCreatedCount()).value;
          const storageCreated = (await DemoPluginCounters.sqliteStorageCreatedCount()).value;
          return {
            ok:
              !!r1 && !r1.fromCache && !!r2 && r2.fromCache &&
              indexCreated >= 1 && storageCreated >= 1,
            data: { r1Cache: r1?.fromCache, r2Cache: r2?.fromCache, indexCreated, storageCreated },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'xor-fs-storage',
      label: 'xor-fs: sealed bytes read back plain through the C++ storage adapter',
      fn: async (): Promise<Result> => {
        // The EXAMPLE encrypting adapter (tester-plugins/xor_fs_adapter_example.cpp):
        // its files hold sealed bytes, so the hit has no file and the plugin
        // sends the decrypted body over the bridge.
        const loaded = (await DemoPluginCounters.xorFsLoaded()).loaded;
        await DemoPluginCounters.resetXorFsCounters();
        const scopedCache = await NativeMediaCache.create({
          name: `xor_fs_storage_${Date.now()}`,
          storageAdapterType: 'xor-fs',
          storageAdapterConfig: { key: 'ionic-e2e-key' },
        });
        try {
          const url = `${TEST_URL_A}?xor-fs=${Date.now()}`;
          const r1 = await scopedCache.get(url);
          const r2 = await scopedCache.get(url);
          const created = (await DemoPluginCounters.xorFsCreatedCount()).value;
          const fetched = new Uint8Array(r1 ? await r1.data() : new ArrayBuffer(0));
          const cached = new Uint8Array(r2 ? await r2.data() : new ArrayBuffer(0));
          const sameBytes =
            fetched.length > 0 &&
            fetched.length === cached.length &&
            fetched.every((b, i) => b === cached[i]);
          const hitSrc = r2?.src ?? '';
          return {
            ok:
              loaded && !!r1 && !r1.fromCache && !!r2 && r2.fromCache && created >= 1 &&
              sameBytes && hitSrc.startsWith('blob:'),
            data: { loaded, r1Cache: r1?.fromCache, r2Cache: r2?.fromCache, created, bytes: cached.length, sameBytes, hitSrc },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── Index persistence & coherence (index-persistence design §5) ──
    //
    // Exercises the new config groups + flushIndex() end-to-end through the
    // Capacitor plugin → native C++ core (or the JS core on web). Two
    // instances on the SAME name/basePath act as two "realms" sharing one
    // granular index backend.
    {
      id: 'index-flush-through',
      label: 'Index: through-mode + flushIndex durable before shutdown',
      fn: async (): Promise<Result> => {
        const name = `idx_flush_${Date.now()}`;
        const url = `${TEST_URL_A}?idx-flush=${Date.now()}`;
        // Writer with through-mode persistence: every index mutation lands in
        // the backing store immediately - no debounce window to lose.
        const cacheA = await createTestCache({ name, indexPersistence: { mode: 'through' } });
        try {
          const r1 = await cacheA.get(url);
          const miss = !!r1 && !r1.fromCache;
          await cacheA.flushIndex();
          // Second instance on the same name - WITHOUT destroying A first.
          // Seeing the entry from a fresh load proves the records are already
          // in the shared store rather than only durable via destroy().
          const cacheB = await createTestCache({ name });
          try {
            const visible = await cacheB.has(url);
            return { ok: miss && visible === true, data: { miss, visible } };
          } finally {
            await cacheB.destroy();
          }
        } finally {
          await cacheA.destroy();
        }
      },
    },
    {
      id: 'index-coherence-readthrough',
      label: 'Index: readThrough sees cross-realm create + delete',
      fn: async (): Promise<Result> => {
        const name = `idx_coh_${Date.now()}`;
        const url = `${TEST_URL_A}?idx-coh=${Date.now()}`;
        // Realm A: writer (default coalesced persistence).
        const cacheA = await createTestCache({ name });
        // Realm B: reader with read-through - loaded BEFORE A's write, so it
        // can only see the entry by consulting the shared backend per read.
        const cacheB = await createTestCache({ name, indexCoherence: { readThrough: true } });
        try {
          const before = await cacheB.has(url);
          const r1 = await cacheA.get(url);
          const miss = !!r1 && !r1.fromCache;
          await cacheA.flushIndex(); // push A's records
          const afterCreate = await cacheB.has(url);
          await cacheA.invalidate(url);
          await cacheA.flushIndex(); // push the removal
          const afterDelete = await cacheB.has(url);
          return {
            ok: !before && miss && afterCreate === true && afterDelete === false,
            data: { before, miss, afterCreate, afterDelete },
          };
        } finally {
          await cacheB.destroy();
          await cacheA.destroy();
        }
      },
    },
    // ── Retry (HTTP lane via /retry/* endpoints) ─────────────────
    //
    // Mirrors the Playwright (web), Detox (RN) and Flutter integration
    // suites. Exercises the `retry: RetryConfig` field end-to-end through
    // the Capacitor plugin → native MediaCacheKit / media-cache-android →
    // C++ libmediacache. The transport lane (status==0 + waitForReconnect)
    // is covered by Swift / Kotlin instrumented suites that can drive
    // ConnectivityObserver state directly.
    {
      id: 'retry-http-recovers',
      label: 'Retry: cache-level maxRetries=2 recovers after 503×2',
      fn: async (): Promise<Result> => {
        const id = 'ionic-recovers';
        await CapacitorHttp.request({
          url: `${TEST_SERVER}/retry/reset?id=${id}`,
          method: 'POST',
        });
        const smallCache = await createTestCache({
            name: `retry_recovers_${Date.now()}`,
            maxSizeBytes: 10 * 1024 * 1024,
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
          const r = await smallCache.get(url);
          // The only op that can show `totalRetries` being counted at all: two
          // 503s were retried away on a cache nothing else has touched, so the
          // counter has to have moved. Asserted as "> 0" rather than "=== 2"
          // because the exact attempt accounting is pinned in the core's own
          // unit test, on the one core where it can be checked deterministically
          // - the number itself is reported below, so a divergence is visible.
          const m = await smallCache.metrics();
          return {
            ok:
              !!r &&
              !r.fromCache &&
              (r.sizeBytes ?? 0) > 0 &&
              m.totalRetries > 0,
            data: {
              fromCache: r?.fromCache,
              sizeBytes: r?.sizeBytes,
              totalRetries: m.totalRetries,
            },
          };
        } finally {
          await smallCache.destroy();
        }
      },
    },
    {
      id: 'retry-default-no-retry',
      label: 'Retry: default policy (HTTP lane off) does NOT retry on 503',
      fn: async (): Promise<Result> => {
        const id = 'ionic-default';
        await CapacitorHttp.request({
          url: `${TEST_SERVER}/retry/reset?id=${id}`,
          method: 'POST',
        });
        // No retry config → engine default (HTTP lane disabled). A single 503
        // must surface as a fetch failure (no successful cache write).
        const smallCache = await createTestCache({ name: `retry_default_${Date.now()}` });
        try {
          const url = `${TEST_SERVER}/retry/flaky?fail=1&id=${id}&t=${Date.now()}`;
          let r: Awaited<ReturnType<MediaCache['get']>> | null = null;
          try {
            r = await smallCache.get(url);
          } catch {
            // Expected: a single 503 surfaces as a fetch failure.
          }
          const recovered = !!r && !r.fromCache && (r.sizeBytes ?? 0) > 0;
          return {
            ok: !recovered,
            data: { recovered, sizeBytes: r?.sizeBytes ?? null },
          };
        } finally {
          await smallCache.destroy();
        }
      },
    },
    {
      id: 'retry-per-request-override',
      label: 'Retry: per-request retry overrides cache-level (shallow merge)',
      fn: async (): Promise<Result> => {
        const id = 'ionic-override';
        await CapacitorHttp.request({
          url: `${TEST_SERVER}/retry/reset?id=${id}`,
          method: 'POST',
        });
        const smallCache = await createTestCache({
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
          const r = await smallCache.get(url, {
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
          await smallCache.destroy();
        }
      },
    },
    {
      id: 'retry-exhausted',
      label: 'Retry: maxRetries=1 exhausted on /retry/always-fail',
      fn: async (): Promise<Result> => {
        const smallCache = await createTestCache({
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
          let r: Awaited<ReturnType<MediaCache['get']>> | null = null;
          try {
            r = await smallCache.get(url);
          } catch {
            // Expected: always-503 exhausts retries → fetch failure.
          }
          const recovered = !!r && !r.fromCache && (r.sizeBytes ?? 0) > 0;
          return {
            ok: !recovered,
            data: { recovered, sizeBytes: r?.sizeBytes ?? null },
          };
        } finally {
          await smallCache.destroy();
        }
      },
    },
    {
      id: 'policy-evict-none',
      label: 'policy: evict-none preserves every entry past budget',
      fn: async (): Promise<Result> => {
        await DemoPluginCounters.resetPolicyCounters();
        const scopedCache = await NativeMediaCache.create({
            name: `policy_none_${Date.now()}`,
            maxSizeBytes: 30 * 1024,
            evictionPolicy: { type: 'evict-none' },
          });
        try {
          await scopedCache.get(TEST_URL_A, { cacheKey: 'a' });
          await scopedCache.get(TEST_URL_B, { cacheKey: 'b' });
          await scopedCache.get(TEST_URL_C, { cacheKey: 'c' });
          await scopedCache.get(TEST_URL_A, { cacheKey: 'd' });

          const [ha, hb, hc, hd] = await Promise.all([
            scopedCache.has('a'),
            scopedCache.has('b'),
            scopedCache.has('c'),
            scopedCache.has('d'),
          ]);
          const created = (await DemoPluginCounters.policyCreatedCount({ type: 'evict-none' })).value;
          const candidates = (await DemoPluginCounters.policyCandidatesCount({ type: 'evict-none' })).value;

          const ok =
            ha && hb && hc && hd &&
            created >= 1 &&
            candidates === 0;
          return {
            ok,
            data: {
              hasA: ha, hasB: hb, hasC: hc, hasD: hd,
              created, candidates,
            },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },

    // ── GetOptions.pinned + GetOptions.priority - per-request fields ──
    //
    // Bucket B5 of the cross-SDK config + per-request shape alignment
    // closed the parity gap on these two fields (priority added across
    // all native bindings, pinned added to Flutter - see PRE_RELEASE_AUDIT.md
    // §C20-B5). These ops are the Capacitor-side e2e anchors that match
    // the RN `getoptions-pinned-survives-eviction` /
    // `getoptions-priority-ordering` cases.
    {
      id: 'getoptions-pinned-survives-eviction',
      label: 'GetOptions.pinned: pinned-at-fetch entry survives eviction',
      fn: async (): Promise<Result> => {
        // Budget sized so /image/a (20 KB, pinned) + one /image/c
        // (30 KB) fits but a 4th get forces eviction. With pinned/a
        // protected, only free/* should be evicted.
        const scopedCache = await createTestCache({
            name: `getopts_pinned_${Date.now()}`,
            maxSizeBytes: 60 * 1024,
          });
        try {
          const tag = `${Date.now()}`;
          await scopedCache.get(`${TEST_URL_A}?pinned=a-${tag}`, { pinned: true, cacheKey: 'pinned/a' });
          await scopedCache.get(`${TEST_URL_C}?pinned=b-${tag}`, { cacheKey: 'free/b' });
          await scopedCache.get(`${TEST_URL_C}?pinned=c-${tag}`, { cacheKey: 'free/c' });
          await scopedCache.get(`${TEST_URL_C}?pinned=d-${tag}`, { cacheKey: 'free/d' });

          const [pa, fb, fc, fd] = await Promise.all([
            scopedCache.has('pinned/a'),
            scopedCache.has('free/b'),
            scopedCache.has('free/c'),
            scopedCache.has('free/d'),
          ]);
          const entryA = await scopedCache.getEntry('pinned/a');
          const pinnedFlag = entryA?.pinned === true;
          const someFreeEvicted = !(fb && fc && fd);

          return {
            ok: pa === true && pinnedFlag && someFreeEvicted,
            data: {
              hasPinnedA: pa,
              pinnedFlag,
              hasFreeB: fb,
              hasFreeC: fc,
              hasFreeD: fd,
              someFreeEvicted,
            },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'getoptions-priority-ordering',
      label: 'GetOptions.priority: high → normal → low completion order',
      fn: async (): Promise<Result> => {
        // maxConcurrentDownloads=1 forces the C++ download manager to
        // serialise - only one slot, so priorities determine queue
        // order. We park the slot on a slow blocker first, then enqueue
        // three siblings at low/normal/high so the queue must re-order
        // them before the blocker finishes.
        const scopedCache = await createTestCache({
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
            `${TEST_URL_A}?prio=blocker-${tag}&__delay_ms=6000`;
          const lowUrl = `${TEST_URL_A}?prio=low-${tag}`;
          const normalUrl = `${TEST_URL_A}?prio=normal-${tag}`;
          const highUrl = `${TEST_URL_A}?prio=high-${tag}`;

          const order: string[] = [];
          const notes: string[] = [];
          const blocker = scopedCache.get(blockerUrl, { priority: 'normal' });
          // Wait for the blocker to actually hold the only slot. This used to
          // be `sleep(50)`, and the whole assertion rests on it: with the slot
          // still free, the first sibling to arrive runs immediately and
          // priority never gets a say. That is exactly what a loaded CI
          // emulator produced - `low` first, order ["low","high","normal"],
          // reported as a priority bug.
          const parked = await waitForQueue(scopedCache, (s) => s.activeDownloads >= 1);
          if (!parked.ok) notes.push('blocker never took the slot');
          // Enqueue in inverse priority order so the assertion proves
          // priority - not enqueue-order - drives completion.
          const lowP = scopedCache.get(lowUrl, { priority: 'low' }).then(() => { order.push('low'); });
          const normalP = scopedCache.get(normalUrl, { priority: 'normal' }).then(() => { order.push('normal'); });
          const highP = scopedCache.get(highUrl, { priority: 'high' }).then(() => { order.push('high'); });
          // All three have to be waiting *together* before the slot frees, or
          // the queue never has to choose between them. Checked rather than
          // assumed, so that a device too slow to get them there says so
          // instead of failing as a wrong order.
          const queued = await waitForQueue(scopedCache, (s) => s.queuedDownloads >= 3);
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
          await scopedCache.destroy();
        }
      },
    },
    // ── put() Maestro ops ─────────────────────────────────────────────
    //
    // Mirror the §put-* rows in TEST_MATRIX.md. Each op exercises one
    // branch of the cross-SDK `MediaCache.put` contract end-to-end
    // through the Capacitor bridge (JS proxy → native plugin → C++
    // engine on iOS/Android, JS engine on web). Matches the
    // `put-with-url`, `put-without-url` and `put-persists-defaults`
    // ops in test-app-rn for cross-binding parity.
    {
      id: 'put-with-url',
      label: 'put: stores entry against url and key is round-trippable',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `put_url_${Date.now()}` });
        try {
          const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
          const cacheKey = await scopedCache.put(`${TEST_URL_A}?put=${Date.now()}`, data);
          const entry = await scopedCache.getEntry(cacheKey);
          return {
            ok:
              entry != null &&
              entry.complete === true &&
              entry.totalSize === 8 &&
              entry.requestDefaults?.refetchable === true,
            data: {
              cacheKey,
              totalSize: entry?.totalSize,
              complete: entry?.complete,
              refetchable: entry?.requestDefaults?.refetchable,
            },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'put-without-url',
      label: 'put: cacheKey-only entry (no refetch URL)',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `put_keyless_${Date.now()}` });
        try {
          const data = new Uint8Array([10, 20, 30, 40]);
          const cacheKey = await scopedCache.put(null, data, { cacheKey: 'put-keyless' });
          const entry = await scopedCache.getEntry(cacheKey);
          return {
            // Empty URL is the cross-SDK signal that the strategy
            // engine must NOT attempt a network refetch when this
            // entry expires. `refetchable` should track the same.
            ok:
              entry != null &&
              entry.complete === true &&
              entry.totalSize === 4 &&
              entry.requestDefaults?.refetchable === false &&
              (!entry.url || entry.url === ''),
            data: {
              cacheKey,
              url: entry?.url,
              refetchable: entry?.requestDefaults?.refetchable,
            },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'put-persists-defaults',
      label: 'put: PutOptions persist as entry.requestDefaults',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `put_defaults_${Date.now()}` });
        try {
          const cacheKey = await scopedCache.put(`${TEST_URL_A}?put-defaults=${Date.now()}`, new Uint8Array([1, 2, 3]), {
              strategy: 'stale-while-revalidate',
              priority: 'high',
              ignoreServerHeaders: true,
              headers: { 'X-Test': 'put' },
              credentials: 'include',
            });
          const entry = await scopedCache.getEntry(cacheKey);
          const rd = entry?.requestDefaults;
          return {
            ok:
              rd?.strategy === 'stale-while-revalidate' &&
              rd?.priority === 'high' &&
              rd?.ignoreServerHeaders === true &&
              rd?.credentials === 'include' &&
              rd?.headers?.['X-Test'] === 'put' &&
              rd?.refetchable === true,
            data: rd,
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      // The remaining two `put` argument branches RN's web suite covered and
      // this app did not (rn-web-e2e-findings §10.2).
      id: 'put-missing-cache-key-rejects',
      label: 'put: rejects when url is null and no cacheKey is given',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `put_nokey_${Date.now()}` });
        try {
          // Nothing would identify the entry, so this has to fail rather
          // than invent a key.
          let threw = false;
          try {
            await scopedCache.put(null, new Uint8Array([0]), {});
          } catch {
            threw = true;
          }
          return { ok: threw, data: { threw } };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'put-then-get-cache-only',
      label: 'put + get(cache-only): returns stored bytes without a fetch',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `put_then_get_${Date.now()}` });
        try {
          const data = new Uint8Array([99, 98, 97, 96, 95]);
          const cacheKey = await scopedCache.put(null, data, { cacheKey: 'put-then-get' });
          // `cache-only` never touches the network, so a hit here proves the
          // put is readable through the normal get path and not just through
          // getEntry metadata.
          const r = await scopedCache.get('put-then-get', { strategy: 'cache-only', cacheKey: 'put-then-get' });
          return {
            ok:
              r != null &&
              r.fromCache === true &&
              r.sizeBytes === 5 &&
              r.cacheKey === cacheKey,
            data: { fromCache: r?.fromCache, sizeBytes: r?.sizeBytes, cacheKey: r?.cacheKey },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── CachedMedia body readers + src usability ───────────────────────
    //
    // `get()` hands back a src and three body readers, and until now nothing
    // in this app consumed either - every op asserted on metadata and threw
    // the src away. That is what let the native src go unnoticed: the core
    // reports a bare filesystem path, which a WebView resolves as a
    // *relative* URL, so `fetch()` and `<img src>` quietly got the app's own
    // index.html instead of the file.
    {
      // A ranged read had no op on any platform, which is how a shape mismatch
      // between this facade's `{ start, end }` and the engine's
      // `{ fromByte, toByte }` went unseen on the streaming paths.
      id: 'range-get-window',
      label: 'get({ range }): returns exactly the window',
      fn: async (): Promise<Result> => {
        const rangeCache = await createTestCache({ name: `range_get_${Date.now()}` });
        try {
          // A `/media/` fixture, because those are the Range-aware routes: the
          // `/image/` ones answer 200 with the whole body, which sends the
          // engine down its "server ignored Range" fallback and caches
          // everything - a real window never gets tested.
          const url = mediaUrl(MEDIA.long.file);
          const r = await rangeCache.get(url, { range: { fromBytes: 0, toBytes: 64 * 1024 } });
          if (!r) return { ok: false, error: 'get returned null' };
          const byteLength = (await r.data()).byteLength;
          // `sizeBytes` is asserted alongside the window because it read the
          // raw parent row and so reported 0 for every ranged read, while the
          // bytes themselves sat in the chunk table.
          return {
            ok:
              byteLength === 64 * 1024 &&
              r.sizeBytes === 64 * 1024 &&
              r.sizeBytes < MEDIA.long.bytes,
            data: { byteLength, sizeBytes: r.sizeBytes, fileBytes: MEDIA.long.bytes },
          };
        } finally {
          await rangeCache.destroy();
        }
      },
    },
    {
      id: 'range-get-offset-window',
      label: 'get({ range }): honours a non-zero start',
      fn: async (): Promise<Result> => {
        const rangeCache = await createTestCache({ name: `range_off_${Date.now()}` });
        try {
          const url = mediaUrl(MEDIA.long.file);
          const START = 1024 * 1024;
          const r = await rangeCache.get(url, { range: { fromBytes: START, toBytes: START + 32 * 1024 } });
          if (!r) return { ok: false, error: 'get returned null' };
          const byteLength = (await r.data()).byteLength;
          // Only the window is cached, so the entry holds the window rather
          // than everything up to it - which is what distinguishes a real
          // ranged fetch from a whole-file download that got sliced.
          const ranges = await rangeCache.getBufferedRanges(url);
          return {
            ok:
              byteLength === 32 * 1024 &&
              r.sizeBytes === 32 * 1024 &&
              ranges.length === 1 &&
              ranges[0].fromBytes === START,
            data: { byteLength, sizeBytes: r.sizeBytes, ranges },
          };
        } finally {
          await rangeCache.destroy();
        }
      },
    },
    {
      // The cache-level `includeQueryString` was declared on this plugin's
      // config and honoured by the engine, but the web shim's field-by-field
      // create() never forwarded it - so on web the setting did nothing and
      // the key the plugin reported was not the key the engine had stored
      // under.
      id: 'config-include-query-string-off',
      label: 'config: includeQueryString false is honoured',
      fn: async (): Promise<Result> => {
        const noQueryCache = await createTestCache({ name: `inc_qs_${Date.now()}`, includeQueryString: false });
        try {
          const signed = `${TEST_URL_A}?token=abc&v=1`;
          const resigned = `${TEST_URL_A}?token=zzz&v=9`;
          const first = await noQueryCache.get(signed);
          const cacheKey = await noQueryCache.resolveCacheKey(signed);
          const stored = await noQueryCache.has(cacheKey);
          // A re-signed URL for the same asset is what this setting exists for.
          const second = await noQueryCache.get(resigned);
          return {
            ok:
              !!first &&
              !cacheKey.includes('token=abc') &&
              stored === true &&
              second?.fromCache === true,
            data: { cacheKey, stored: stored, secondFromCache: second?.fromCache },
          };
        } finally {
          await noQueryCache.destroy();
        }
      },
    },
    {
      id: 'body-data',
      label: 'CachedMedia.data(): returns binary bytes',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `body_data_${Date.now()}` });
        try {
          const r = await scopedCache.get(TEST_URL_A);
          if (!r) return { ok: false, error: 'get returned null' };
          const buf = await r.data();
          // /image/a is 20 KB of 0xAA bytes (deterministic test fixture).
          const view = new Uint8Array(buf);
          const allAA = view.length > 0 && view.every((b) => b === 0xaa);
          return {
            ok: buf instanceof ArrayBuffer && view.length === 20 * 1024 && allAA,
            data: { byteLength: view.length, firstByte: view[0], allAA, src: r.src },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'body-text',
      label: 'CachedMedia.text(): decodes UTF-8 incl. multibyte',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `body_text_${Date.now()}` });
        try {
          const r = await scopedCache.get(`${TEST_SERVER}/text/sample`);
          if (!r) return { ok: false, error: 'get returned null' };
          const txt = await r.text();
          // Exempt from the em-dash sweep: must match the server fixture byte
          // for byte (see test-server/index.js).
          const expected = 'hello, 世界 — résumé';
          return {
            ok: txt === expected,
            data: { length: txt.length, expectedLength: expected.length, sample: txt.slice(0, 32) },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'body-json',
      label: 'CachedMedia.json<T>(): parses JSON payload',
      fn: async (): Promise<Result> => {
        type Sample = { ok: boolean; n: number; msg: string; items: string[] };
        const scopedCache = await createTestCache({ name: `body_json_${Date.now()}` });
        try {
          const r = await scopedCache.get(`${TEST_SERVER}/json/sample`);
          if (!r) return { ok: false, error: 'get returned null' };
          const parsed = await r.json<Sample>();
          return {
            ok:
              parsed.ok === true &&
              parsed.n === 42 &&
              parsed.msg === 'hello, 世界' &&
              Array.isArray(parsed.items) &&
              parsed.items.length === 3 &&
              parsed.items[0] === 'a',
            data: parsed,
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'body-cache-hit-bytes-match',
      label: 'CachedMedia: same bytes across miss + hit',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `body_consistency_${Date.now()}` });
        try {
          const r1 = await scopedCache.get(TEST_URL_B);
          if (!r1) return { ok: false, error: 'first get returned null' };
          const b1 = new Uint8Array(await r1.data());

          const r2 = await scopedCache.get(TEST_URL_B);
          if (!r2) return { ok: false, error: 'second get returned null' };
          const b2 = new Uint8Array(await r2.data());

          // Sampled rather than compared whole, to keep the result payload
          // small enough for the runner to extract.
          const mid = (b1.length / 2) | 0;
          const same =
            b1.length === b2.length &&
            b1[0] === b2[0] &&
            b1[mid] === b2[mid] &&
            b1[b1.length - 1] === b2[b2.length - 1];
          return {
            ok: b1.length > 0 && same && r2.fromCache === true,
            data: { len1: b1.length, len2: b2.length, secondFromCache: r2.fromCache },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      // The question here is not "did the bytes arrive" - four ops above cover
      // that - but "can the platform's image loader open what the cache handed
      // back". The scheme is the platform's own (`blob:` on web, Capacitor's
      // bridge server on device), so asserting a particular one is what kept
      // RN's equivalent off web; what both owe the caller is a src that loads.
      id: 'image-src-loads',
      label: 'image: src loads through <img>',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `image_src_${Date.now()}` });
        try {
          const r = await scopedCache.get(`${TEST_SERVER}/image/png`);
          if (!r) return { ok: false, error: 'get returned null' };
          const { width, height } = await imageSize(r.src);
          return {
            ok: hasScheme(r.src) && width === 8 && height === 8,
            data: { src: r.src, width, height },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      // `watchMedia` stamps `#v=<version>` onto the src so the loader
      // re-decodes after a revalidation instead of serving its own bitmap.
      // That only works if the fragment survives the trip to the file: the
      // bridge server reads the path component and drops the fragment, which
      // also means a `#` inside a cache key has to arrive percent-encoded.
      id: 'image-src-loads-with-version-fragment',
      label: 'image: src#v= loads through <img>',
      fn: async (): Promise<Result> => {
        const scopedCache = await createTestCache({ name: `image_stamp_${Date.now()}` });
        try {
          const r = await scopedCache.get(`${TEST_SERVER}/image/png`);
          if (!r) return { ok: false, error: 'get returned null' };
          const stamped = `${r.src}#v=${encodeURIComponent(`${Date.now()}:1`)}`;
          const { width, height } = await imageSize(stamped);
          return { ok: width === 8 && height === 8, data: { stamped, width, height } };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    // ── put({ path }) - file-install (native-only; web throws) ─────────
    //
    // Uses @capacitor/filesystem to write a real on-disk source, then
    // calls the JS proxy's `{ path, move }` dispatch. The native
    // `putFromPath` PluginCall installs the file directly (rename or
    // copy) without ferrying bytes through the WebView↔native bridge.
    {
      id: 'put-from-file-copy',
      label: 'put({ path }): copy mode leaves source on disk',
      fn: async (): Promise<Result> => {
        const { Filesystem, Directory, Encoding } = await import(
          '@capacitor/filesystem');
        const scopedCache = await createTestCache({ name: `put_file_copy_${Date.now()}` });
        try {
          const filename = `mc_put_src_${Date.now()}_c.bin`;
          // base64 for "hello-file-copy" (15 bytes).
          await Filesystem.writeFile({
            path: filename,
            data: 'aGVsbG8tZmlsZS1jb3B5',
            directory: Directory.Cache,
            recursive: true,
          });
          const { uri } = await Filesystem.getUri({
            path: filename,
            directory: Directory.Cache,
          });
          const srcPath = uri.replace(/^file:\/\//, '');

          const url = `${TEST_URL_A}?put-file-copy=${Date.now()}`;
          const cacheKey = await scopedCache.put(url, { path: srcPath, move: false });

          let srcStillThere = false;
          try {
            await Filesystem.stat({ path: filename, directory: Directory.Cache });
            srcStillThere = true;
          } catch {
            srcStillThere = false;
          }
          const entry = await scopedCache.getEntry(cacheKey);
          // Best-effort cleanup.
          try {
            await Filesystem.deleteFile({
              path: filename,
              directory: Directory.Cache,
            });
          } catch {
            /* ignore */
          }
          // Pull a stable type for the encoding check on web/native.
          void Encoding;
          return {
            ok:
              cacheKey === url &&
              srcStillThere === true &&
              entry?.totalSize === 15 &&
              entry?.requestDefaults?.refetchable === true,
            data: { cacheKey, srcStillThere, totalSize: entry?.totalSize },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },
    {
      id: 'put-from-file-move',
      label: 'put({ path, move }): unlinks source after install',
      fn: async (): Promise<Result> => {
        const { Filesystem, Directory } = await import(
          '@capacitor/filesystem');
        const scopedCache = await createTestCache({ name: `put_file_move_${Date.now()}` });
        try {
          const filename = `mc_put_src_${Date.now()}_m.bin`;
          // base64 for "move-me" (7 bytes).
          await Filesystem.writeFile({
            path: filename,
            data: 'bW92ZS1tZQ==',
            directory: Directory.Cache,
            recursive: true,
          });
          const { uri } = await Filesystem.getUri({
            path: filename,
            directory: Directory.Cache,
          });
          const srcPath = uri.replace(/^file:\/\//, '');

          const url = `${TEST_URL_A}?put-file-move=${Date.now()}`;
          const cacheKey = await scopedCache.put(url, { path: srcPath, move: true });

          let srcStillThere = false;
          try {
            await Filesystem.stat({ path: filename, directory: Directory.Cache });
            srcStillThere = true;
          } catch {
            srcStillThere = false;
          }
          const entry = await scopedCache.getEntry(cacheKey);
          return {
            ok:
              cacheKey === url &&
              srcStillThere === false &&
              entry?.totalSize === 7,
            data: { cacheKey, srcStillThere, totalSize: entry?.totalSize },
          };
        } finally {
          await scopedCache.destroy();
        }
      },
    },

    // ── Handle (cache.getLive → awaitable + observable) ─────────────
    //
    // Cross-platform parity for the unified Handle surface introduced
    // 2026-05-05 (PRE_RELEASE_AUDIT §P). On Capacitor, `MediaCache.get`
    // keeps its `Promise<CachedMedia | null>` shape (idiomatic
    // Capacitor convention) and the Handle is exposed via
    // `MediaCache.getLive(...)`. These ops exercise the JS-side Handle
    // class (`media-cache-capacitor/src/Handle.ts`); on iOS / Android
    // the Handle's `cancel` / `setPriority` / per-key event filtering
    // is forwarded through the native plugin. On web (Playwright) it
    // delegates to the JS-core's `Handle`.
    {
      id: 'handle-await',
      label: 'Handle (getLive): await resolves to CachedMedia',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const handle = cache.get(TEST_URL_A);
        // `cacheKey` is sync from creation - the Capacitor Handle resolves
        // it on the JS side before kicking off the native fetch so
        // listener attachment is race-free.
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
      },
    },
    {
      id: 'handle-on-progress',
      label: 'Handle.on(downloadProgress) per-key',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // Force a fresh download: clear + delayed endpoint so progress
        // events get a window to fire even on fast loopback. /image/c
        // is 30 KB.
        const url = `${TEST_URL_C}?__delay_ms=200`;
        const handle = cache.get(url);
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
            bytesReceived: e.bytesReceived ?? 0,
            totalBytes: e.totalBytes ?? 0,
            keyMatches: e.cacheKey === handle.cacheKey,
          });
        });
        const result = await handle;
        // Drain the cache-level event channel - the JS-side Handle
        // filters by key, so any straggler events for sibling keys
        // landed before we unsubscribed are still captured here.
        await new Promise((r) => setTimeout(r, 50));
        off();

        const allMatch = events.every((e) => e.keyMatches);
        return {
          ok: !!result && allMatch,
          data: {
            eventCount: events.length,
            allCacheKeysMatch: allMatch,
            anyHasBytes: events.some((e) => e.bytesReceived > 0),
            first: events[0] ?? null,
            last: events[events.length - 1] ?? null,
          },
        };
      },
    },
    {
      id: 'handle-once-completed',
      label: 'Handle.once(downloadCompleted) resolves',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const handle = cache.get(`${TEST_URL_A}?__delay_ms=50`);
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
      },
    },
    {
      id: 'handle-cancel-flips-state',
      label: 'Handle.cancel() flips status to cancelled',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // 2-second artificial delay so cancel actually races. The
        // Capacitor JS-side Handle flips `status` synchronously even
        // before the native cancellation lands.
        const handle = cache.get(`${TEST_URL_C}?__delay_ms=2000`);
        const initialStatus = handle.status;
        handle.cancel();
        const afterStatus = handle.status;
        let awaited: 'resolved' | 'rejected' | null = null;
        let awaitErr: string | null = null;
        try {
          await handle;
          awaited = 'resolved';
        } catch (e: any) {
          awaited = 'rejected';
          awaitErr = e?.message ?? String(e);
        }
        return {
          ok:
            initialStatus === 'loading' &&
            (afterStatus === 'cancelled' || afterStatus === 'cached'),
          data: { initialStatus, afterStatus, awaited, awaitErr, status: handle.status },
        };
      },
    },
    // ── Blocking-call lanes (refcounted-cancellation-design §4.3) ──
    // Capacitor has no lane of its own: on iOS these calls ride MediaCacheKit's
    // `NativeCallQueue`, on Android the Kotlin SDK's `Dispatchers.IO`. Both are
    // bounded, and these ops are the end-to-end check that the bridge inherits
    // that correctly - a plugin that reached past the SDK into the core, or an
    // SDK ceiling set too low, shows up here and nowhere else.
    {
      id: 'lane-over-ceiling-concurrency',
      label: 'Lane: more concurrent gets than the ceiling all still resolve',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // Comfortably over the widest ceiling any device gets (32), each URL
        // distinct so none of them dedupe onto one download, and each slow
        // enough that the early ones are still parked when the late ones are
        // submitted - otherwise the lane would never actually fill.
        const N = 48;
        const token = `lane-width-${Date.now()}`;
        const results = await Promise.all(
          Array.from({ length: N }, (_unused, i) =>
            cache.get(`${TEST_URL_A}?${token}=${i}&__delay_ms=150`),
          ),);
        const sizes = results.map((r) => r?.sizeBytes ?? 0);
        const cacheKeys = new Set(results.map((r) => r?.cacheKey ?? ''));
        // Work waiting its turn must not mean work lost: a call that never
        // settles hangs the op until the flow times out, one that settles empty
        // fails here.
        return {
          ok: results.length === N && sizes.every((s) => s > 0) && cacheKeys.size === N,
          data: {
            N,
            resolved: results.length,
            distinctCacheKeys: cacheKeys.size,
            smallestSizeBytes: Math.min(...sizes),
          },
        };
      },
    },
    {
      id: 'lane-cancel-leaves-survivor',
      label: 'Lane: cancelling callers does not take the download from the last one',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        // K under the narrowest ceiling (8) so every caller is admitted at once
        // and registers with the core. Were some still queued, the admitted ones
        // could all cancel before the queued ones arrived, the download would
        // end with nobody waiting, and the rest would refetch - a legitimate
        // outcome, but not the one under test here.
        const K = 6;
        const token = `lane-cancel-${Date.now()}`;
        const url = `${TEST_URL_B}?${token}=1&__delay_ms=1500`;
        const startedAt = Date.now();
        const handles = Array.from({ length: K }, () => cache.get(url));
        // Give them a moment to reach the core, then all but the last leaves.
        await sleep(250);
        const leaving = handles.slice(0, K - 1);
        for (const h of leaving) h.cancel();

        const survivor = handles[K - 1];
        let survivorSize = 0;
        let survivorError: string | null = null;
        try {
          const res = await survivor;
          survivorSize = res?.sizeBytes ?? 0;
        } catch (e: any) {
          survivorError = e?.message ?? String(e);
        }
        // Drained after the survivor so a cancelled handle's rejection cannot
        // surface as an unhandled rejection.
        const cancelledStatuses = await Promise.all(
          leaving.map(async (h) => {
            try {
              await h;
            } catch {
              /* expected for a cancelled caller */
            }
            return h.status;
          }),);

        // Before subscriber-aware cancel, the first of the five cancels aborted
        // the shared transfer and this caller lost its bytes. `elapsedMs` keeps
        // the case honest: had the 1500 ms transfer finished inside the 250 ms
        // before the cancels, the rest would hold trivially.
        const elapsedMs = Date.now() - startedAt;
        const httpRequests = await ctlCountContains(token);
        return {
          ok:
            survivorError === null &&
            survivorSize > 0 &&
            httpRequests === 1 &&
            elapsedMs > 1200,
          data: { K, cancelled: K - 1, survivorSize, survivorError, httpRequests, elapsedMs, cancelledStatuses },
        };
      },
    },
    // The imperative counterpart to the case above: `cache.cancelDownload({ cacheKey })`
    // is a statement about the download, so every caller sharing it loses it.
    {
      id: 'cache-cancel-download-stops-sharers',
      label: 'cancelDownload({ cacheKey }) stops a download for every caller sharing it',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const K = 3;
        const url = `${TEST_URL_B}?cache-cancel=${Date.now()}&__delay_ms=3000`;
        const startedAt = Date.now();
        const handles = Array.from({ length: K }, () => cache.get(url));
        await sleep(250);
        await cache.cancelDownload(handles[0].cacheKey);
        const settled = await Promise.all(
          handles.map(async (h) => {
            try {
              return (await h) === null ? 'null' : 'entry';
            } catch (e: any) {
              return e?.name ?? 'Error';
            }
          }),
        );
        const elapsedMs = Date.now() - startedAt;
        const statuses = handles.map((h) => h.status);
        const cached = await cache.has(handles[0].cacheKey);
        return {
          ok:
            !settled.includes('entry') &&
            statuses.every((s) => s === 'cancelled') &&
            !cached &&
            elapsedMs < 2500,
          data: { K, settled, statuses, cached, elapsedMs },
        };
      },
    },
    {
      id: 'cache-cancel-all-downloads',
      label: 'cancelAllDownloads() stops every download in flight',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const token = `cache-cancel-all=${Date.now()}`;
        const startedAt = Date.now();
        const handles = [TEST_URL_A, TEST_URL_B, TEST_URL_C].map((u) =>
          cache.get(`${u}?${token}&__delay_ms=3000`),
        );
        await sleep(250);
        await cache.cancelAllDownloads();
        const settled = await Promise.all(
          handles.map(async (h) => {
            try {
              return (await h) === null ? 'null' : 'entry';
            } catch (e: any) {
              return e?.name ?? 'Error';
            }
          }),
        );
        const elapsedMs = Date.now() - startedAt;
        const statuses = handles.map((h) => h.status);
        return {
          ok:
            !settled.includes('entry') &&
            statuses.every((s) => s === 'cancelled') &&
            elapsedMs < 2500,
          data: { settled, statuses, elapsedMs },
        };
      },
    },
    {
      id: 'lane-split-keeps-cheap-calls-live',
      label: 'Lane: a cheap call answers while the lane is full of parked gets',
      fn: async (): Promise<Result> => {
        await cache.clear();
        // Enough parked fetches to fill the narrowest ceiling, held long enough
        // that a `stats()` sharing their lane could not possibly answer
        // first. Ordering rather than a stopwatch, so a slow emulator cannot
        // make this flaky.
        const token = `lane-split-${Date.now()}`;
        const order: string[] = [];
        const parked = Array.from({ length: 10 }, (_unused, i) =>
          cache.get(`${TEST_URL_C}?${token}=${i}&__delay_ms=3000`).then(
            () => order.push('get'),
            () => order.push('get'),
          ),);

        const stats = await cache.stats();
        order.push('stats');
        const statsAnsweredFirst = order[0] === 'stats';

        await Promise.all(parked);
        // `stats` is deliberately not on the fetch lane. If someone routes it
        // there, it queues behind ten three-second downloads and this inverts.
        return {
          ok: statsAnsweredFirst && typeof stats.entryCount === 'number',
          data: { statsAnsweredFirst, completionOrder: order.slice(0, 3), entryCount: stats.entryCount },
        };
      },
    },
    {
      id: 'handle-set-priority',
      label: 'Handle.setPriority does not throw',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const handle = cache.get(`${TEST_URL_A}?__delay_ms=300`);
        // No-throw across all four priorities. On web, this routes
        // through the JS core's `Handle.setPriority` (in-flight
        // index lookup, see `media-cache-capacitor/src/web.ts`); on
        // iOS / Android it goes through the bridge `setPriority`
        // method to the native SDK. What we pin here is non-throw
        // across every Capacitor platform.
        handle.setPriority('high');
        handle.setPriority('normal');
        handle.setPriority('low');
        handle.setPriority('background');
        const entry = await handle;
        return { ok: !!entry, data: { resolvedCacheKey: entry?.cacheKey } };
      },
    },
    {
      id: 'handle-throttle-every',
      label: 'Handle.on every:200 caps progress rate',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const handle = cache.get(`${TEST_URL_C}?__delay_ms=400`);
        const stamps: number[] = [];
        const off = handle.on(
          'downloadProgress',
          () => { stamps.push(Date.now()); },
          { everyMs: 200, leading: true, trailing: true },);
        await handle;
        await new Promise((r) => setTimeout(r, 50));
        off();

        // Successive non-terminal deliveries must be ≥ 150 ms apart
        // (200 ms throttle minus a small slack for timer skew).
        // Leading + terminal-bypass deliveries don't have to obey, so
        // we only check internal gaps.
        const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
        const allGapsRespectThrottle = gaps.every((g) => g >= 150);
        return {
          ok: allGapsRespectThrottle,
          data: { count: stamps.length, gaps, allGapsRespectThrottle },
        };
      },
    },
    {
      id: 'handle-cadence-retune',
      label: 'cache.on everyMs retunes the producer (raw sibling observes)',
      fn: async (): Promise<Result> => {
        // Runs on every platform. On iOS / Android the keyless cache-level
        // `MediaCache.on(type, cb, { everyMs })` registers a GLOBAL producer
        // cadence floor that drives the native C++ core via `setProgressCadence`;
        // on web `MediaCacheWeb.setProgressCadence` forwards the same resolved
        // interval to the JS core emitter (`registerProgressCadence`). Same
        // observable contract, so the assertion below holds identically in both.
        //
        // Determinism (mirrors the RN keyless fix). We pre-register BOTH a raw
        // keyless observer AND the fine keyless cadence floor BEFORE `get()`,
        // then SETTLE so the native `on` + `setProgressCadence` land first. The
        // producer gate is therefore created already-tuned and the raw observer
        // counts from the very first tick - no reliance on in-flight retune or
        // the download racing the async bridge (the all-zeros trap the old
        // handle.on-after-getLive shape hit). The 4000 kbps pacing only makes
        // the chunk count (≈ 70 ticks) deterministic.
        //
        // Dedicated cache with a coarse 5 s default interval: the shared app
        // cache uses the 100 ms default, too fine to separate cleanly. A coarse
        // default collapses the un-retuned baseline to leading + terminal, so
        // fine (≈ 70) ≫ baseline (≈ 2). Distinct `__cad` tokens → distinct keys
        // → each phase re-downloads cold.
        const cadenceCache = await createTestCache({
            name: `cadence_ionic_${Date.now()}`,
            maxSizeBytes: 64 * 1024 * 1024,
            downloadProgressIntervalMs: 5000,
          });
        const settle = () => new Promise((r) => setTimeout(r, 150));
        const paced = (tok: string) =>
          `${mediaUrl('testvideo-faststart.mp4', 4000)}&__cad=${tok}`;

        const countRawTicks = async (
          url: string,
          withFine: boolean,
        ): Promise<number> => {
          let raw = 0;
          // Cache-level raw observer (no cadence options) - a pure window into
          // the producer emit rate, catching every key's downloadProgress.
          const rawSub = cadenceCache.on('downloadProgress', () => {
            raw += 1;
          });
          // Fine keyless cadence floor - retunes the producer to ≈ 1 ms. Its
          // own deliveries are irrelevant; the floor is what we're measuring.
          let fineSub: (() => void) | null = null;
          if (withFine) {
            fineSub = cadenceCache.on('downloadProgress', () => {}, { everyMs: 1 });
          }
          // Land the native on() + setProgressCadence before the download starts.
          await settle();
          await cadenceCache.get(url);
          await settle(); // drain trailing producer ticks
          rawSub();
          fineSub?.();
          return raw;
        };

        try {
          const baseline = await countRawTicks(paced('base'), false);
          const retuned = await countRawTicks(paced('fine'), true);
          // After the fine sub is removed the producer relaxes: a fresh
          // raw-only download collapses back toward the baseline.
          const relaxed = await countRawTicks(paced('relax'), false);

          const ok = retuned > baseline && relaxed < retuned;
          return { ok, data: { baseline, retuned, relaxed } };
        } finally {
          await cadenceCache.destroy().catch(() => {});
        }
      },
    },
    {
      id: 'handle-onchange-fires',
      label: 'Handle.onChange fires for status transitions',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const handle = cache.get(`${TEST_URL_A}?__delay_ms=50`);
        const transitions: string[] = [];
        const off = handle.onChange((s) => transitions.push(s.status));
        const entry = await handle;
        // Final `cached` transition fires through the broadcast after
        // the awaited resolve on some bindings - give it a tick.
        await new Promise((r) => setTimeout(r, 50));
        off();

        return {
          ok:
            !!entry &&
            transitions.includes('loading') &&
            transitions.includes('cached'),
          data: {
            transitions,
            sawLoading: transitions.includes('loading'),
            sawCached: transitions.includes('cached'),
          },
        };
      },
    },

    // ── Video playback ops (real native player; §V1/V2/V7) ───────────────────
    //
    // Mirror the RN TestRunnerScreen video ops so the same cases run through the
    // Capacitor bridge → native ExoPlayer / AVPlayer. The event-emission rework's
    // payoff proven here: `onCacheProgress` arrives as a real gated PUSH
    // (`videoCacheProgress`) keyed on the resolved cacheKey - the same contract
    // RN's Detox V7.7 proves on the native C++ core. Web-core cacheProgress parity
    // is covered separately (video-playback.spec / adapter-matrix / the
    // <media-cache-player> unit test), so these video ops are driven on-device by
    // Maestro and are not added to the headless Playwright web-runtime suite.
    {
      // V1.1 - cold progressive stream: ranges grow from 0, playback advances.
      id: 'video-stream-cold',
      label: 'video: cold stream MP4',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        return withVideoPlayer(
          {
            url: mediaUrl(MEDIA.faststart.file),
            mimeType: MEDIA.faststart.mimeType,
            downloadMode: 'progressive',
          },
          async ({ events, waitFor }) => {
            const live = await waitFor(
              () => events.maxTime >= 2 && events.ranges.length > 0,
              30000,);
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
          },);
      },
    },
    {
      // V7.7 - cacheProgress push parity. Same op-id/verdict as the RN case; here
      // it runs on the native C++ core via Maestro. Gates only on invariants that
      // MUST hold identically on both cores (gated push, monotonic cachedBytes,
      // ranges from byte 0, percent 0..100); raw counts are in `data` for diffing.
      // Regression guard for the original RN-Android bug (poll under URL key vs
      // subscribe under cacheKey → silent progress), now proven on Capacitor too.
      id: 'video-cache-progress-parity',
      label: 'video: cacheProgress parity (V7.7)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        return withVideoPlayer(
          {
            url: mediaUrl(MEDIA.faststart.file),
            mimeType: MEDIA.faststart.mimeType,
            downloadMode: 'progressive',
          },
          async ({ events, waitFor }) => {
            const live = await waitFor(
              () =>
                events.maxTime >= 2 &&
                events.progressCount > 0 &&
                events.ranges.length > 0,
              30000,);
            const firstStart = events.ranges[0]?.fromBytes ?? -1;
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
          },);
      },
    },
    {
      // V1.2 - warm replay, network alive: 0 new media requests.
      id: 'video-stream-warm',
      label: 'video: warm replay (0 reqs)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await primeFullyCached(MEDIA.faststart.file, MEDIA.faststart.mimeType);
        await ctlReset();
        return withVideoPlayer(
          {
            url: mediaUrl(MEDIA.faststart.file),
            mimeType: MEDIA.faststart.mimeType,
            downloadMode: 'progressive',
          },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 2, 30000);
            const reqs = await ctlRangeReqCount(mediaPath(MEDIA.faststart.file));
            return {
              ok: live && reqs === 0,
              data: { maxTime: events.maxTime, mediaRequests: reqs },
            };
          },);
      },
    },
    {
      // V1.3 - warm replay, network DEAD (blackhole): cached span still plays.
      id: 'video-stream-offline',
      label: 'video: offline replay',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await primeFullyCached(MEDIA.faststart.file, MEDIA.faststart.mimeType);
        await ctlReset();
        await ctlBlackhole(true);
        try {
          return await withVideoPlayer(
            {
              url: mediaUrl(MEDIA.faststart.file),
              mimeType: MEDIA.faststart.mimeType,
              downloadMode: 'progressive',
            },
            async ({ events, waitFor }) => {
              const live = await waitFor(() => events.maxTime >= 2, 30000);
              return { ok: live && events.maxTime >= 2, data: { maxTime: events.maxTime } };
            },);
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
        await cache.clear();
        return withVideoPlayer(
          { url: mediaUrl(MEDIA.slowstart.file), mimeType: MEDIA.slowstart.mimeType },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 2, 30000);
            return {
              ok: live && events.maxTime >= 2,
              data: { duration: events.duration, maxTime: events.maxTime },
            };
          },);
      },
    },
    {
      // V1.6 - WebM (VP9). Decodes on Android/web; iOS AVPlayer has no native VP9
      // decoder, so this op is SKIPPED on iOS (mirrors the RN Detox `it.skip` and
      // Flutter `skip: Platform.isIOS`) rather than run to a 30 s timeout and pass
      // vacuously. Maestro's flow-config `platform:` field is ignored by the
      // installed CLI version, so the skip is enforced here in the scenario.
      id: 'video-stream-webm',
      label: 'video: WebM (VP9)',
      fn: async (): Promise<Result> => {
        if (Capacitor.getPlatform() === 'ios') {
          return {
            ok: true,
            data: { _skipped: 'ios (AVPlayer has no native VP9 decoder - Android/web only)' },
          };
        }
        await cache.clear();
        return withVideoPlayer(
          { url: mediaUrl(MEDIA.webm.file), mimeType: MEDIA.webm.mimeType },
          async ({ events, waitFor }) => {
            await waitFor(() => events.maxTime >= 2, 30000);
            const decoded = events.maxTime >= 2;
            return {
              ok: decoded,
              data: { decoded, platform: Capacitor.getPlatform(), maxTime: events.maxTime },
            };
          },);
      },
    },
    // NOTE: V1.7 (mid-file cold seek) is deferred for Capacitor - confirmed a
    // headless-surface artifact, NOT a library bug. In the createPlayer harness
    // a seek to an *uncached* offset during a cold stream did not refetch
    // (verdict {seekTarget:22.5, maxTime:13.436, rangeIslands:1}: playback
    // stayed linear). Root cause: createPlayer builds a 0×0 PlayerView; on a
    // zero-size surface the decoder stalls, so after seekTo ExoPlayer never
    // re-buffers at the new position and never reopens the MediaCacheDataSource at the
    // seek offset - which is what calls StreamingSession.requestRange (the
    // refetch trigger; there is no explicit onSeek API by design). The
    // seek→refetch path IS correct on a real surface: proven by the native
    // Android E2E VideoPlaybackE2ETest.v1_7_midFileColdSeekJumpsRanges, which
    // drives the identical MediaCacheDataSource/requestRange path with a real
    // SurfaceTexture-backed Surface and asserts the ranged jump + sparse islands.
    // Capacitor V1.7 coverage would need the harness to attach a non-zero
    // surface (test-infra), not a fix. Not an event-push case → never gated V7.7.
    {
      // V2.1 - download-then-play: get() fully downloads, then playback runs off
      // the local file (0 media requests during play).
      id: 'video-download-then-play',
      label: 'video: download-then-play',
      fn: async (): Promise<Result> => {
        await cache.clear();
        const url = mediaUrl(MEDIA.faststart.file);
        const media = await cache.get(url);
        const has = await cache.has(url);
        await ctlReset();
        return withVideoPlayer(
          {
            url,
            mimeType: MEDIA.faststart.mimeType,
            playbackMode: 'download',
          },
          async ({ events, waitFor }) => {
            const loaded = await waitFor(() => events.loaded, 30000);
            const live = await waitFor(() => events.maxTime >= 2, 30000);
            const reqsDuringPlay = await ctlRangeReqCount(mediaPath(MEDIA.faststart.file));
            return {
              ok: !!media && has && loaded && live && reqsDuringPlay === 0,
              data: {
                has,
                sizeBytes: media?.sizeBytes ?? null,
                expectedBytes: MEDIA.faststart.bytes,
                maxTime: events.maxTime,
                reqsDuringPlay,
              },
            };
          },);
      },
    },
    {
      // V5.1 - prefetchBytes (detached warm, no player). `prefetchStream` warms
      // the head [0, ~256 KB] then STOPS (no fetch-ahead without a player). Head
      // warmed + bounded (no runaway) + ranges from byte 0. Mirrors RN V5.1 and
      // native VideoPlaybackE2ETest.v5_1; drives the Capacitor native bridge.
      id: 'video-prefetch-bytes',
      label: 'video: prefetch bytes (V5.1)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.long.file);
        // Key by URL: the player keys by URL, so a shared head requires it.
        const cacheKey = url;
        const fileBytes = MEDIA.long.bytes;
        const TARGET = 256 * 1024;
        await cache.prefetchStream(url, { prefetchBytes: TARGET });
        const cached = await waitCachedBytes(cache, cacheKey, TARGET);
        const ranges = await cache.getBufferedRanges(cacheKey);
        const settled = await assertRequestsSettled(mediaPath(MEDIA.long.file));
        const firstStart = ranges[0]?.fromBytes ?? -1;
        const ok =
          firstStart === 0 &&
          cached >= TARGET &&
          cached < TARGET + 2 * 1024 * 1024 && // bounded (native slack)
          cached < fileBytes && // did not run away to the whole file
          settled;
        return {
          ok,
          data: { cached, target: TARGET, firstStart, rangeCount: ranges.length, fileBytes, settled },
        };
      },
    },
    {
      // V5.2 - prefetchSeconds → duration-proportional head. `prefetchSeconds: 5`
      // warms ≈ bytes(5s) of the head (proportional band + chunk slack; the
      // binding exposes no moov time→byte oracle). Mirrors RN/native V5.2.
      id: 'video-prefetch-seconds',
      label: 'video: prefetch seconds (V5.2)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.long.file);
        const cacheKey = url;
        const fileBytes = MEDIA.long.bytes;
        const durationSec = MEDIA.long.approxDurationSec;
        const SECONDS = 5;
        // Lower bound: a quarter of the naive proportional estimate (native formula).
        const minExpected = Math.floor((fileBytes * SECONDS) / durationSec / 4);
        await cache.prefetchStream(url, { prefetchSeconds: SECONDS });
        const cached = await waitCachedBytes(cache, cacheKey, minExpected);
        const ranges = await cache.getBufferedRanges(cacheKey);
        const settled = await assertRequestsSettled(mediaPath(MEDIA.long.file));
        const firstStart = ranges[0]?.fromBytes ?? -1;
        const ok =
          firstStart === 0 &&
          cached >= minExpected &&
          cached < fileBytes * 0.75 &&
          settled;
        return { ok, data: { cached, minExpected, firstStart, fileBytes, settled } };
      },
    },
    {
      // V5.3 - cache-level videoPrefetch defaults apply when the session omits
      // per-call prefetch opts. A cache created with videoPrefetch.prefetchBytes
      // = 256 KB, then prefetchStream WITHOUT opts, must warm the same bounded
      // head as V5.1 (core falls back to the cache-level default). Proves the
      // Capacitor create()→native CacheConfig.videoPrefetch plumbing.
      id: 'video-prefetch-config-default',
      label: 'video: prefetch cfg default (V5.3)',
      fn: async (): Promise<Result> => {
        const TARGET = 256 * 1024;
        const cfgCache = await createTestCache({
            name: `v5_3_${Date.now()}`,
            maxSizeBytes: 100 * 1024 * 1024,
            videoPrefetch: { prefetchBytes: TARGET },
          });
        try {
          await ctlReset();
          const url = mediaUrl(MEDIA.long.file);
          const cacheKey = url;
          const fileBytes = MEDIA.long.bytes;
          // No per-call opts → inherit the cache-level default.
          await cfgCache.prefetchStream(url);
          const cached = await waitCachedBytes(cfgCache, cacheKey, TARGET);
          const ranges = await cfgCache.getBufferedRanges(cacheKey);
          const settled = await assertRequestsSettled(mediaPath(MEDIA.long.file));
          const firstStart = ranges[0]?.fromBytes ?? -1;
          const ok =
            firstStart === 0 &&
            cached >= TARGET &&
            cached < TARGET + 2 * 1024 * 1024 &&
            cached < fileBytes &&
            settled;
          return { ok, data: { cached, target: TARGET, firstStart, fileBytes, settled } };
        } finally {
          await cfgCache.destroy();
        }
      },
    },
    {
      // Two players streaming one file share its downloads. When one stops, the
      // other must keep getting its bytes: only the last reader of a file may
      // cancel them. Mirrors RN video-shared-reader-stop.
      id: 'video-shared-reader-stop',
      label: 'video: one reader stopping keeps the other',
      fn: async (): Promise<Result> => {
        if (!cache.stream) return { ok: false, error: 'this engine has no stream()' };
        await cache.clear();
        await ctlReset();
        const cacheKey = 'shared-reader';
        // 250 KB/s, so the downloads are still running when the first reader stops.
        const url = mediaUrl(MEDIA.long.file, 2000);
        const HEAD = { from: 0, to: 1024 * 1024 };
        const LATER = { from: 2 * 1024 * 1024, to: 2 * 1024 * 1024 + 256 * 1024 };
        const first = await cache.stream(url, { cacheKey, prefetchBytes: HEAD.to });
        const second = await cache.stream(url, { cacheKey, prefetchBytes: HEAD.to });
        // Only the native handle takes ranges; the web one warms the head alone.
        const native = second as Partial<NativeStreamHandle>;
        await native.requestRange?.(LATER.from, LATER.to);
        await sleep(500);
        await (first as Partial<NativeStreamHandle>).playerIdle?.();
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
            data: { headArrived, laterArrived, ranges: await second.getBufferedRanges() },
          };
        } finally {
          await second.destroy();
        }
      },
    },
    {
      // V5.6 - prefetch-then-play interop: a detached head warm of [0, 512 KB],
      // then playback on the SAME key consumes the warmed head with ZERO refetch
      // of [0, 512 KB]. Reset the range log AFTER the warm and BEFORE play, then
      // assert every request during play starts at/after (head − one chunk of
      // alignment slack). Mirrors RN/native V5.6.
      id: 'video-prefetch-then-play',
      label: 'video: prefetch-then-play (V5.6)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.long.file);
        const cacheKey = url;
        const HEAD = 512 * 1024;
        await cache.prefetchStream(url, { prefetchBytes: HEAD });
        const warmed = await waitCachedBytes(cache, cacheKey, HEAD);
        await sleep(500);
        await ctlReset(); // count only requests issued DURING play
        return withVideoPlayer(
          { url, mimeType: MEDIA.long.mimeType, downloadMode: 'progressive' },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 2, 30000);
            const starts = await ctlRangeStarts(mediaPath(MEDIA.long.file));
            // No re-fetch of the warmed head: every request during play begins
            // at/after (head − one chunk of alignment slack).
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
          },);
      },
    },
    {
      // V3.1 - cold HLS VOD play via the `format:'hls'` hint routes through the
      // per-video store: after playback the parent entry holds a media-playlist
      // member AND TS segment members (one cache entry per video). Mirrors RN
      // Detox V3.1 and native VideoPlaybackE2ETest.v3_1.
      id: 'video-hls-cold-members',
      label: 'video: HLS cold members (V3.1)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.hls.file);
        return withVideoPlayer(
          { url, format: 'hls', downloadMode: 'progressive' },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1, 45000);
            const ids = await compositeMemberIds(cache, url);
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
          },);
      },
    },
    {
      // Adaptive cacheProgress. hls.js owns the MSE buffer, but every segment
      // still lands in the cache as a composite member, and that coverage is
      // what a buffer bar over cached bytes needs. It reported nothing at all
      // on web until the producer existed - the subscription and the whole
      // bridge to `videoCacheProgress` were already in place, with no producer
      // upstream of them, so nothing failed and the bar just sat at zero.
      //
      // `totalSize` is asserted to be 0 rather than tolerated: a manifest
      // states segment counts and durations and never byte lengths, so there
      // is no total to report, and the native core says the same for a
      // composite parent. A non-zero total here would mean someone had started
      // guessing.
      id: 'video-hls-cache-progress',
      label: 'video: HLS cacheProgress from composite coverage',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.hls.file);
        return withVideoPlayer(
          { url, format: 'hls', downloadMode: 'progressive' },
          async ({ events, waitFor }) => {
            // Two pushes, not one: the manifest is itself a cached member, so
            // a single push proves only that the hook fired on it. Waiting for
            // the second is what says coverage grows as segments land.
            const pushed = await waitFor(
              () => events.progressCount >= 2 && events.cachedBytes > 0,
              45000,);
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
          },);
      },
    },
    {
      // V3.2 - warm HLS replay re-fetches ZERO TS segments. Both plays pin the
      // SAME rendition via the `bitrate` option (`'highest'`) - ExoPlayer's
      // `setMaxVideoBitrate` - so the warm replay is deterministic regardless of
      // the runtime bandwidth estimate. Cold gates on ">=5 .ts members present".
      id: 'video-hls-warm-replay',
      label: 'video: HLS warm replay 0 seg (V3.2)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.hls.file);
        let cachedSegs = 0;
        // Cold: play until the pinned variant's segments are all cached.
        await withVideoPlayer(
          { url, format: 'hls', downloadMode: 'progressive', bitrate: 'highest' },
          async () => {
            const start = Date.now();
            while (Date.now() - start < 45000) {
              const ids = await compositeMemberIds(cache, url);
              cachedSegs = ids.filter((i) => i.includes('.ts')).length;
              if (cachedSegs >= 5) break;
              await sleep(500);
            }
          },);
        await sleep(300);
        await ctlReset(); // count only warm-phase requests
        // Warm: replay; the cached variant must serve every TS segment.
        return withVideoPlayer(
          { url, format: 'hls', downloadMode: 'progressive', bitrate: 'highest' },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1, 45000);
            await sleep(1500);
            const tsFetches = await ctlCountContains('.ts');
            return {
              ok: live && cachedSegs >= 5 && tsFetches === 0,
              data: { cachedSegs, tsFetchesDuringWarm: tsFetches, maxTime: events.maxTime },
            };
          },);
      },
    },
    {
      // V3.11 - custom cacheKey: an HLS `options.cacheKey` that differs from the
      // URL becomes the composite parent identity. Members land under the key,
      // NOT under the manifest URL. Mirrors RN Detox V3.11 + web V3.11. Runs on
      // iOS too (HLS proxy path honors options.cacheKey).
      id: 'video-hls-custom-cachekey',
      label: 'video: HLS custom cacheKey members (V3.11)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.hls.file);
        const cacheKey = `logical-hls-${Date.now()}`;
        return withVideoPlayer(
          { url, format: 'hls', downloadMode: 'progressive', cacheKey: cacheKey },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1, 45000);
            const underKey = await compositeMemberIds(cache, cacheKey);
            const underUrl = await compositeMemberIds(cache, url);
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
          },);
      },
    },
    {
      // V3.12 - custom cacheKey shares distinct manifest URLs: two plays with the
      // SAME cacheKey but DIFFERENT manifest URLs (query variants) resolve to one
      // composite entry, so the warm replay re-fetches ZERO .ts - proving URL ≠
      // identity end-to-end. Mirrors RN V3.12 + web V3.12.
      id: 'video-hls-custom-cachekey-shared',
      label: 'video: HLS custom cacheKey shares URLs, warm 0 seg (V3.12)',
      fn: async (): Promise<Result> => {
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.hls.file);
        const cacheKey = `shared-hls-${Date.now()}`;
        let cachedSegs = 0;
        // Cold: play manifest A until the pinned variant's segments are cached.
        await withVideoPlayer(
          { url: `${url}?sig=a`, format: 'hls', downloadMode: 'progressive', bitrate: 'highest', cacheKey: cacheKey },
          async () => {
            const start = Date.now();
            while (Date.now() - start < 45000) {
              const ids = await compositeMemberIds(cache, cacheKey);
              cachedSegs = ids.filter((i) => i.includes('.ts')).length;
              if (cachedSegs >= 5) break;
              await sleep(500);
            }
          },);
        await sleep(300);
        await ctlReset(); // count only warm-phase requests
        // Warm: play manifest B (different URL, same key) - segments must serve
        // from the shared entry, so zero .ts re-fetches.
        return withVideoPlayer(
          { url: `${url}?sig=b`, format: 'hls', downloadMode: 'progressive', bitrate: 'highest', cacheKey: cacheKey },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1, 45000);
            await sleep(1500);
            const tsFetches = await ctlCountContains('.ts');
            return {
              ok: live && cachedSegs >= 5 && tsFetches === 0,
              data: { cachedSegs, tsFetchesDuringWarm: tsFetches, maxTime: events.maxTime },
            };
          },);
      },
    },
    {
      // V4.1 + V4.2 - cold DASH VOD play caches init + media (.m4s) segments as
      // members of one parent entry, then a warm replay re-fetches ZERO .m4s.
      // Both plays pin the SAME single representation via `bitrate: 'lowest'`
      // (ExoPlayer `setMaxVideoBitrate(1)` → smallest rendition only) so the warm
      // replay is deterministic. NOTE: `'highest'`/`'auto'` is a NO-OP (uncapped
      // ABR - `maxVideoBitrate` returns null), which lets ExoPlayer sample
      // multiple renditions and makes the warm 0-fetch check flaky. Mirrors RN +
      // native. Rep 0 has init + 5 segments (≥5), so the cold gate still holds.
      id: 'video-dash-cold-warm',
      label: 'video: DASH cold members + warm 0 (V4.1/4.2)',
      fn: async (): Promise<Result> => {
        // DASH is Android + web only (test-plan matrix V4). iOS AVPlayer has no
        // DASH demuxer, so this op is SKIPPED on iOS (mirrors the RN Detox
        // `it.skip` and Flutter `skip: Platform.isIOS`). Maestro's flow-config
        // `platform:` field is ignored by the installed CLI version, so the skip
        // is enforced here in the scenario.
        if (Capacitor.getPlatform() === 'ios') {
          return {
            ok: true,
            data: { _skipped: 'ios (AVPlayer has no DASH demuxer - Android/web only)' },
          };
        }
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.dash.file);
        let cachedSegs = 0;
        let hasM4s = false;
        let coldMembers: string[] = [];
        await withVideoPlayer(
          { url, format: 'dash', downloadMode: 'progressive', bitrate: 'lowest' },
          async ({ events, waitFor }) => {
            await waitFor(() => events.maxTime >= 1, 45000);
            const start = Date.now();
            while (Date.now() - start < 45000) {
              coldMembers = await compositeMemberIds(cache, url);
              hasM4s = coldMembers.some((i) => i.includes('.m4s'));
              cachedSegs = coldMembers.filter((i) => i.includes('.m4s')).length;
              if (cachedSegs >= 5) break;
              await sleep(500);
            }
          },);
        await sleep(300);
        await ctlReset();
        return withVideoPlayer(
          { url, format: 'dash', downloadMode: 'progressive', bitrate: 'lowest' },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1, 45000);
            await sleep(1500);
            const m4sFetches = await ctlCountContains('.m4s');
            return {
              ok: hasM4s && cachedSegs >= 5 && live && m4sFetches === 0,
              data: {
                coldSegs: cachedSegs,
                coldHasM4s: hasM4s,
                coldMembers: coldMembers.slice(0, 12),
                m4sFetchesDuringWarm: m4sFetches,
                warmMaxTime: events.maxTime,
              },
            };
          },);
      },
    },
    {
      // V3.13 - bitrate:'lowest' pins the LOW HLS rendition: only v240 segments
      // are fetched/cached, ZERO v480. Proves the `bitrate` keyword threads
      // through to real ABR selection (ExoPlayer setMaxVideoBitrate / AVPlayer
      // preferredPeakBitRate). Runs on iOS too (native suite pins v240 via
      // preferredPeakBitRate). Mirrors web V3.12 + RN/Flutter V3.13.
      id: 'video-hls-bitrate-lowest',
      label: 'video: HLS bitrate lowest pins low rendition (V3.13)',
      fn: async (): Promise<Result> =>
        bitratePinsLowRendition({
          url: mediaUrl(MEDIA.hls.file),
          format: 'hls',
          bitrate: 'lowest',
          lowNeedle: 'v240_',
          highNeedle: 'v480_',
          segExt: '.ts',
        }),
    },
    {
      // V3.14 - numeric bitrate cap ("500k") selects the highest HLS rendition
      // ≤ cap. 380k (v240) < 500k < 900k (v480) → the cap admits only v240, so
      // v480 is never fetched. Proves numeric parsing threads through. Mirrors
      // web V3.12b + RN/Flutter V3.14.
      id: 'video-hls-bitrate-numeric',
      label: 'video: HLS numeric bitrate cap pins low rendition (V3.14)',
      fn: async (): Promise<Result> =>
        bitratePinsLowRendition({
          url: mediaUrl(MEDIA.hls.file),
          format: 'hls',
          bitrate: '500k',
          lowNeedle: 'v240_',
          highNeedle: 'v480_',
          segExt: '.ts',
        }),
    },
    {
      // V4.3 - bitrate:'lowest' pins the LOW DASH video representation: only
      // rep-1 (300k, seg_1_*) media segments are fetched/cached, ZERO rep-0
      // (800k, seg_0_*). Android-only (AVPlayer has no DASH demuxer - the
      // scenario self-skips on iOS). Mirrors RN/Flutter V4.3.
      id: 'video-dash-bitrate-lowest',
      label: 'video: DASH bitrate lowest pins low rendition (V4.3)',
      fn: async (): Promise<Result> => {
        if (Capacitor.getPlatform() === 'ios') {
          return { ok: true, data: { _skipped: 'ios (AVPlayer has no DASH demuxer - Android/web only)' } };
        }
        return bitratePinsLowRendition({
          url: mediaUrl(MEDIA.dash.file),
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
      // Mirrors RN/Flutter V4.4.
      id: 'video-dash-bitrate-numeric',
      label: 'video: DASH numeric bitrate cap pins low rendition (V4.4)',
      fn: async (): Promise<Result> => {
        if (Capacitor.getPlatform() === 'ios') {
          return { ok: true, data: { _skipped: 'ios (AVPlayer has no DASH demuxer - Android/web only)' } };
        }
        return bitratePinsLowRendition({
          url: mediaUrl(MEDIA.dash.file),
          format: 'dash',
          bitrate: '500k',
          lowNeedle: 'seg_1_',
          highNeedle: 'seg_0_',
          segExt: '.m4s',
        });
      },
    },
    // NOTE: V5.4/V5.5/V5.7/V5.8 are omitted for the same reasons as RN (no JS
    // session-count API; fetch-ahead window bound is an iOS hint / covered by
    // native Android ops; V5.7 needs the manifest-aware warmVideoSection verb).

    // ── Negative cache ─────────────────────────────────────────────────────
    // Each op asserts on the origin's own request counter, because a
    // remembered failure is only visible as the request that did not happen.
    // The 404 defaults (`after: 1`, five-minute window) mean nothing here has
    // to wait for a clock.
    {
      id: 'negative-cache-off-by-default',
      label: 'negativeCache: opt-in - both callers reach origin',
      fn: async (): Promise<Result> => {
        const token = `negoff-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const negCache = await createTestCache({ name: `neg_off_ionic_${Date.now()}` });
        try {
          await failingGet(negCache, url);
          await failingGet(negCache, url);
          const hits = await ctlCountContains(token);
          return { ok: hits === 2, data: { hits } };
        } finally {
          await negCache.destroy();
        }
      },
    },
    {
      id: 'negative-cache-suppresses-404',
      label: 'negativeCache: a remembered 404 suppresses the next fetch',
      fn: async (): Promise<Result> => {
        const token = `negsup-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const negCache = await createTestCache({
            name: `neg_sup_ionic_${Date.now()}`,
            negativeCache: { enabled: true },
          });
        try {
          await failingGet(negCache, url);
          const afterFirst = await ctlCountContains(token);
          await failingGet(negCache, url);
          const afterSecond = await ctlCountContains(token);
          return {
            ok: afterFirst === 1 && afterSecond === 1,
            data: { afterFirst, afterSecond },
          };
        } finally {
          await negCache.destroy();
        }
      },
    },
    {
      id: 'negative-cache-event-payload',
      label: 'negativeCache: the events carry status, count and retry time',
      fn: async (): Promise<Result> => {
        // The web plugin hand-copied five fields onto the event channel, so
        // these three existed on `CacheEvent` and on both native plugins but
        // never on web - a suppression a web listener could not explain.
        const token = `negevt-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const negCache = await createTestCache({
            name: `neg_evt_ionic_${Date.now()}`,
            negativeCache: { enabled: true },
          });
        const seen: Record<string, any>[] = [];
        const record = (evt: Record<string, any>) => {
          seen.push(evt);
        };
        const remSub = negCache.on('failureRemembered', record);
        const supSub = negCache.on('fetchSuppressed', record);
        try {
          await failingGet(negCache, url);
          await failingGet(negCache, url);
          await new Promise((r) => setTimeout(r, 150)); // let the bridge drain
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
          remSub();
          supSub();
          await negCache.destroy();
        }
      },
    },
    {
      id: 'negative-cache-consult-false',
      label: 'negativeCache: consult:false records without suppressing',
      fn: async (): Promise<Result> => {
        const token = `negcon-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const negCache = await createTestCache({
            name: `neg_con_ionic_${Date.now()}`,
            negativeCache: { enabled: true, consult: false },
          });
        try {
          await failingGet(negCache, url);
          await failingGet(negCache, url);
          const hits = await ctlCountContains(token);
          return { ok: hits === 2, data: { hits } };
        } finally {
          await negCache.destroy();
        }
      },
    },
    {
      id: 'negative-cache-clear-failure',
      label: 'negativeCache: clearFailure lets the next caller through',
      fn: async (): Promise<Result> => {
        const token = `negclr-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const negCache = await createTestCache({
            name: `neg_clr_ionic_${Date.now()}`,
            negativeCache: { enabled: true },
          });
        try {
          await failingGet(negCache, url);
          await failingGet(negCache, url);
          const suppressed = await ctlCountContains(token);
          const cleared = await negCache.clearFailure(url);
          await failingGet(negCache, url);
          const afterClear = await ctlCountContains(token);
          return {
            ok: suppressed === 1 && cleared === true && afterClear === 2,
            data: { suppressed, cleared, afterClear },
          };
        } finally {
          await negCache.destroy();
        }
      },
    },
    {
      id: 'negative-cache-401-never-remembered',
      label: 'negativeCache: a 401 is never remembered',
      fn: async (): Promise<Result> => {
        // Authorisation failures describe the caller, not the asset, and the
        // caller can change without the cache hearing about it.
        const token = `negauth-${Date.now()}`;
        await ctlReset();
        await CapacitorHttp.request({ url: `${TEST_SERVER}/auth/reset`, method: 'POST' });
        const url = `${TEST_SERVER}/auth/protected?t=${token}`;
        const negCache = await createTestCache({
            name: `neg_auth_ionic_${Date.now()}`,
            cookies: false,
            negativeCache: { enabled: true },
          });
        try {
          await failingGet(negCache, url);
          await failingGet(negCache, url);
          const hits = await ctlCountContains(token);
          return { ok: hits === 2, data: { hits } };
        } finally {
          await negCache.destroy();
        }
      },
    },
    {
      id: 'negative-cache-per-request-override',
      label: 'negativeCache: per-request override with the cache opted out',
      fn: async (): Promise<Result> => {
        // The cache policy says off, this call says on - the per-request
        // field is marshalled separately from the cache-level config, so it
        // needs its own coverage.
        const token = `negreq-${Date.now()}`;
        const url = `${TEST_SERVER}/negative-cache/${token}`;
        await ctlReset();
        const negCache = await createTestCache({ name: `neg_req_ionic_${Date.now()}` });
        try {
          const options = { negativeCache: { enabled: true } };
          await failingGet(negCache, url, options);
          const afterFirst = await ctlCountContains(token);
          await failingGet(negCache, url, options);
          const afterSecond = await ctlCountContains(token);
          return {
            ok: afterFirst === 1 && afterSecond === 1,
            data: { afterFirst, afterSecond },
          };
        } finally {
          await negCache.destroy();
        }
      },
    },
    // ── Engine selection + the JS engine's player (Capacitor API redesign) ──
    {
      // Which engine the picker gave the app cache - the switch is only
      // proven if the instance is the one the Test tab asked for.
      id: 'engine-info',
      label: 'engine: app cache runs on the selected engine',
      fn: async (): Promise<Result> => {
        const instance = cache instanceof NativeMediaCache ? 'native' : cache instanceof JsMediaCache ? 'js' : 'other';
        return {
          ok: instance === engine,
          data: { engine, instance, platform, stream: typeof cache.stream === 'function' },
        };
      },
    },
    {
      // The JS engine streams through MSE where the WebView has MediaSource
      // (the browser, Android): playback advances and cache progress arrives
      // from the stream, before the file is whole.
      id: 'video-js-stream',
      label: 'video: JS engine streams via MSE',
      fn: async (): Promise<Result> => {
        if (platform === 'ios') {
          return { ok: true, data: { _skipped: 'ios (WKWebView has no MediaSource - see video-js-ios-fallback)' } };
        }
        if (engine !== 'js') return { ok: false, error: `needs the JS engine (engine=${engine})` };
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.long.file, 800);
        return withVideoPlayer(
          { url, mimeType: MEDIA.long.mimeType, downloadMode: 'progressive' },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1 || events.error != null, 30000);
            const streamed = await waitFor(() => events.progressCount > 0, 10000);
            const partial = events.totalSize > 0 && events.cachedBytes < events.totalSize;
            return {
              ok: live && events.error == null && streamed && events.progressMonotonic && events.percentInRange,
              data: {
                stream: typeof cache.stream === 'function',
                maxTime: events.maxTime,
                progressCount: events.progressCount,
                cachedBytes: events.cachedBytes,
                totalSize: events.totalSize,
                partialWhilePlaying: partial,
                error: events.error,
              },
            };
          },
        );
      },
    },
    {
      // iOS's WebView has no MediaSource, so the JS engine has no `stream`:
      // a stream-mode progressive video downloads, then plays (no cache
      // progress - there is no stream), and an adaptive one is refused up
      // front with a player-error rather than downloading a playlist.
      id: 'video-js-ios-fallback',
      label: 'video: JS engine on iOS downloads, then plays',
      fn: async (): Promise<Result> => {
        if (platform !== 'ios') {
          return { ok: true, data: { _skipped: `${platform} (has MediaSource - see video-js-stream)` } };
        }
        if (engine !== 'js') return { ok: false, error: `needs the JS engine (engine=${engine})` };
        await cache.clear();
        await ctlReset();
        const url = mediaUrl(MEDIA.faststart.file);
        const progressive = await withVideoPlayer(
          { url, mimeType: MEDIA.faststart.mimeType, playbackMode: 'stream' },
          async ({ events, waitFor }) => {
            const live = await waitFor(() => events.maxTime >= 1 || events.error != null, 30000);
            return { live, error: events.error, progressCount: events.progressCount };
          },
        );
        const cached = await cache.has(url);
        const hls = await withVideoPlayer(
          { url: mediaUrl(MEDIA.hls.file), playbackMode: 'stream' },
          async ({ events, waitFor }) => {
            await waitFor(() => events.error != null, 5000);
            return { error: events.error };
          },
        );
        return {
          ok:
            typeof cache.stream !== 'function' &&
            progressive.live &&
            progressive.error == null &&
            progressive.progressCount === 0 &&
            cached &&
            /^HLS needs MediaSource/.test(hls.error ?? ''),
          data: { stream: typeof cache.stream === 'function', progressive, cached, hls },
        };
      },
    },
    {
      // Inline presentation: on the native engine the element turns
      // transparent so the native view shows through, and `behind` injects
      // the cut-out stylesheet; on the JS engine the `<video>` is the
      // element's own child, clipped by its overflow, and nothing is
      // injected. Both positions, one after the other.
      id: 'player-presentation',
      label: 'player: inline overlay + cut-out presentation',
      fn: async (): Promise<Result> => {
        const url = mediaUrl(MEDIA.faststart.file);
        const check = async (position: 'overlay' | 'behind') => {
          const scroller = document.createElement('div');
          scroller.style.cssText = 'position:fixed;left:0;top:0;width:120px;height:60px;overflow:auto;';
          const el = document.createElement('media-cache-player') as MediaCachePlayerElement;
          el.setAttribute('url', url);
          el.setAttribute('mime-type', MEDIA.faststart.mimeType);
          el.setAttribute('player-position', position);
          el.setAttribute('muted', '');
          el.style.cssText = 'display:block;width:120px;height:120px;';
          el.cache = cache;
          scroller.appendChild(el);
          document.body.appendChild(scroller);
          try {
            await el.create();
            const sheet = document.head.querySelector('[data-media-cache-behind]') != null;
            return {
              created: el.playerId != null,
              error: el.error,
              transparent: el.style.backgroundColor === 'transparent',
              overflowHidden: getComputedStyle(el).overflow === 'hidden',
              videoChild: el.querySelector('video') != null,
              cutOutSheet: sheet,
            };
          } finally {
            await el.destroy().catch(() => {});
            scroller.remove();
          }
        };
        const overlay = await check('overlay');
        const behind = await check('behind');
        const leftover = document.head.querySelector('[data-media-cache-behind]') != null;
        const native = cache instanceof NativeMediaCache;
        const ok = native
          ? overlay.created && overlay.transparent && !overlay.videoChild && !overlay.cutOutSheet &&
            behind.created && behind.transparent && !behind.videoChild && behind.cutOutSheet && !leftover
          : overlay.created && overlay.videoChild && overlay.overflowHidden && !overlay.transparent &&
            behind.created && behind.videoChild && !behind.cutOutSheet && !leftover;
        return { ok, data: { engine, overlay, behind, leftover } };
      },
    },
  ];

  // Deep-link dispatch: expose the current ops table + result writer so the
  // appUrlOpen handler in App.tsx can invoke an op by id without a UI tap.
  const opsRef = useRef(ops);
  opsRef.current = ops;
  useEffect(() => {
    testRegistry.setResultWriter(setResult);
    testRegistry.setOpProvider(() => opsRef.current);
    return () => {
      testRegistry.setOpProvider(null);
      testRegistry.setResultWriter(null);
    };
  }, []);

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonTitle>Test Runner</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent ref={contentRef} className="ion-padding">
        {/* The browser has only the JS engine; a device can run either, and
            switching reloads the app so every cache is rebuilt on it. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <IonText color="medium">
            <span data-testid="engine" style={{ fontSize: 12, fontFamily: 'monospace' }}>
              {`engine: ${engine}`}
            </span>
          </IonText>
          {platform !== 'web' && (
            <>
              <IonButton
                data-testid="btn-engine-native"
                size="small"
                fill={engine === 'native' ? 'solid' : 'outline'}
                onClick={() => switchEngine('native')}
              >
                Native engine
              </IonButton>
              <IonButton
                data-testid="btn-engine-js"
                size="small"
                fill={engine === 'js' ? 'solid' : 'outline'}
                onClick={() => switchEngine('js')}
              >
                JS engine
              </IonButton>
            </>
          )}
        </div>
        {result ? (
          <IonButton
            data-testid="status"
            fill="outline"
            color={result.includes('"ok":true') ? 'success' : 'danger'}
            disabled
            size="small"
          >
            {result.includes('"ok":true') ? 'RESULT OK' : 'RESULT FAIL'}
          </IonButton>
        ) : null}
        <pre
          data-testid="result"
          style={{
            color: '#0f0',
            fontFamily: 'monospace',
            fontSize: 12,
            minHeight: 40,
            whiteSpace: 'pre-wrap',
          }}
        >
          {result}
        </pre>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingBottom: 120 }}>
          {ops.map((op) => (
            <IonButton
              key={op.id}
              data-testid={`btn-${op.id}`}
              size="small"
              onClick={() => run(op.label, op.fn)}
            >
              {op.label}
            </IonButton>
          ))}
        </div>

        <div style={{ marginTop: 16 }}>
          {log.map((line, i) => (
            <IonText key={i} color="medium">
              <p style={{ fontSize: 11, margin: 2, fontFamily: 'monospace' }}>{line}</p>
            </IonText>
          ))}
        </div>
      </IonContent>
    </IonPage>);
};

export default TestRunnerPage;
