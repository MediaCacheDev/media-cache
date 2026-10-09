// @vitest-environment jsdom
/**
 * `NativeMediaCache` over a fake plugin: the orchestration between consumer
 * code and the iOS / Android bridge.
 *
 *  - `create` takes a flat config, nests it into the `{ config }` wire shape,
 *    strips what cannot cross (`resolveSignedUrl`, `logger`), and resolves an
 *    instance rather than the plugin's `cacheId`. It rejects on the web.
 *  - The instance supplies the `cacheId` on every call.
 *  - `get` passes through when no resolver is configured; with one it swaps
 *    the URL, strips the function, and forwards a derived `cacheKey`.
 *  - Signed-URL 403 retry: when native returns null (or a 403-shaped error)
 *    and the strategy allows it, the fresh URL is retried.
 *  - Native "empty placeholder" result (`{ cacheKey: '' }`) is normalised to null.
 *  - `on` installs both halves of a subscription and its unsubscribe undoes both.
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  beforeAll,
} from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────────

// `vi.hoisted` makes these mock fns available inside the factory below, which
// is hoisted above imports by Vitest.
const hoisted = vi.hoisted(() => {
  const native = {
    create: vi.fn(),
    destroy: vi.fn(),
    get: vi.fn(),
    put: vi.fn(),
    has: vi.fn(),
    invalidate: vi.fn(),
    clear: vi.fn(),
    stats: vi.fn(),
    addListener: vi.fn(),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    removeCacheListener: vi.fn(),
    setProgressCadence: vi.fn(),
    clearProgressCadence: vi.fn(),
  } as Record<string, ReturnType<typeof vi.fn>>;
  // Mutable so a test can put the instance on the web platform, where there
  // is no native engine to create.
  const platform = { value: 'ios' };
  return { native, platform };
});

vi.mock('@capacitor/core', () => ({
  registerPlugin: vi.fn(() => hoisted.native),
  Capacitor: {
    isNativePlatform: vi.fn(() => false),
    getPlatform: vi.fn(() => hoisted.platform.value),
  },
}));

import { NativeMediaCache } from '../native-media-cache';
import { attachBodyMethods } from '../attach-body-methods';
import type {
  EvictionPolicyConfig,
  NativeMediaCacheConfig,
  SignedUrlResolver,
} from '../definitions';
import { CacheOnly, NetworkFirst } from '../strategies';

const { native: mockNative, platform } = hoisted;

// ── Helpers ──────────────────────────────────────────────────────────────────

function resetNative() {
  for (const fn of Object.values(mockNative)) {
    fn.mockReset();
  }
}

function stubCreate(cacheId: string) {
  mockNative.create.mockResolvedValue({ cacheId });
  mockNative.destroy.mockResolvedValue(undefined);
}

function createCache(
  cacheId: string,
  config: Partial<NativeMediaCacheConfig> = {},
  resolveSignedUrl?: SignedUrlResolver,
): Promise<NativeMediaCache> {
  stubCreate(cacheId);
  return NativeMediaCache.create({ name: cacheId, ...config, resolveSignedUrl });
}

/** Wait for queued microtasks - background bridge calls - to run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('NativeMediaCache', () => {
  beforeEach(() => {
    resetNative();
    platform.value = 'ios';
  });

  // ── create ────────────────────────────────────────────────────────────────

  describe('create', () => {
    it('takes a flat config, nests it for the wire, and resolves an instance', async () => {
      stubCreate('cache-create');
      const cache = await NativeMediaCache.create({
        name: 'cache-create',
        maxSizeBytes: 1_000,
      });

      // The nesting ends at the bridge: the app passed a flat config.
      expect(mockNative.create).toHaveBeenCalledTimes(1);
      expect(mockNative.create).toHaveBeenCalledWith({
        config: { name: 'cache-create', maxSizeBytes: 1_000 },
      });
      // The handle is the instance's business, not the app's.
      expect(cache).not.toHaveProperty('cacheId');
      expect(typeof cache.get).toBe('function');
    });

    it('defaults to an empty config', async () => {
      stubCreate('cache-bare');
      await NativeMediaCache.create();
      expect(mockNative.create).toHaveBeenCalledWith({ config: {} });
    });

    it('carries the strategy and the strategies list to native as given', async () => {
      stubCreate('cache-strategies');
      await NativeMediaCache.create({
        name: 'cache-strategies',
        strategy: { type: 'network-first', fallbackAfterMs: 2_000 },
        strategies: [new NetworkFirst({ fallbackAfterMs: 2_000 }), { type: 'wifi-only', cellularMaxBytes: 5 }],
      });
      const { config } = JSON.parse(JSON.stringify(mockNative.create.mock.calls[0][0]));
      expect(config.strategy).toEqual({ type: 'network-first', fallbackAfterMs: 2_000 });
      expect(config.strategies).toEqual([
        { type: 'network-first', fallbackAfterMs: 2_000 },
        { type: 'wifi-only', cellularMaxBytes: 5 },
      ]);
    });

    it('carries a class-form eviction policy to native as its type and fields', async () => {
      class PriorityEvictionPolicy implements EvictionPolicyConfig {
        readonly type = 'priority';
        constructor(public threshold = 100, public mode = 'fifo') {}
      }
      stubCreate('cache-eviction');
      await NativeMediaCache.create({
        name: 'cache-eviction',
        evictionPolicy: new PriorityEvictionPolicy(0.5, 'strict'),
      });
      const { config } = JSON.parse(JSON.stringify(mockNative.create.mock.calls[0][0]));
      expect(config.evictionPolicy).toEqual({ type: 'priority', threshold: 0.5, mode: 'strict' });
    });

    it('carries transport timeouts to native as the nested object', async () => {
      stubCreate('cache-timeouts');
      await NativeMediaCache.create({ name: 'cache-timeouts', timeouts: { stallMs: 45_000 } });
      expect(mockNative.create).toHaveBeenCalledWith({
        config: { name: 'cache-timeouts', timeouts: { stallMs: 45_000 } },
      });
    });

    it('supplies the handle on every call the app makes', async () => {
      const cache = await createCache('cache-bound');
      mockNative.clear.mockResolvedValue(undefined);

      await cache.clear();

      expect(mockNative.clear).toHaveBeenCalledWith({ cacheId: 'cache-bound' });
    });

    it('gives two caches their own handles', async () => {
      mockNative.create.mockResolvedValueOnce({ cacheId: 'cache-1' });
      const first = await NativeMediaCache.create({ name: 'first' });
      mockNative.create.mockResolvedValueOnce({ cacheId: 'cache-2' });
      const second = await NativeMediaCache.create({ name: 'second' });

      mockNative.clear.mockResolvedValue(undefined);
      await first.clear();
      await second.clear();

      expect(mockNative.clear.mock.calls.map((c) => c[0].cacheId)).toEqual([
        'cache-1',
        'cache-2',
      ]);
    });

    it('strips `resolveSignedUrl` from the config before calling native', async () => {
      stubCreate('cache-create');
      const resolver = vi.fn();

      await NativeMediaCache.create({
        name: 'cache-create',
        maxSizeBytes: 1_000,
        resolveSignedUrl: resolver,
      } as NativeMediaCacheConfig);

      const passed = mockNative.create.mock.calls[0][0].config;
      expect(passed.name).toBe('cache-create');
      expect(passed.maxSizeBytes).toBe(1_000);
      expect(passed.resolveSignedUrl).toBeUndefined();
    });

    it('forwards the full RetryConfig shape (both lanes + perStatusCode)', async () => {
      stubCreate('cache-create');
      const retry = {
        http: {
          enabled: true,
          maxRetries: 5,
          backoff: 'exponential' as const,
          backoffDelayMs: 500,
          maxBackoffDelayMs: 30_000,
          backoffJitter: 0.25,
          perStatusCode: {
            429: { retry: true, backoffMs: 1000, maxRetries: 3 },
            500: { retry: false },
          },
        },
        transport: {
          enabled: true,
          maxRetries: 2,
          waitForReconnect: true,
          reconnectWaitMs: -1,
        },
      };
      await NativeMediaCache.create({ name: 'cache-create', retry });
      const forwarded = mockNative.create.mock.calls[0][0].config;
      expect(forwarded.retry).toEqual(retry);
    });

    it('sends native a config that can survive the iOS bridge', async () => {
      stubCreate('cache-create');
      const logger = { log: vi.fn() };
      await NativeMediaCache.create({
        name: 'cache-create',
        plugins: [{ type: 'size-guard', maxBytes: 1024 }],
        logger,
        resolveSignedUrl: vi.fn(),
      });

      const forwarded = mockNative.create.mock.calls[0][0].config;
      expect(forwarded.plugins).toEqual([{ type: 'size-guard', maxBytes: 1024 }]);
      expect(forwarded.logger).toBeUndefined();
      expect(forwarded.forwardLogs).toBe(true);
      // On iOS the payload is structured-cloned by `postMessage`, which throws
      // on a function - and Capacitor swallows that throw, so `create` would
      // never settle.
      expect(() => structuredClone(forwarded)).not.toThrow();
    });

    it('encodes staleIfError for the C ABI', async () => {
      stubCreate('cache-sie');
      await NativeMediaCache.create({ staleIfError: true });
      await NativeMediaCache.create({ staleIfError: false });
      await NativeMediaCache.create({ staleIfError: 30 });
      expect(mockNative.create.mock.calls.map((c) => c[0].config.staleIfError)).toEqual([-1, 0, 30]);
    });

    it('rejects on the web, which has no native engine', async () => {
      platform.value = 'web';
      stubCreate('cache-web');
      await expect(NativeMediaCache.create()).rejects.toThrow(/JsMediaCache/);
      expect(mockNative.create).not.toHaveBeenCalled();
    });
  });

  // ── destroy ───────────────────────────────────────────────────────────────

  describe('destroy', () => {
    it('forwards to native with this cache handle', async () => {
      const cache = await createCache('cache-destroy');

      await cache.destroy();

      expect(mockNative.destroy).toHaveBeenCalledWith({
        cacheId: 'cache-destroy',
      });
    });

    it('takes the resolver down with the instance', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/a?sig=1',
        expiresAt: 0,
      });
      const destroyed = await createCache('cache-destroy-resolver', {}, resolver);
      await destroyed.destroy();

      // A fresh cache on the same handle has no resolver of its own, and the
      // old one is unreachable - there is no map for it to linger in.
      const fresh = await createCache('cache-destroy-resolver');
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'https://cdn.test/a',
        sizeBytes: 1,
        fromCache: true,
      });
      await fresh.get('https://cdn.test/a');

      expect(resolver).not.toHaveBeenCalled();
    });
  });

  // ── get - no resolver ─────────────────────────────────────────────────────

  describe('get (no resolver)', () => {
    let cache: NativeMediaCache;

    beforeEach(async () => {
      cache = await createCache('cache-plain');
    });

    it('passes through url + options unchanged', async () => {
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await cache.get('https://cdn.test/a', { strategy: 'network-first', ttl: 60 });

      expect(mockNative.get).toHaveBeenCalledTimes(1);
      expect(mockNative.get).toHaveBeenCalledWith({
        cacheId: 'cache-plain',
        url: 'https://cdn.test/a',
        options: { strategy: 'network-first', ttl: 60 },
        requestId: expect.any(Number),
      });
    });

    it('sends a strategy class as its type and own options', async () => {
      mockNative.get.mockResolvedValue({ src: 'file:///x', cacheKey: 'https://cdn.test/a', sizeBytes: 5, fromCache: true });

      await cache.get('https://cdn.test/a', { strategy: new NetworkFirst({ fallbackAfterMs: 300 }) });
      await cache.get('https://cdn.test/a', { strategy: new NetworkFirst() });

      // What crosses the bridge is the JSON form of the options.
      const sent = mockNative.get.mock.calls.map((call) => JSON.parse(JSON.stringify(call[0])).options.strategy);
      expect(sent).toEqual([{ type: 'network-first', fallbackAfterMs: 300 }, { type: 'network-first' }]);
    });

    it('passes per-request timeouts through untouched', async () => {
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await cache.get('https://cdn.test/a', { timeouts: { connectMs: 2_000 } });

      expect(mockNative.get).toHaveBeenCalledWith(
        expect.objectContaining({ options: { timeouts: { connectMs: 2_000 } } }),
      );
    });

    it('returns the wire fields plus body-reader methods on success', async () => {
      const raw = {
        src: 'file:///hit',
        cacheKey: 'https://cdn.test/a',
        sizeBytes: 123,
        fromCache: true,
      };
      mockNative.get.mockResolvedValue(raw);

      const result = await cache.get('https://cdn.test/a');

      expect(result).not.toBeNull();
      expect(result!.src).toBe(raw.src);
      expect(result!.cacheKey).toBe(raw.cacheKey);
      expect(result!.sizeBytes).toBe(raw.sizeBytes);
      expect(result!.fromCache).toBe(raw.fromCache);
      expect(typeof result!.data).toBe('function');
      expect(typeof result!.text).toBe('function');
      expect(typeof result!.json).toBe('function');
    });

    it('normalises a native empty-placeholder result to null', async () => {
      // Native plugins (Android/iOS) return `{ src: '', key: '', sizeBytes: 0,
      // fromCache: false }` when the underlying get returned null. The facade
      // must convert that to `null`.
      mockNative.get.mockResolvedValue({
        src: '',
        cacheKey: '',
        sizeBytes: 0,
        fromCache: false,
      });

      const result = await cache.get('https://cdn.test/missing');

      expect(result).toBeNull();
    });

    it('rethrows native errors that are not 403/forbidden', async () => {
      mockNative.get.mockRejectedValue(new Error('boom-500'));

      await expect(cache.get('https://cdn.test/a')).rejects.toThrow('boom-500');
    });

    it('forwards per-request RetryConfig override to native unchanged', async () => {
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await cache.get('https://cdn.test/a', {
        retry: {
          http: {
            enabled: true,
            maxRetries: 2,
            backoff: 'fixed',
            backoffDelayMs: 250,
          },
        },
      });

      expect(mockNative.get).toHaveBeenCalledWith({
        cacheId: 'cache-plain',
        url: 'https://cdn.test/a',
        options: {
          retry: {
            http: {
              enabled: true,
              maxRetries: 2,
              backoff: 'fixed',
              backoffDelayMs: 250,
            },
          },
        },
        requestId: expect.any(Number),
      });
    });
  });

  // ── get - per-request resolver ────────────────────────────────────────────

  describe('get (per-request resolver)', () => {
    let cache: NativeMediaCache;

    beforeEach(async () => {
      cache = await createCache('cache-req-resolver');
    });

    it('calls the resolver, swaps the URL, strips the fn, and forwards a cacheKey', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/a?sig=abc',
        expiresAt: 0,
      });
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await cache.get('https://cdn.test/a', {
        resolveSignedUrl: resolver,
        strategy: 'cache-first',
      });

      // Resolver invoked with the cacheKey (== original url when not explicit).
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledWith('https://cdn.test/a');

      // Native called with the *resolved* URL and no function.
      expect(mockNative.get).toHaveBeenCalledTimes(1);
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/a?sig=abc');
      expect(passed.options).not.toHaveProperty('resolveSignedUrl');
      // cacheKey must be set to the original url so native dedupes by stable key.
      expect(passed.options.cacheKey).toBe('https://cdn.test/a');
      expect(passed.options.strategy).toBe('cache-first');
    });

    it('accepts a bare-string resolver result (not just { url })', async () => {
      const resolver = vi
        .fn()
        .mockResolvedValue('https://signed.test/a?sig=raw');
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'k',
        sizeBytes: 1,
        fromCache: false,
      });

      await cache.get('https://cdn.test/a', {
        resolveSignedUrl: resolver as SignedUrlResolver,
      });

      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/a?sig=raw');
    });

    it('falls back to the original URL if the resolver returns a nullish result', async () => {
      const resolver = vi.fn().mockResolvedValue(null);
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'k',
        sizeBytes: 1,
        fromCache: false,
      });

      await cache.get('https://cdn.test/original', {
        resolveSignedUrl: resolver as SignedUrlResolver,
      });

      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://cdn.test/original');
    });

    it('respects an explicit cacheKey when invoking the resolver and native', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/kkey?sig=k',
        expiresAt: 0,
      });
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'stable-key',
        sizeBytes: 1,
        fromCache: false,
      });

      await cache.get('https://cdn.test/dynamic?v=1', {
        cacheKey: 'stable-key',
        resolveSignedUrl: resolver as SignedUrlResolver,
      });

      // Resolver receives the stable cacheKey, not the raw URL.
      expect(resolver).toHaveBeenCalledWith('stable-key');
      // Native gets the resolved URL and the explicit cacheKey preserved.
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/kkey?sig=k');
      expect(passed.options.cacheKey).toBe('stable-key');
    });
  });

  // ── get - config-level resolver ───────────────────────────────────────────

  describe('get (config-level resolver)', () => {
    it('uses the config-level resolver when no per-request one is provided', async () => {
      const configResolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/cfg?sig=cfg',
        expiresAt: 0,
      });
      const cache = await createCache('cache-cfg-resolver', {}, configResolver);

      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'k',
        sizeBytes: 1,
        fromCache: false,
      });
      await cache.get('https://cdn.test/cfg');

      expect(configResolver).toHaveBeenCalledTimes(1);
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/cfg?sig=cfg');
    });

    it('lets a per-request resolver take precedence over the config-level one', async () => {
      const configResolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/cfg',
        expiresAt: 0,
      });
      const reqResolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/req',
        expiresAt: 0,
      });
      const cache = await createCache('cache-both-resolver', {}, configResolver);

      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'k',
        sizeBytes: 1,
        fromCache: false,
      });
      await cache.get('https://cdn.test/x', {
        resolveSignedUrl: reqResolver as SignedUrlResolver,
      });

      expect(reqResolver).toHaveBeenCalledTimes(1);
      expect(configResolver).not.toHaveBeenCalled();
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/req');
    });
  });

  // ── get - 403 signed-URL retry ────────────────────────────────────────────

  describe('get (403 signed-URL retry)', () => {
    it('retries with a fresh URL when native returns null (cache-first)', async () => {
      const resolver = vi
        .fn()
        .mockResolvedValueOnce({
          url: 'https://signed.test/a?sig=stale',
          expiresAt: 0,
        })
        .mockResolvedValueOnce({
          url: 'https://signed.test/a?sig=fresh',
          expiresAt: 0,
        });
      const cache = await createCache('cache-retry', {}, resolver);

      // First native call returns null (empty placeholder), second succeeds.
      mockNative.get
        .mockResolvedValueOnce({
          src: '',
          cacheKey: '',
          sizeBytes: 0,
          fromCache: false,
        })
        .mockResolvedValueOnce({
          src: 'file:///hit',
          cacheKey: 'https://cdn.test/a',
          sizeBytes: 42,
          fromCache: false,
        });

      const result = await cache.get('https://cdn.test/a');

      expect(resolver).toHaveBeenCalledTimes(2);
      expect(mockNative.get).toHaveBeenCalledTimes(2);
      expect(mockNative.get.mock.calls[0][0].url).toBe(
        'https://signed.test/a?sig=stale',
      );
      expect(mockNative.get.mock.calls[1][0].url).toBe(
        'https://signed.test/a?sig=fresh',
      );
      expect(result).not.toBeNull();
      expect(result?.sizeBytes).toBe(42);
    });

    it('retries after native throws a 403-shaped error', async () => {
      const resolver = vi
        .fn()
        .mockResolvedValueOnce({
          url: 'https://signed.test/a?sig=stale',
          expiresAt: 0,
        })
        .mockResolvedValueOnce({
          url: 'https://signed.test/a?sig=fresh',
          expiresAt: 0,
        });
      const cache = await createCache('cache-retry', {}, resolver);

      mockNative.get
        .mockRejectedValueOnce(new Error('HTTP 403 Forbidden'))
        .mockResolvedValueOnce({
          src: 'file:///hit',
          cacheKey: 'https://cdn.test/a',
          sizeBytes: 9,
          fromCache: false,
        });

      const result = await cache.get('https://cdn.test/a');

      expect(resolver).toHaveBeenCalledTimes(2);
      expect(mockNative.get).toHaveBeenCalledTimes(2);
      expect(result?.sizeBytes).toBe(9);
    });

    it('does NOT retry when strategy is cache-only', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/a?sig=1',
        expiresAt: 0,
      });
      const cache = await createCache('cache-retry', {}, resolver);

      mockNative.get.mockResolvedValue({
        src: '',
        cacheKey: '',
        sizeBytes: 0,
        fromCache: false,
      });

      const result = await cache.get('https://cdn.test/a', { strategy: 'cache-only' });

      expect(result).toBeNull();
      // Resolver called exactly once (initial URL sign), no retry.
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(mockNative.get).toHaveBeenCalledTimes(1);
    });

    it('does NOT retry when the strategy is a cache-only object', async () => {
      const resolver = vi.fn().mockResolvedValue({ url: 'https://signed.test/a?sig=1', expiresAt: 0 });
      const cache = await createCache('cache-retry', {}, resolver);
      mockNative.get.mockResolvedValue({ src: '', cacheKey: '', sizeBytes: 0, fromCache: false });

      expect(await cache.get('https://cdn.test/a', { strategy: new CacheOnly() })).toBeNull();
      expect(await cache.get('https://cdn.test/a', { strategy: { type: 'cache-only' } })).toBeNull();

      expect(resolver).toHaveBeenCalledTimes(2);
      expect(mockNative.get).toHaveBeenCalledTimes(2);
    });

    it('does NOT retry when the refreshed URL equals the original', async () => {
      // If the resolver returns the exact same URL, we must not re-call native.
      const sameUrl = { url: 'https://signed.test/a?sig=same', expiresAt: 0 };
      const resolver = vi.fn().mockResolvedValue(sameUrl);
      const cache = await createCache('cache-retry', {}, resolver);

      mockNative.get.mockResolvedValue({
        src: '',
        cacheKey: '',
        sizeBytes: 0,
        fromCache: false,
      });

      const result = await cache.get('https://cdn.test/a');

      expect(result).toBeNull();
      // Initial + retry call = 2 resolver invocations, but only 1 native call
      // because the retry URL matched the original.
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(mockNative.get).toHaveBeenCalledTimes(1);
    });

    it('rethrows non-403 errors instead of treating them as retryable', async () => {
      const resolver = vi
        .fn()
        .mockResolvedValue({ url: 'https://signed.test/a', expiresAt: 0 });
      const cache = await createCache('cache-retry', {}, resolver);

      mockNative.get.mockRejectedValue(new Error('network unreachable'));

      await expect(cache.get('https://cdn.test/a')).rejects.toThrow('network unreachable');
      expect(mockNative.get).toHaveBeenCalledTimes(1);
    });
  });

  // ── put - JS proxy: bytes → base64 + cacheKey guard ──────────────────────

  describe('put', () => {
    let cache: NativeMediaCache;

    beforeEach(async () => {
      cache = await createCache('cache-put');
    });

    it('forwards Uint8Array data to native as base64 and resolves the key', async () => {
      mockNative.put.mockResolvedValue({ cacheKey: 'native-key' });
      const data = new Uint8Array([1, 2, 3, 4, 5]);
      const result = await cache.put('https://cdn.test/asset.bin', data);

      expect(result).toBe('native-key');
      expect(mockNative.put).toHaveBeenCalledTimes(1);
      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.cacheId).toBe('cache-put');
      expect(passed.url).toBe('https://cdn.test/asset.bin');
      // Base64 encoding of [1,2,3,4,5] is "AQIDBAU=" - the wire format
      // every native plugin (Android Base64.decode + iOS NSData
      // base64Encoded) decodes back to the original bytes.
      expect(typeof passed.data).toBe('string');
      expect(passed.data).toBe('AQIDBAU=');
    });

    it('forwards ArrayBuffer data via the same base64 path', async () => {
      mockNative.put.mockResolvedValue({ cacheKey: 'k' });
      const buf = new Uint8Array([10, 20, 30]).buffer;
      await cache.put('https://cdn.test/x', buf);
      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.data).toBe('ChQe');
    });

    it('passes through pre-base64-encoded strings unchanged', async () => {
      // Lets advanced callers skip the encode round-trip when they
      // already have base64 (e.g. data fetched from a server-side
      // signing endpoint).
      mockNative.put.mockResolvedValue({ cacheKey: 'k' });
      await cache.put('https://cdn.test/y', 'AQIDBAU=');
      expect(mockNative.put.mock.calls[0][0].data).toBe('AQIDBAU=');
    });

    it('forwards url=null + cacheKey to native (key-only put)', async () => {
      mockNative.put.mockResolvedValue({ cacheKey: 'put-keyless' });
      const result = await cache.put(null, new Uint8Array([99]), {
        cacheKey: 'put-keyless',
      });

      expect(result).toBe('put-keyless');
      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.url).toBeNull();
      expect(passed.options.cacheKey).toBe('put-keyless');
    });

    it('throws synchronously when url is null and cacheKey is missing', async () => {
      // Cross-SDK contract - every other binding (Swift/Kotlin/RN/
      // Flutter) enforces this guard before doing any I/O. Surfacing
      // it in the JS proxy means consumers fail-fast without paying
      // for a bridge round-trip.
      await expect(cache.put(null, new Uint8Array([1]))).rejects.toThrow(
        /cacheKey is required/,
      );
      expect(mockNative.put).not.toHaveBeenCalled();
    });

    it('forwards persistable PutOptions verbatim to native', async () => {
      mockNative.put.mockResolvedValue({ cacheKey: 'k' });
      await cache.put('https://cdn.test/asset', new Uint8Array([1]), {
        strategy: 'stale-while-revalidate',
        priority: 'high',
        ignoreServerHeaders: true,
        headers: { 'X-Test': 'put' },
        credentials: 'include',
        naming: 'uuid',
        filename: 'asset.bin',
        version: 'v2',
        tags: ['a', 'b'],
        ttl: 3600,
      });

      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.options.strategy).toBe('stale-while-revalidate');
      expect(passed.options.priority).toBe('high');
      expect(passed.options.ignoreServerHeaders).toBe(true);
      expect(passed.options.headers).toEqual({ 'X-Test': 'put' });
      expect(passed.options.credentials).toBe('include');
      expect(passed.options.naming).toBe('uuid');
      expect(passed.options.filename).toBe('asset.bin');
      expect(passed.options.version).toBe('v2');
      expect(passed.options.tags).toEqual(['a', 'b']);
      expect(passed.options.ttl).toBe(3600);
    });
  });

  // ── on / off ──────────────────────────────────────────────────────────────
  //
  // `cache.on` installs both halves of a Capacitor subscription - the native
  // filter (`plugin.on`) and the broadcast handler (`addListener`) - scoped to
  // this cache, and its disposer undoes both.
  //
  // A keyless `on(…, { everyMs })` is also the cache-level analogue of RN's
  // `MediaCache.on(type, cb, { everyMs })`: it registers a GLOBAL producer
  // cadence floor (pushed to native as the `"*"` key) and relaxes it when the
  // subscription is removed. `everyMs` cannot cross the native bridge as a
  // producer knob, so the JS side aggregates and pushes resolved diffs via
  // `setProgressCadence` / `clearProgressCadence`.
  describe('on / off', () => {
    let removeBroadcast: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      removeBroadcast = vi.fn().mockResolvedValue(undefined);
      mockNative.addListener.mockResolvedValue({ remove: removeBroadcast });
      mockNative.on.mockResolvedValue({ listenerId: 'L1' });
      mockNative.removeCacheListener.mockResolvedValue(undefined);
      mockNative.setProgressCadence.mockResolvedValue(undefined);
      mockNative.clearProgressCadence.mockResolvedValue(undefined);
    });

    it('installs both halves and delivers only this cache own events of this type', async () => {
      const cache = await createCache('cad-a');
      const seen: string[] = [];
      cache.on('downloadCompleted', (e) => seen.push(e.cacheKey));
      await flush();

      expect(mockNative.on).toHaveBeenCalledWith({
        cacheId: 'cad-a',
        eventType: 'downloadCompleted',
      });

      // Replay what the bridge would broadcast: a sibling cache's event, a
      // different type, then ours.
      const handler = mockNative.addListener.mock.calls[0][1];
      handler({ cacheId: 'cad-other', type: 'downloadCompleted', cacheKey: 'theirs' });
      handler({ cacheId: 'cad-a', type: 'downloadProgress', cacheKey: 'wrong-type' });
      handler({ cacheId: 'cad-a', type: 'downloadCompleted', cacheKey: 'ours' });

      expect(seen).toEqual(['ours']);
    });

    it('sends both halves before on() returns, ahead of a call made straight after it', async () => {
      const cache = await createCache('cad-order');
      const sent: string[] = [];
      mockNative.addListener.mockImplementation(async () => {
        sent.push('addListener');
        return { remove: removeBroadcast };
      });
      mockNative.on.mockImplementation(async () => {
        sent.push('on');
        return { listenerId: 'L1' };
      });
      mockNative.has.mockImplementation(async () => {
        sent.push('has');
        return { value: false };
      });

      cache.on('downloadStarted', () => {});
      void cache.has('k');

      expect(sent).toEqual(['addListener', 'on', 'has']);
    });

    it('takes the native filter back off if the broadcast handler fails', async () => {
      const cache = await createCache('cad-bfail');
      mockNative.addListener.mockRejectedValue(new Error('bridge down'));
      mockNative.on.mockResolvedValue({ listenerId: 'L-b' });

      cache.on('downloadCompleted', () => {});
      await flush();

      expect(mockNative.removeCacheListener).toHaveBeenCalledWith({ cacheId: 'cad-bfail', listenerId: 'L-b' });
    });

    it('detaches the broadcast handler and the native filter on unsubscribe', async () => {
      const cache = await createCache('cad-off');
      mockNative.on.mockResolvedValue({ listenerId: 'L-off' });

      const off = cache.on('downloadCompleted', () => {});
      await flush();
      off();
      await flush();

      expect(removeBroadcast).toHaveBeenCalledTimes(1);
      expect(mockNative.removeCacheListener).toHaveBeenCalledWith({
        cacheId: 'cad-off',
        listenerId: 'L-off',
      });

      // Idempotent.
      off();
      await flush();
      expect(mockNative.removeCacheListener).toHaveBeenCalledTimes(1);
    });

    it('detaches cleanly when unsubscribed before registration lands', async () => {
      const cache = await createCache('cad-early');
      const off = cache.on('downloadCompleted', () => {});
      off();
      await flush();
      expect(removeBroadcast).toHaveBeenCalledTimes(1);
      expect(mockNative.removeCacheListener).toHaveBeenCalledTimes(1);
    });

    it('takes the broadcast handler back off if the native filter fails, and logs it', async () => {
      const log = vi.fn();
      const cache = await createCache('cad-fail', { logger: { log } });
      mockNative.on.mockRejectedValue(new Error('no such event'));

      expect(() => cache.on('downloadCompleted', () => {})).not.toThrow();
      await flush();

      expect(removeBroadcast).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(
        'error',
        'bridge.call_failed',
        expect.objectContaining({ method: 'on', event: 'downloadCompleted' }),
      );
    });

    it('does not let a throwing listener reach the bridge handler', async () => {
      const cache = await createCache('cad-throw');
      cache.on('downloadCompleted', () => {
        throw new Error('listener bug');
      });
      await flush();
      const handler = mockNative.addListener.mock.calls[0][1];
      expect(() => handler({ cacheId: 'cad-throw', type: 'downloadCompleted', cacheKey: 'k' })).not.toThrow();
    });

    it('once resolves with the next event', async () => {
      const cache = await createCache('cad-once');
      const next = cache.once('downloadCompleted');
      await flush();
      const handler = mockNative.addListener.mock.calls[0][1];
      handler({ cacheId: 'cad-once', type: 'downloadCompleted', cacheKey: 'k1' });
      await expect(next).resolves.toMatchObject({ cacheKey: 'k1' });
    });

    it('registers a global (kind 0, key "*") floor for downloadProgress everyMs', async () => {
      const cache = await createCache('cad-b');
      cache.on('downloadProgress', () => {}, { everyMs: 40 });
      await flush();

      // Native filter still installed exactly once, with everyMs stripped.
      expect(mockNative.on).toHaveBeenCalledWith({
        cacheId: 'cad-b',
        eventType: 'downloadProgress',
      });
      // Global floor pushed as the "*" key so native applies it to every key.
      expect(mockNative.setProgressCadence).toHaveBeenCalledWith({
        cacheId: 'cad-b',
        kind: 0,
        cacheKey: '*',
        intervalMs: 40,
        minBytes: -1,
      });
    });

    it('does not register a cadence when everyMs is omitted', async () => {
      const cache = await createCache('cad-c');
      cache.on('downloadProgress', () => {});
      await flush();
      expect(mockNative.setProgressCadence).not.toHaveBeenCalled();
    });

    it('ignores everyMs for non-progress event types', async () => {
      const cache = await createCache('cad-d');
      cache.on('downloadCompleted', () => {}, { everyMs: 40 });
      await flush();
      expect(mockNative.setProgressCadence).not.toHaveBeenCalled();
    });

    it('relaxes the global floor when its subscription is removed', async () => {
      const cache = await createCache('cad-e');
      const off = cache.on('downloadProgress', () => {}, { everyMs: 40 });
      await flush();
      expect(mockNative.setProgressCadence).toHaveBeenCalledTimes(1);

      off();
      await flush();

      // Producer relaxes (no live subscriber left) + native filter detached.
      expect(mockNative.clearProgressCadence).toHaveBeenCalledWith({
        cacheId: 'cad-e',
        kind: 0,
        cacheKey: '*',
      });
      expect(mockNative.removeCacheListener).toHaveBeenCalledWith({
        cacheId: 'cad-e',
        listenerId: 'L1',
      });
    });

    it('takes the finest everyMs across two keyless subscribers', async () => {
      const cache = await createCache('cad-f');
      const coarse = cache.on('downloadProgress', () => {}, { everyMs: 200 });
      const fine = cache.on('downloadProgress', () => {}, { everyMs: 50 });
      await flush();

      // Diff-suppressed: first push 200, then re-push 50 (the new min).
      const pushes = mockNative.setProgressCadence.mock.calls.map((c) => c[0].intervalMs);
      expect(pushes).toEqual([200, 50]);

      // Removing the fine one relaxes back up to the coarse floor (200).
      fine();
      await flush();
      const last = mockNative.setProgressCadence.mock.calls.at(-1)?.[0];
      expect(last).toMatchObject({ cacheKey: '*', intervalMs: 200 });
      // The coarse floor is still live, so nothing is cleared yet.
      expect(mockNative.clearProgressCadence).not.toHaveBeenCalled();

      coarse();
      await flush();
      expect(mockNative.clearProgressCadence).toHaveBeenCalledTimes(1);
    });

    it('keeps each cache cadence aggregator to itself', async () => {
      const a = await createCache('cad-g');
      const b = await createCache('cad-h');

      a.on('downloadProgress', () => {}, { everyMs: 200 });
      b.on('downloadProgress', () => {}, { everyMs: 50 });
      await flush();

      // Two independent floors, not one aggregate: the second cache's finer
      // interval must not be suppressed as a duplicate of the first's.
      expect(mockNative.setProgressCadence.mock.calls.map((c) => [c[0].cacheId, c[0].intervalMs])).toEqual([
        ['cad-g', 200],
        ['cad-h', 50],
      ]);
    });
  });

  // ── Unwrapped bridge envelopes ────────────────────────────────────────────

  describe('bridge envelopes', () => {
    it('composite members: supplies the handle and unwraps the answer', async () => {
      const cache = await createCache('cache-composite');
      mockNative.compositeHasMember = vi.fn().mockResolvedValue({ value: true });

      expect(await cache.composite('video-1').has('seg-3')).toBe(true);
      expect(mockNative.compositeHasMember).toHaveBeenCalledWith({
        cacheId: 'cache-composite',
        parentCacheKey: 'video-1',
        memberId: 'seg-3',
      });
    });

    it('readRange decodes the window, and maps a missing one to null', async () => {
      const cache = await createCache('cache-range');
      mockNative.readRange = vi
        .fn()
        .mockResolvedValueOnce({ data: 'AQID' })
        .mockResolvedValueOnce({ data: null });

      expect(new Uint8Array((await cache.readRange('k', 0, 3))!)).toEqual(new Uint8Array([1, 2, 3]));
      expect(mockNative.readRange).toHaveBeenCalledWith({ cacheId: 'cache-range', cacheKey: 'k', fromBytes: 0, toBytes: 3 });
      expect(await cache.readRange('k', 3, 6)).toBeNull();
    });

    it('calls a no-argument method with just the handle', async () => {
      const cache = await createCache('cache-tail-2');
      mockNative.markActive = vi.fn().mockResolvedValue(undefined);

      await cache.markActive();

      expect(mockNative.markActive).toHaveBeenCalledWith({ cacheId: 'cache-tail-2' });
    });

    it('unwraps the count from a batch invalidation, and skips an empty one', async () => {
      const cache = await createCache('cache-invalidate-many');
      mockNative.invalidateMany = vi.fn().mockResolvedValue({ count: 2 });

      expect(await cache.invalidateMany(['a', 'b', 'gone'])).toBe(2);
      expect(mockNative.invalidateMany).toHaveBeenCalledWith({
        cacheId: 'cache-invalidate-many',
        cacheKeys: ['a', 'b', 'gone'],
        soft: false,
      });

      // Nothing to ask native about, so the bridge is left alone.
      expect(await cache.invalidateMany([])).toBe(0);
      expect(mockNative.invalidateMany).toHaveBeenCalledTimes(1);
    });

    it('asks native for a soft invalidation only when told to', async () => {
      const cache = await createCache('cache-invalidate-soft');
      mockNative.invalidate = vi.fn().mockResolvedValue(undefined);
      mockNative.invalidateByTag = vi.fn().mockResolvedValue({ count: 1 });

      await cache.invalidate('a');
      await cache.invalidate('a', { mode: 'soft' });
      await cache.invalidateByTag('posters', { mode: 'soft' });

      expect(mockNative.invalidate).toHaveBeenNthCalledWith(1, {
        cacheId: 'cache-invalidate-soft',
        cacheKey: 'a',
        soft: false,
      });
      expect(mockNative.invalidate).toHaveBeenNthCalledWith(2, {
        cacheId: 'cache-invalidate-soft',
        cacheKey: 'a',
        soft: true,
      });
      expect(mockNative.invalidateByTag).toHaveBeenCalledWith({
        cacheId: 'cache-invalidate-soft',
        tag: 'posters',
        soft: true,
      });
    });

    it('reads the entry back after a settled revalidation', async () => {
      const cache = await createCache('cache-revalidate');
      const entry = { cacheKey: 'k1', url: 'https://cdn.test/1.bin' };
      mockNative.revalidate = vi.fn().mockResolvedValue({ status: 'updated', cacheKey: 'k1' });
      mockNative.getEntry = vi.fn().mockResolvedValue(entry);

      const result = await cache.revalidate('k1', { force: true });

      expect(mockNative.revalidate).toHaveBeenCalledWith({
        cacheId: 'cache-revalidate',
        cacheKey: 'k1',
        force: true,
      });
      expect(result).toEqual({ status: 'updated', cacheKey: 'k1', entry });
    });

    it('turns a failed or unsupported revalidation into a result, without reading the entry', async () => {
      const cache = await createCache('cache-revalidate-failed');
      mockNative.getEntry = vi.fn();
      mockNative.revalidate = vi
        .fn()
        .mockResolvedValueOnce({
          status: 'failed',
          cacheKey: 'gone',
          error: 'no cached entry for this key',
          errorCode: 'ENTRY_NOT_FOUND',
        })
        .mockResolvedValueOnce({ status: 'unsupported', cacheKey: 'clip', reason: 'video' });

      const failed = await cache.revalidate('gone');
      expect(failed.status).toBe('failed');
      if (failed.status === 'failed') {
        expect(failed.error.message).toBe('no cached entry for this key');
        expect(failed.errorCode).toBe('ENTRY_NOT_FOUND');
      }
      expect(await cache.revalidate('clip')).toEqual({
        status: 'unsupported',
        cacheKey: 'clip',
        reason: 'video',
      });
      expect(mockNative.getEntry).not.toHaveBeenCalled();
    });

    it('release never reaches the bridge', async () => {
      const cache = await createCache('cache-release');
      mockNative.release = vi.fn();
      await expect(cache.release('k')).resolves.toBeUndefined();
      expect(mockNative.release).not.toHaveBeenCalled();
    });

    describe('network-only results', () => {
      const json = '{"held":"in memory"}';
      let created: string[];
      let revoked: string[];

      beforeEach(() => {
        created = [];
        revoked = [];
        URL.createObjectURL = vi.fn(() => {
          const url = `blob:test/${created.length}`;
          created.push(url);
          return url;
        });
        URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url); });
        mockNative.get.mockResolvedValue({
          src: '', fromCache: false, sizeBytes: 0, cacheKey: 'live.json',
          body: Buffer.from(json).toString('base64'),
        });
      });

      it('serve the body sent over the bridge as a blob: URL', async () => {
        const cache = await createCache('cache-network-only');
        const media = await cache.get('https://cdn.test/live.json', { strategy: 'network-only' });

        expect(media!.src).toBe('blob:test/0');
        expect(await media!.text()).toBe(json);
        expect(await media!.json()).toEqual({ held: 'in memory' });
        expect(new TextDecoder().decode(await media!.data())).toBe(json);
        expect(media).not.toHaveProperty('body');
      });

      it('have their blob: URLs revoked by release', async () => {
        const cache = await createCache('cache-network-only-release');
        await cache.get('https://cdn.test/live.json', { strategy: 'network-only' });
        await cache.get('https://cdn.test/live.json', { strategy: 'network-only' });

        await cache.release('live.json');

        expect(revoked).toEqual(['blob:test/0', 'blob:test/1']);
        await cache.release('live.json');
        expect(revoked).toHaveLength(2);
      });
    });

    it('does not answer `then`, so an instance is never mistaken for a promise', async () => {
      const cache = await createCache('cache-thenable');
      expect((cache as unknown as { then?: unknown }).then).toBeUndefined();
      await expect(Promise.resolve(cache)).resolves.toBe(cache);
    });
  });

  // ── prefetch - JS proxy: normalize + merge + fan-out to get() ─────────────
  //
  // `prefetch` runs entirely in the JS proxy (loops `overrides.get`, which here
  // resolves to `mockNative.get`), so we assert on the fanned-out native `get`
  // calls: the three call forms, the shared/item merge (item wins, tags union,
  // shared cacheKey dropped), the low-priority default, and the fire-and-forget
  // contract. `overrides.get` normalises a native placeholder to null, so a
  // default `{ cacheKey: '' }` mock is enough - the return value is discarded anyway.
  describe('prefetch', () => {
    let cache: NativeMediaCache;

    beforeEach(async () => {
      cache = await createCache('cache-prefetch');
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        cacheKey: 'k',
        sizeBytes: 1,
        fromCache: true,
      });
    });

    /** All native get calls' forwarded `{ url, options }`. */
    function getArgs(): Array<{ url: string; options: Record<string, unknown> }> {
      return mockNative.get.mock.calls.map((c) => ({
        url: c[0].url as string,
        options: (c[0].options ?? {}) as Record<string, unknown>,
      }));
    }

    it('single URL form: one low-priority get honoring this URL own cacheKey', async () => {
      await cache.prefetch('https://cdn.test/a.mp4', { cacheKey: 'custom-a' });

      const args = getArgs();
      expect(args).toHaveLength(1);
      expect(args[0].url).toBe('https://cdn.test/a.mp4');
      expect(args[0].options.cacheKey).toBe('custom-a');
      expect(args[0].options.priority).toBe('low');
    });

    it('does NOT warn about cacheKey on the single-URL form', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await cache.prefetch('https://cdn.test/a.mp4', { cacheKey: 'custom-a' });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('URL-array form: warms every URL at low priority with shared tags', async () => {
      await cache.prefetch(['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4'], {
        tags: ['feed'],
      });

      const args = getArgs();
      expect(args.map((a) => a.url).sort()).toEqual([
        'https://cdn.test/a.mp4',
        'https://cdn.test/b.mp4',
      ]);
      for (const a of args) {
        expect(a.options.priority).toBe('low');
        expect(a.options.tags).toEqual(['feed']);
      }
    });

    it('per-item form: item wins per field, tags union, per-item cacheKey honored', async () => {
      await cache.prefetch(
        [
          { url: 'https://cdn.test/a.mp4' }, // inherits shared wholesale
          {
            url: 'https://cdn.test/b.mp4',
            options: { cacheKey: 'key-b', tags: ['item-b'], priority: 'normal' },
          },
        ],
        { tags: ['shared'] },
      );

      const byUrl = Object.fromEntries(getArgs().map((a) => [a.url, a.options]));

      expect(byUrl['https://cdn.test/a.mp4'].tags).toEqual(['shared']);
      expect(byUrl['https://cdn.test/a.mp4'].priority).toBe('low');
      expect(byUrl['https://cdn.test/a.mp4'].cacheKey).toBeUndefined();

      expect((byUrl['https://cdn.test/b.mp4'].tags as string[]).sort()).toEqual([
        'item-b',
        'shared',
      ]);
      expect(byUrl['https://cdn.test/b.mp4'].priority).toBe('normal');
      expect(byUrl['https://cdn.test/b.mp4'].cacheKey).toBe('key-b');
    });

    it('drops a shared cacheKey and warns (would collide across URLs)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await cache.prefetch(
        [{ url: 'https://cdn.test/a.mp4' }, { url: 'https://cdn.test/b.mp4' }],
        { cacheKey: 'shared-key' } as GetOptionsLike,
      );

      // Structured, so the assertion is on the record rather than on prose:
      // the event names the misuse and the context names the field.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1]).toBe('api.misuse');
      expect(warn.mock.calls[0][2]).toMatchObject({ field: 'cacheKey' });
      for (const a of getArgs()) {
        expect(a.options.cacheKey).toBeUndefined();
      }
      warn.mockRestore();
    });

    it('is a no-op for an empty batch (no native gets)', async () => {
      await cache.prefetch([]);
      expect(mockNative.get).not.toHaveBeenCalled();
    });

    it('resolves (does not reject) even when a per-URL get fails', async () => {
      mockNative.get.mockReset();
      mockNative.get
        .mockRejectedValueOnce(new Error('boom-500'))
        .mockResolvedValueOnce({ src: 'file:///y', cacheKey: 'k2', sizeBytes: 1, fromCache: true });

      await expect(
        cache.prefetch(['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4']),
      ).resolves.toBeUndefined();
      expect(mockNative.get).toHaveBeenCalledTimes(2);
    });
  });
});

