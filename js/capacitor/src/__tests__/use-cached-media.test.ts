// @vitest-environment jsdom
/**
 * Unit tests for the framework-agnostic `watchMedia` reactive primitive.
 *
 * Drives a fake `MediaCachePlugin` (vitest mocks for every method the watcher
 * touches) so we can simulate the full lifecycle without a real native bridge:
 *   1. initial fetch + version derivation
 *   2. `entryRevalidated` event → re-fetch with `cache-only` → flipped version
 *   3. ignored events (wrong cacheId / wrong key / wrong type)
 *   4. error surfacing
 *   5. URI fragment stamping (with + without pre-existing fragment)
 *   6. destroy() detaches both the JS broadcast handler and the native filter
 *   7. refresh() forces a cache-only re-emit on demand
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';

import {
  watchMedia,
  stampUri,
  deriveVersion,
  type CachedMediaState,
} from '../use-cached-media';
import { NativeMediaCache } from '../native-media-cache';
import { silentLog } from '../logging';
import type {
  CachedMedia,
  CacheEntry,
  MediaCacheEventPayload,
  MediaCachePlugin,
} from '../definitions';

const URL_A = 'https://cdn.example.com/photo.jpg';
const CACHE_ID = 'cache-1';
const KEY = URL_A;

function makeResult(overrides: Partial<CachedMedia> = {}): CachedMedia {
  return {
    src: 'file:///cache/photo.jpg',
    fromCache: true,
    sizeBytes: 1024,
    cacheKey: KEY,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey: KEY,
    url: URL_A,
    totalSize: 1024,
    cachedBytes: 1024,
    complete: true,
    createdAt: 1700000000,
    lastAccessedAt: 1700001000,
    expiresAt: 0,
    ...overrides,
  };
}

interface Harness {
  plugin: MediaCachePlugin;
  /** A real instance over the fake plugin - the watcher takes one of these. */
  cache: NativeMediaCache;
  emitNativeEvent: (evt: MediaCacheEventPayload) => void;
  pluginListenerRemove: ReturnType<typeof vi.fn>;
  removeCacheListener: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: {
  result?: CachedMedia | null | (() => CachedMedia | null);
  entry?: CacheEntry | null | (() => CacheEntry | null);
  getThrows?: Error;
  registerListenerThrows?: boolean;
}): Harness {
  const eventListeners: Array<(e: MediaCacheEventPayload) => void> = [];
  const pluginListenerRemove = vi.fn().mockResolvedValue(undefined);
  const removeCacheListener = vi.fn().mockResolvedValue(undefined);

  const plugin = {
    get: vi.fn(async () => {
      if (opts.getThrows) throw opts.getThrows;
      const r = typeof opts.result === 'function' ? opts.result() : opts.result;
      return r === undefined ? makeResult() : r;
    }),
    getEntry: vi.fn(async () => {
      const e = typeof opts.entry === 'function' ? opts.entry() : opts.entry;
      return e === undefined ? makeEntry() : e;
    }),
    on: vi.fn(async () => {
      if (opts.registerListenerThrows) throw new Error('not supported');
      return { listenerId: 'native-listener-1' };
    }),
    removeCacheListener,
    addListener: vi.fn(async (_name: string, fn: (e: MediaCacheEventPayload) => void) => {
      eventListeners.push(fn);
      return {
        remove: async () => {
          // Actually detach, so a handler the instance took back off cannot
          // keep receiving events here and hide a leak.
          const at = eventListeners.indexOf(fn);
          if (at >= 0) eventListeners.splice(at, 1);
          return pluginListenerRemove();
        },
      };
    }),
  } as unknown as MediaCachePlugin;

  return {
    plugin,
    cache: new NativeMediaCache({ plugin, cacheId: CACHE_ID, log: silentLog }),
    pluginListenerRemove,
    removeCacheListener,
    emitNativeEvent: (evt) => {
      for (const l of eventListeners) l(evt);
    },
  };
}