// A loose GetOptions-ish shape for the "shared cacheKey" negative test, which
// deliberately passes a field the public type discourages.
type GetOptionsLike = Parameters<NativeMediaCache['get']>[1];

describe('attachBodyMethods (capacitor)', () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const wire = {
    src: 'file:///cache/photo.jpg',
    fromCache: true,
    sizeBytes: 1024,
    cacheKey: 'https://cdn.test/photo.jpg',
  };

  it('preserves wire fields verbatim', async () => {
    const result = attachBodyMethods(wire);
    expect(result.src).toBe(wire.src);
    expect(result.fromCache).toBe(wire.fromCache);
    expect(result.sizeBytes).toBe(wire.sizeBytes);
    expect(result.cacheKey).toBe(wire.cacheKey);
  });

  it('data() reads bytes from src via fetch and returns ArrayBuffer', async () => {
    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(buffer),
    });

    const result = attachBodyMethods(wire);
    const got = await result.data();
    expect(fetchMock).toHaveBeenCalledWith(wire.src);
    expect(got).toBe(buffer);
  });

  it('text() reads string from src via fetch', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.resolve('hello world'),
    });

    const result = attachBodyMethods(wire);
    expect(await result.text()).toBe('hello world');
  });

  it('json<T>() parses JSON body', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ a: 1, b: 'two' }),
    });

    const result = attachBodyMethods(wire);
    const parsed = await result.json<{ a: number; b: string }>();
    expect(parsed).toEqual({ a: 1, b: 'two' });
  });

  it('throws a descriptive error on non-2xx fetch', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    const result = attachBodyMethods(wire);
    await expect(result.data()).rejects.toThrow(/media-cache-capacitor.*Failed to read cached body.*photo\.jpg.*500/);
  });
});