/** Wait for any queued microtasks to flush. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('stampUri', () => {
  it('appends #v=<version> to a clean URI', () => {
    expect(stampUri('file:///cache/x.bin', 'abc')).toBe('file:///cache/x.bin#v=abc');
  });
  it('replaces an existing fragment', () => {
    expect(stampUri('file:///cache/x.bin#v=old', 'new')).toBe('file:///cache/x.bin#v=new');
  });
  it('encodes special characters in the version', () => {
    expect(stampUri('https://cdn/foo', 'a:b c')).toBe('https://cdn/foo#v=a%3Ab%20c');
  });
  it('passes empty input through', () => {
    expect(stampUri('', 'x')).toBe('');
  });
});

describe('deriveVersion', () => {
  it('uses cachedBytes:lastAccessedAt when entry is present', () => {
    expect(deriveVersion(makeEntry({ cachedBytes: 50, lastAccessedAt: 999 }), null)).toBe('50:999');
  });
  it('falls back to sizeBytes:0 when only result is available', () => {
    expect(deriveVersion(null, makeResult({ sizeBytes: 77 }))).toBe('77:0');
  });
  it('returns null when both are absent', () => {
    expect(deriveVersion(null, null)).toBeNull();
  });
});

describe('watchMedia', () => {
  let listener: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listener = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('initial state is loading=true when url is provided', () => {
    const { plugin, cache } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    const s = w.getSnapshot();
    expect(s.loading).toBe(true);
    expect(s.status).toBe('downloading');
    expect(s.src).toBeNull();
  });

  it('initial state is loading=false when url is null/undefined', () => {
    const { plugin, cache } = makeHarness({});
    const w = watchMedia(cache, null);
    const s = w.getSnapshot();
    expect(s.loading).toBe(false);
    expect(s.status).toBe('idle');
    expect(plugin.get).not.toHaveBeenCalled();
  });

  it('emits resolved snapshot with stamped src + version after initial fetch', async () => {
    const { plugin, cache } = makeHarness({
      result: makeResult({ sizeBytes: 2048 }),
      entry: makeEntry({ cachedBytes: 2048, lastAccessedAt: 5000 }),
    });
    const w = watchMedia(cache, URL_A);
    const unsub = w.subscribe(listener);
    await flush();
    await flush();

    const s = w.getSnapshot();
    expect(s.loading).toBe(false);
    expect(s.status).toBe('cached');
    expect(s.error).toBeNull();
    expect(s.version).toBe('2048:5000');
    expect(s.src).toBe('file:///cache/photo.jpg#v=2048%3A5000');
    expect(s.entry).not.toBeNull();
    expect(s.entry?.sizeBytes).toBe(2048);
    expect(typeof s.entry?.data).toBe('function');
    expect(typeof s.entry?.text).toBe('function');
    expect(typeof s.entry?.json).toBe('function');
    expect(listener).toHaveBeenCalled();
    unsub();
    await w.destroy();
  });

  it('walks status through downloading → cached → revalidating → revalidated on a 200 byte swap', async () => {
    let entryCall = 0;
    const { plugin, cache, emitNativeEvent } = makeHarness({
      result: makeResult({ sizeBytes: 100 }),
      entry: () => {
        entryCall += 1;
        return entryCall === 1
          ? makeEntry({ cachedBytes: 100, lastAccessedAt: 1000 })
          : makeEntry({ cachedBytes: 200, lastAccessedAt: 2000 });
      },
    });

    const seen: string[] = [];
    const w = watchMedia(cache, URL_A);
    expect(w.getSnapshot().status).toBe('downloading');
    w.subscribe(() => {
      seen.push(w.getSnapshot().status);
    });
    await flush();
    await flush();
    expect(w.getSnapshot().status).toBe('cached');

    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'entryRevalidated',
      cacheKey: KEY,
      sizeBytes: 200,
      percent: 0,
    });
    await flush();
    await flush();
    await flush();

    expect(seen).toContain('cached');
    expect(seen).toContain('revalidating');
    expect(seen).toContain('revalidated');
    expect(w.getSnapshot().status).toBe('revalidated');
    await w.destroy();
  });

  it('reverts to cached (not revalidated) when revalidation produces no version change (304 TTL refresh)', async () => {
    const { plugin, cache, emitNativeEvent } = makeHarness({
      result: makeResult({ sizeBytes: 100 }),
      entry: makeEntry({ cachedBytes: 100, lastAccessedAt: 1000 }),
    });

    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    expect(w.getSnapshot().status).toBe('cached');

    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'entryRevalidated',
      cacheKey: KEY,
      sizeBytes: 0,
      percent: 0,
    });
    await flush();
    await flush();
    await flush();

    expect(w.getSnapshot().status).toBe('cached');
    await w.destroy();
  });

  it('surfaces status="error" when plugin.get throws', async () => {
    const { plugin, cache } = makeHarness({ getThrows: new Error('network down') });
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    expect(w.getSnapshot().status).toBe('error');
    expect(w.getSnapshot().error).toBeInstanceOf(Error);
    expect(w.getSnapshot().error?.message).toBe('network down');
    await w.destroy();
  });

  it('surfaces status="idle" when plugin.get returns null', async () => {
    const { plugin, cache } = makeHarness({ result: null });
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    expect(w.getSnapshot().status).toBe('idle');
    await w.destroy();
  });

  it('forwards user options on the initial fetch', async () => {
    const { plugin, cache } = makeHarness({});
    const w = watchMedia(cache, URL_A, {
      strategy: 'stale-while-revalidate',
      cacheKey: 'custom',
    });
    await flush();
    await flush();
    expect(plugin.get).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheId: CACHE_ID,
        url: URL_A,
        options: expect.objectContaining({
          strategy: 'stale-while-revalidate',
          cacheKey: 'custom',
        }),
      }),
    );
    await w.destroy();
  });

  it('re-emits with flipped version after entryRevalidated for matching key', async () => {
    let entryCall = 0;
    const { plugin, cache, emitNativeEvent } = makeHarness({
      result: () =>
        entryCall === 0
          ? makeResult({ sizeBytes: 100 })
          : makeResult({ sizeBytes: 200 }),
      entry: () => {
        entryCall += 1;
        return entryCall === 1
          ? makeEntry({ cachedBytes: 100, lastAccessedAt: 1000 })
          : makeEntry({ cachedBytes: 200, lastAccessedAt: 2000 });
      },
    });

    const w = watchMedia(cache, URL_A);
    w.subscribe(listener);
    await flush();
    await flush();
    const initial = w.getSnapshot();
    expect(initial.version).toBe('100:1000');
    listener.mockClear();

    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'entryRevalidated',
      cacheKey: KEY,
      sizeBytes: 200,
      percent: 0,
    });
    await flush();
    await flush();
    await flush();

    const after = w.getSnapshot();
    expect(after.version).toBe('200:2000');
    expect(after.version).not.toBe(initial.version);
    expect(after.src?.startsWith('file:///cache/photo.jpg#v=')).toBe(true);
    expect(after.src).not.toBe(initial.src);
    expect(listener).toHaveBeenCalled();
    await w.destroy();
  });

  it('does not call plugin.get on revalidation; reads metadata via getEntry only', async () => {
    // Earlier versions re-fetched via `cache-only` on every
    // `entryRevalidated`, which fails for the common SWR case where
    // entries carry `Cache-Control: max-age=0` (the strict `cache-only`
    // strategy refuses expired entries even when bytes exist on disk).
    // The watcher now does a metadata-only re-emit: it re-reads the entry
    // via `getEntry` and reuses the path captured during the initial
    // resolve. This avoids the TTL gotcha *and* prevents infinite
    // ping-pong with `stale-while-revalidate` strategies that would fire
    // their own background revalidations on every cache read.
    const { plugin, cache, emitNativeEvent } = makeHarness({});
    const w = watchMedia(cache, URL_A, {
      strategy: 'network-first',
    });
    await flush();
    await flush();
    const getCallsAfterInit = (plugin.get as ReturnType<typeof vi.fn>).mock
      .calls.length;
    const entryCallsAfterInit = (
      plugin.getEntry as ReturnType<typeof vi.fn>
    ).mock.calls.length;
    expect(plugin.get).toHaveBeenLastCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({ strategy: 'network-first' }),
      }),
    );

    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'entryRevalidated',
      cacheKey: KEY,
      sizeBytes: 0,
      percent: 0,
    });
    await flush();
    await flush();

    expect((plugin.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      getCallsAfterInit,
    );
    expect(
      (plugin.getEntry as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(entryCallsAfterInit + 1);
    await w.destroy();
  });

  it('ignores events for other cacheIds', async () => {
    const { plugin, cache, emitNativeEvent } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    const beforeCalls = (plugin.get as ReturnType<typeof vi.fn>).mock.calls.length;

    emitNativeEvent({
      cacheId: 'OTHER-CACHE',
      type: 'entryRevalidated',
      cacheKey: KEY,
      sizeBytes: 0,
      percent: 0,
    });
    await flush();

    expect((plugin.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(beforeCalls);
    await w.destroy();
  });

  it('ignores events for other keys', async () => {
    const { plugin, cache, emitNativeEvent } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    const beforeCalls = (plugin.get as ReturnType<typeof vi.fn>).mock.calls.length;

    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'entryRevalidated',
      cacheKey: 'some-other-key',
      sizeBytes: 0,
      percent: 0,
    });
    await flush();

    expect((plugin.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(beforeCalls);
    await w.destroy();
  });

  it('ignores non-revalidation event types', async () => {
    const { plugin, cache, emitNativeEvent } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    const beforeCalls = (plugin.get as ReturnType<typeof vi.fn>).mock.calls.length;

    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'cacheHit',
      cacheKey: KEY,
      sizeBytes: 0,
      percent: 0,
    });
    emitNativeEvent({
      cacheId: CACHE_ID,
      type: 'downloadCompleted',
      cacheKey: KEY,
      sizeBytes: 0,
      percent: 0,
    });
    await flush();

    expect((plugin.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(beforeCalls);
    await w.destroy();
  });

  it('emits empty resolved state when plugin.get returns null', async () => {
    const { plugin, cache } = makeHarness({ result: null });
    const w = watchMedia(cache, URL_A);
    w.subscribe(listener);
    await flush();
    await flush();
    const s = w.getSnapshot();
    expect(s.loading).toBe(false);
    expect(s.src).toBeNull();
    expect(s.version).toBeNull();
    expect(s.error).toBeNull();
    await w.destroy();
  });

  it('surfaces errors thrown by plugin.get', async () => {
    const err = new Error('network down');
    const { plugin, cache } = makeHarness({ getThrows: err });
    const w = watchMedia(cache, URL_A);
    w.subscribe(listener);
    await flush();
    await flush();
    const s = w.getSnapshot();
    expect(s.loading).toBe(false);
    expect(s.error).toBeInstanceOf(Error);
    expect(s.error?.message).toBe('network down');
    await w.destroy();
  });

  it('falls back to size-only version when getEntry returns null', async () => {
    const { plugin, cache } = makeHarness({
      result: makeResult({ sizeBytes: 333 }),
      entry: null,
    });
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    expect(w.getSnapshot().version).toBe('333:0');
    await w.destroy();
  });

  it('tolerates getEntry throwing - still emits with fallback version', async () => {
    const { plugin, cache } = makeHarness({
      result: makeResult({ sizeBytes: 444 }),
    });
    (plugin.getEntry as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      throw new Error('entry read failed');
    });
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    const s = w.getSnapshot();
    expect(s.version).toBe('444:0');
    expect(s.error).toBeNull();
    await w.destroy();
  });

  it('subscribe returns a working unsubscribe', async () => {
    const { plugin, cache } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    const unsub = w.subscribe(listener);
    await flush();
    await flush();
    expect(listener).toHaveBeenCalled();
    listener.mockClear();
    unsub();
    await w.refresh();
    await flush();
    expect(listener).not.toHaveBeenCalled();
    await w.destroy();
  });

  it('refresh() re-reads entry metadata via getEntry and emits', async () => {
    // refresh() shares the revalidation re-emit path: it never re-issues
    // `plugin.get` (which would loop forever on a `network-first` /
    // `stale-while-revalidate` strategy), only re-reads metadata.
    const { plugin, cache } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    const beforeGetCalls = (plugin.get as ReturnType<typeof vi.fn>).mock.calls
      .length;
    const beforeEntryCalls = (plugin.getEntry as ReturnType<typeof vi.fn>).mock
      .calls.length;

    await w.refresh();

    expect((plugin.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      beforeGetCalls,
    );
    expect(
      (plugin.getEntry as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(beforeEntryCalls + 1);
    await w.destroy();
  });

  it('destroy() detaches plugin listener + removes native filter', async () => {
    const { plugin, cache, pluginListenerRemove, removeCacheListener } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();

    await w.destroy();
    // The unsubscribe `on()` returned is synchronous; the native removal
    // runs behind it.
    await flush();

    expect(pluginListenerRemove).toHaveBeenCalledTimes(1);
    expect(removeCacheListener).toHaveBeenCalledWith({
      cacheId: CACHE_ID,
      listenerId: 'native-listener-1',
    });
  });

  it('destroy() is idempotent', async () => {
    const { plugin, cache, pluginListenerRemove } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();

    await w.destroy();
    await w.destroy();
    await flush();

    expect(pluginListenerRemove).toHaveBeenCalledTimes(1);
  });

  it('destroy() releases the observed key (blob URL revocation on the JS engine)', async () => {
    const { cache } = makeHarness({});
    const release = vi.spyOn(cache, 'release');

    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();

    await w.destroy();
    expect(release).toHaveBeenCalledWith(KEY);
  });

  it('destroy() survives a release that rejects', async () => {
    const { cache } = makeHarness({});
    vi.spyOn(cache, 'release').mockRejectedValue(new Error('gone'));
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();

    await expect(w.destroy()).resolves.toBeUndefined();
  });

  it('destroy() before resolution has no observed key - release not called', async () => {
    const { cache } = makeHarness({});
    const release = vi.spyOn(cache, 'release');

    const w = watchMedia(cache, URL_A);
    await w.destroy(); // no flush - get() has not resolved yet

    expect(release).not.toHaveBeenCalled();
  });

  it('stays usable when the native filter cannot be registered (best-effort)', async () => {
    const { plugin, cache } = makeHarness({ registerListenerThrows: true });
    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();

    // The initial resolution still happened, so the consumer has bytes to bind.
    expect(w.getSnapshot().status).toBe('cached');
    expect(w.getSnapshot().src).toBeTruthy();

    // What it loses is the event-driven path - `cache.on` takes the broadcast
    // handler back off when the filter it depends on fails, rather than
    // leaving a handler on the channel that nothing will feed. `refresh()`
    // still re-reads metadata on demand. (After the C14 fix that read is
    // `getEntry`, never a second `get`.)
    const beforeGetCalls = (plugin.get as ReturnType<typeof vi.fn>).mock.calls.length;
    const beforeEntryCalls = (
      plugin.getEntry as ReturnType<typeof vi.fn>
    ).mock.calls.length;
    await w.refresh();
    await flush();
    expect((plugin.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      beforeGetCalls,
    );
    expect(
      (plugin.getEntry as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(beforeEntryCalls);
    await w.destroy();
  });

  it('coalesces overlapping refresh() calls', async () => {
    let inflight = 0;
    let peakInflight = 0;
    const { plugin, cache } = makeHarness({});
    (plugin.get as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      inflight += 1;
      peakInflight = Math.max(peakInflight, inflight);
      await new Promise((r) => setTimeout(r, 5));
      inflight -= 1;
      return makeResult();
    });

    const w = watchMedia(cache, URL_A);
    await flush();
    await flush();
    await new Promise((r) => setTimeout(r, 10));

    // Fire 3 concurrent refreshes - only one should run at a time.
    await Promise.all([w.refresh(), w.refresh(), w.refresh()]);
    expect(peakInflight).toBe(1);
    await w.destroy();
  });

  it('snapshots returned by getSnapshot are stable until next emit', async () => {
    const { plugin, cache } = makeHarness({});
    const w = watchMedia(cache, URL_A);
    const a = w.getSnapshot();
    const b = w.getSnapshot();
    expect(a).toBe(b); // identity stability for useSyncExternalStore
    await flush();
    await flush();
    const c: CachedMediaState = w.getSnapshot();
    expect(c).not.toBe(a);
    await w.destroy();
  });
});
