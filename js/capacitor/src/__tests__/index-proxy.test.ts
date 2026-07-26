// @vitest-environment jsdom
/**
 * Tests for the Capacitor MediaCache TS wrapper (`src/index.ts`).
 *
 * This is the Capacitor equivalent of RN's `MediaCache.test.ts`: it mocks
 * `@capacitor/core.registerPlugin` to return a controllable fake native
 * plugin, then exercises the Proxy + signed-URL-resolver orchestration layer
 * that sits between consumer code and the native iOS/Android bridge.
 *
 * What we're covering here (no real native bridge):
 *  - `create` strips `resolveSignedUrl` before crossing the bridge and stores
 *    the resolver in the per-cacheId config-level resolver map.
 *  - `destroy` drops the resolver and forwards to native.
 *  - `get` passes through unchanged when no resolver is configured.
 *  - `get` with a per-request resolver swaps the URL, strips the function,
 *    and forwards a derived `cacheKey` so native can still dedupe.
 *  - `get` with a config-level resolver does the same.
 *  - Per-request resolver overrides the config-level one.
 *  - Signed-URL 403 retry: when native returns null (or a 403-shaped error)
 *    and strategy allows it, the resolver is called a second time and the
 *    fresh URL is retried. `cache-only` skips the retry.
 *  - Native "empty placeholder" result (`{ key: '' }`) is normalised to null.
 *  - Unknown methods fall through the Proxy to native untouched.
 *  - `setPluginRef` is wired up at module init.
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
    getStats: vi.fn(),
    addListener: vi.fn(),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    removeCacheListener: vi.fn(),
    setProgressCadence: vi.fn(),
    clearProgressCadence: vi.fn(),
  };
  return { native };
});

vi.mock('@capacitor/core', () => ({
  registerPlugin: vi.fn(() => hoisted.native),
  // The player module (transitively imported by ./index) references `Capacitor`.
  Capacitor: { isNativePlatform: vi.fn(() => false) },
  WebPlugin: class {
    notifyListeners(_name: string, _data: unknown) {}
  },
}));

// Stub `./media-cache-player` so module init doesn't register a custom element
// and doesn't pull in the whole player implementation we don't care about here.
vi.mock('../media-cache-player', () => ({
  MediaCachePlayerElement: class {},
}));

// Import AFTER mocks are declared. The mocks are hoisted by Vitest regardless,
// but keeping the import here makes the data flow obvious.
import { MediaCache } from '../index';
import { getPluginRef } from '../plugin-ref';
import type { CacheConfig, SignedUrlResolver } from '../definitions';

const { native: mockNative } = hoisted;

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

async function createCache(
  cacheId: string,
  config: Partial<CacheConfig> = {},
  resolveSignedUrl?: SignedUrlResolver,
) {
  stubCreate(cacheId);
  const full: CacheConfig = { name: cacheId, ...config, resolveSignedUrl };
  await MediaCache.create({ config: full });
  return cacheId;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('Capacitor MediaCache TS wrapper (index.ts)', () => {
  beforeEach(() => {
    resetNative();
  });

  // ── Module init ────────────────────────────────────────────────────────────

  describe('module init', () => {
    it('registers the native plugin proxy via plugin-ref after load', () => {
      const ref = getPluginRef();
      expect(ref).toBe(MediaCache);
    });

    it('exposes pass-through methods via the Proxy', () => {
      // Any method accessed on `MediaCache` that isn't overridden must resolve
      // to the underlying native plugin function.
      expect(typeof MediaCache.has).toBe('function');
      expect(typeof MediaCache.invalidate).toBe('function');
      expect(typeof MediaCache.clear).toBe('function');
      expect(typeof MediaCache.getStats).toBe('function');
    });
  });

  // ── create ────────────────────────────────────────────────────────────────

  describe('create', () => {
    afterEach(async () => {
      // Leave resolver map clean between tests.
      try {
        await MediaCache.destroy({ cacheId: 'cache-create' });
      } catch {
        /* not created in this test */
      }
    });

    it('forwards config to native and returns the cacheId', async () => {
      stubCreate('cache-create');
      const result = await MediaCache.create({
        config: { name: 'cache-create', maxSizeBytes: 1_000 },
      });

      expect(result).toEqual({ cacheId: 'cache-create' });
      expect(mockNative.create).toHaveBeenCalledTimes(1);
      expect(mockNative.create).toHaveBeenCalledWith({
        config: { name: 'cache-create', maxSizeBytes: 1_000 },
      });
    });

    it('strips `resolveSignedUrl` from the config before calling native', async () => {
      stubCreate('cache-create');
      const resolver = vi.fn();

      await MediaCache.create({
        config: {
          name: 'cache-create',
          maxSizeBytes: 1_000,
          resolveSignedUrl: resolver,
        } as CacheConfig,
      });

      const passed = mockNative.create.mock.calls[0][0].config;
      expect(passed.name).toBe('cache-create');
      expect(passed.maxSizeBytes).toBe(1_000);
      expect(passed.resolveSignedUrl).toBeUndefined();
    });

    it('handles missing config gracefully (no resolver to store)', async () => {
      mockNative.create.mockResolvedValue({ cacheId: 'cache-bare' });
      // The override path guards against `options.config` being undefined.
      const res = await MediaCache.create({
        config: undefined as unknown as CacheConfig,
      });
      expect(res.cacheId).toBe('cache-bare');
      expect(mockNative.create).toHaveBeenCalledWith({ config: {} });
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
      await MediaCache.create({
        config: { name: 'cache-create', retry },
      });
      const forwarded = mockNative.create.mock.calls[0][0].config;
      expect(forwarded.retry).toEqual(retry);
    });
  });

  // ── destroy ───────────────────────────────────────────────────────────────

  describe('destroy', () => {
    it('forwards to native', async () => {
      stubCreate('cache-destroy');
      await MediaCache.create({ config: { name: 'cache-destroy' } });

      mockNative.destroy.mockResolvedValue(undefined);
      await MediaCache.destroy({ cacheId: 'cache-destroy' });
      expect(mockNative.destroy).toHaveBeenCalledWith({
        cacheId: 'cache-destroy',
      });
    });

    it('removes a stored resolver so future get() calls do not re-invoke it', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/a?sig=1',
        expiresAt: 0,
      });

      await createCache(
        'cache-destroy-resolver',
        { name: 'cache-destroy-resolver' },
        resolver,
      );

      // Destroy clears the resolver map entry.
      mockNative.destroy.mockResolvedValue(undefined);
      await MediaCache.destroy({ cacheId: 'cache-destroy-resolver' });

      // Re-create the same cacheId without a resolver. `get` must not call
      // the old (now-removed) resolver.
      stubCreate('cache-destroy-resolver');
      await MediaCache.create({
        config: { name: 'cache-destroy-resolver' },
      });

      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'https://cdn.test/a',
        sizeBytes: 1,
        fromCache: true,
      });
      await MediaCache.get({
        cacheId: 'cache-destroy-resolver',
        url: 'https://cdn.test/a',
      });

      expect(resolver).not.toHaveBeenCalled();
    });
  });

  // ── get — no resolver ─────────────────────────────────────────────────────

  describe('get (no resolver)', () => {
    beforeEach(async () => {
      await createCache('cache-plain');
    });
    afterEach(async () => {
      try {
        await MediaCache.destroy({ cacheId: 'cache-plain' });
      } catch {}
    });

    it('passes through url + options unchanged', async () => {
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await MediaCache.get({
        cacheId: 'cache-plain',
        url: 'https://cdn.test/a',
        options: { strategy: 'network-first', ttl: 60 },
      });

      expect(mockNative.get).toHaveBeenCalledTimes(1);
      expect(mockNative.get).toHaveBeenCalledWith({
        cacheId: 'cache-plain',
        url: 'https://cdn.test/a',
        options: { strategy: 'network-first', ttl: 60 },
      });
    });

    it('returns the wire fields plus body-reader methods on success', async () => {
      const raw = {
        src: 'file:///hit',
        key: 'https://cdn.test/a',
        sizeBytes: 123,
        fromCache: true,
      };
      mockNative.get.mockResolvedValue(raw);

      const result = await MediaCache.get({
        cacheId: 'cache-plain',
        url: 'https://cdn.test/a',
      });

      expect(result).not.toBeNull();
      expect(result!.src).toBe(raw.src);
      expect(result!.key).toBe(raw.key);
      expect(result!.sizeBytes).toBe(raw.sizeBytes);
      expect(result!.fromCache).toBe(raw.fromCache);
      expect(typeof result!.data).toBe('function');
      expect(typeof result!.text).toBe('function');
      expect(typeof result!.json).toBe('function');
    });

    it('normalises a native empty-placeholder result to null', async () => {
      // Native plugins (Android/iOS) return `{ src: '', key: '', sizeBytes: 0,
      // fromCache: false }` when the underlying get returned null. The Proxy
      // must convert that to `null`.
      mockNative.get.mockResolvedValue({
        src: '',
        key: '',
        sizeBytes: 0,
        fromCache: false,
      });

      const result = await MediaCache.get({
        cacheId: 'cache-plain',
        url: 'https://cdn.test/missing',
      });

      expect(result).toBeNull();
    });

    it('rethrows native errors that are not 403/forbidden', async () => {
      mockNative.get.mockRejectedValue(new Error('boom-500'));

      await expect(
        MediaCache.get({
          cacheId: 'cache-plain',
          url: 'https://cdn.test/a',
        }),
      ).rejects.toThrow('boom-500');
    });

    it('forwards per-request RetryConfig override to native unchanged', async () => {
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await MediaCache.get({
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
      });
    });
  });

  // ── get — per-request resolver ────────────────────────────────────────────

  describe('get (per-request resolver)', () => {
    beforeEach(async () => {
      await createCache('cache-req-resolver');
    });
    afterEach(async () => {
      try {
        await MediaCache.destroy({ cacheId: 'cache-req-resolver' });
      } catch {}
    });

    it('calls the resolver, swaps the URL, strips the fn, and forwards a cacheKey', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/a?sig=abc',
        expiresAt: 0,
      });
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'https://cdn.test/a',
        sizeBytes: 5,
        fromCache: false,
      });

      await MediaCache.get({
        cacheId: 'cache-req-resolver',
        url: 'https://cdn.test/a',
        options: { resolveSignedUrl: resolver, strategy: 'cache-first' },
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
        key: 'k',
        sizeBytes: 1,
        fromCache: false,
      });

      await MediaCache.get({
        cacheId: 'cache-req-resolver',
        url: 'https://cdn.test/a',
        options: { resolveSignedUrl: resolver as SignedUrlResolver },
      });

      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/a?sig=raw');
    });

    it('falls back to the original URL if the resolver returns a nullish result', async () => {
      const resolver = vi.fn().mockResolvedValue(null);
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'k',
        sizeBytes: 1,
        fromCache: false,
      });

      await MediaCache.get({
        cacheId: 'cache-req-resolver',
        url: 'https://cdn.test/original',
        options: { resolveSignedUrl: resolver as SignedUrlResolver },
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
        key: 'stable-key',
        sizeBytes: 1,
        fromCache: false,
      });

      await MediaCache.get({
        cacheId: 'cache-req-resolver',
        url: 'https://cdn.test/dynamic?v=1',
        options: {
          cacheKey: 'stable-key',
          resolveSignedUrl: resolver as SignedUrlResolver,
        },
      });

      // Resolver receives the stable cacheKey, not the raw URL.
      expect(resolver).toHaveBeenCalledWith('stable-key');
      // Native gets the resolved URL and the explicit cacheKey preserved.
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/kkey?sig=k');
      expect(passed.options.cacheKey).toBe('stable-key');
    });
  });

  // ── get — config-level resolver ───────────────────────────────────────────

  describe('get (config-level resolver)', () => {
    it('uses the config-level resolver when no per-request one is provided', async () => {
      const configResolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/cfg?sig=cfg',
        expiresAt: 0,
      });
      await createCache('cache-cfg-resolver', {}, configResolver);

      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'k',
        sizeBytes: 1,
        fromCache: false,
      });
      await MediaCache.get({
        cacheId: 'cache-cfg-resolver',
        url: 'https://cdn.test/cfg',
      });

      expect(configResolver).toHaveBeenCalledTimes(1);
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/cfg?sig=cfg');

      await MediaCache.destroy({ cacheId: 'cache-cfg-resolver' });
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
      await createCache('cache-both-resolver', {}, configResolver);

      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'k',
        sizeBytes: 1,
        fromCache: false,
      });
      await MediaCache.get({
        cacheId: 'cache-both-resolver',
        url: 'https://cdn.test/x',
        options: { resolveSignedUrl: reqResolver as SignedUrlResolver },
      });

      expect(reqResolver).toHaveBeenCalledTimes(1);
      expect(configResolver).not.toHaveBeenCalled();
      const passed = mockNative.get.mock.calls[0][0];
      expect(passed.url).toBe('https://signed.test/req');

      await MediaCache.destroy({ cacheId: 'cache-both-resolver' });
    });
  });

  // ── get — 403 signed-URL retry ────────────────────────────────────────────

  describe('get (403 signed-URL retry)', () => {
    afterEach(async () => {
      try {
        await MediaCache.destroy({ cacheId: 'cache-retry' });
      } catch {}
    });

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
      await createCache('cache-retry', {}, resolver);

      // First native call returns null (empty placeholder), second succeeds.
      mockNative.get
        .mockResolvedValueOnce({
          src: '',
          key: '',
          sizeBytes: 0,
          fromCache: false,
        })
        .mockResolvedValueOnce({
          src: 'file:///hit',
          key: 'https://cdn.test/a',
          sizeBytes: 42,
          fromCache: false,
        });

      const result = await MediaCache.get({
        cacheId: 'cache-retry',
        url: 'https://cdn.test/a',
      });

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
      await createCache('cache-retry', {}, resolver);

      mockNative.get
        .mockRejectedValueOnce(new Error('HTTP 403 Forbidden'))
        .mockResolvedValueOnce({
          src: 'file:///hit',
          key: 'https://cdn.test/a',
          sizeBytes: 9,
          fromCache: false,
        });

      const result = await MediaCache.get({
        cacheId: 'cache-retry',
        url: 'https://cdn.test/a',
      });

      expect(resolver).toHaveBeenCalledTimes(2);
      expect(mockNative.get).toHaveBeenCalledTimes(2);
      expect(result?.sizeBytes).toBe(9);
    });

    it('does NOT retry when strategy is cache-only', async () => {
      const resolver = vi.fn().mockResolvedValue({
        url: 'https://signed.test/a?sig=1',
        expiresAt: 0,
      });
      await createCache('cache-retry', {}, resolver);

      mockNative.get.mockResolvedValue({
        src: '',
        key: '',
        sizeBytes: 0,
        fromCache: false,
      });

      const result = await MediaCache.get({
        cacheId: 'cache-retry',
        url: 'https://cdn.test/a',
        options: { strategy: 'cache-only' },
      });

      expect(result).toBeNull();
      // Resolver called exactly once (initial URL sign), no retry.
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(mockNative.get).toHaveBeenCalledTimes(1);
    });

    it('does NOT retry when the refreshed URL equals the original', async () => {
      // If the resolver returns the exact same URL, we must not re-call native.
      const sameUrl = { url: 'https://signed.test/a?sig=same', expiresAt: 0 };
      const resolver = vi.fn().mockResolvedValue(sameUrl);
      await createCache('cache-retry', {}, resolver);

      mockNative.get.mockResolvedValue({
        src: '',
        key: '',
        sizeBytes: 0,
        fromCache: false,
      });

      const result = await MediaCache.get({
        cacheId: 'cache-retry',
        url: 'https://cdn.test/a',
      });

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
      await createCache('cache-retry', {}, resolver);

      mockNative.get.mockRejectedValue(new Error('network unreachable'));

      await expect(
        MediaCache.get({
          cacheId: 'cache-retry',
          url: 'https://cdn.test/a',
        }),
      ).rejects.toThrow('network unreachable');
      expect(mockNative.get).toHaveBeenCalledTimes(1);
    });
  });

  // ── put — JS proxy: bytes → base64 + cacheKey guard ──────────────────────

  describe('put', () => {
    beforeEach(async () => {
      await createCache('cache-put');
    });
    afterEach(async () => {
      try {
        await MediaCache.destroy({ cacheId: 'cache-put' });
      } catch {}
    });

    it('forwards Uint8Array data to native as base64', async () => {
      mockNative.put.mockResolvedValue({ key: 'native-key' });
      const data = new Uint8Array([1, 2, 3, 4, 5]);
      const result = await MediaCache.put({
        cacheId: 'cache-put',
        url: 'https://cdn.test/asset.bin',
        data,
      });

      expect(result).toEqual({ key: 'native-key' });
      expect(mockNative.put).toHaveBeenCalledTimes(1);
      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.cacheId).toBe('cache-put');
      expect(passed.url).toBe('https://cdn.test/asset.bin');
      // Base64 encoding of [1,2,3,4,5] is "AQIDBAU=" — the wire format
      // every native plugin (Android Base64.decode + iOS NSData
      // base64Encoded) decodes back to the original bytes.
      expect(typeof passed.data).toBe('string');
      expect(passed.data).toBe('AQIDBAU=');
    });

    it('forwards ArrayBuffer data via the same base64 path', async () => {
      mockNative.put.mockResolvedValue({ key: 'k' });
      const buf = new Uint8Array([10, 20, 30]).buffer;
      await MediaCache.put({
        cacheId: 'cache-put',
        url: 'https://cdn.test/x',
        data: buf,
      });
      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.data).toBe('ChQe');
    });

    it('passes through pre-base64-encoded strings unchanged', async () => {
      // Lets advanced callers skip the encode round-trip when they
      // already have base64 (e.g. data fetched from a server-side
      // signing endpoint).
      mockNative.put.mockResolvedValue({ key: 'k' });
      await MediaCache.put({
        cacheId: 'cache-put',
        url: 'https://cdn.test/y',
        data: 'AQIDBAU=',
      });
      expect(mockNative.put.mock.calls[0][0].data).toBe('AQIDBAU=');
    });

    it('forwards url=null + cacheKey to native (key-only put)', async () => {
      mockNative.put.mockResolvedValue({ key: 'put-keyless' });
      const result = await MediaCache.put({
        cacheId: 'cache-put',
        url: null,
        data: new Uint8Array([99]),
        options: { cacheKey: 'put-keyless' },
      });

      expect(result.key).toBe('put-keyless');
      const passed = mockNative.put.mock.calls[0][0];
      expect(passed.url).toBeNull();
      expect(passed.options.cacheKey).toBe('put-keyless');
    });

    it('throws synchronously when url is null and cacheKey is missing', async () => {
      // Cross-SDK contract — every other binding (Swift/Kotlin/RN/
      // Flutter) enforces this guard before doing any I/O. Surfacing
      // it in the JS proxy means consumers fail-fast without paying
      // for a bridge round-trip.
      await expect(
        MediaCache.put({
          cacheId: 'cache-put',
          url: null,
          data: new Uint8Array([1]),
        }),
      ).rejects.toThrow(/cacheKey is required/);
      expect(mockNative.put).not.toHaveBeenCalled();
    });

    it('forwards persistable PutOptions verbatim to native', async () => {
      mockNative.put.mockResolvedValue({ key: 'k' });
      await MediaCache.put({
        cacheId: 'cache-put',
        url: 'https://cdn.test/asset',
        data: new Uint8Array([1]),
        options: {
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
        },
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

  // ── on / removeCacheListener — cache-level producer cadence ───────────────
  //
  // A keyless `on(…, { everyMs })` is the cache-level analogue of RN's
  // `MediaCache.on(type, cb, { everyMs })`: it registers a GLOBAL producer
  // cadence floor (pushed to native as the `"*"` key) and relaxes it when the
  // matching `removeCacheListener` fires. `everyMs` cannot cross the native
  // bridge as a producer knob, so the JS proxy aggregates and pushes resolved
  // diffs via `setProgressCadence` / `clearProgressCadence`.
  describe('on / removeCacheListener (producer cadence)', () => {
    // Distinct cacheId per test: the aggregator (`cadences` map in index.ts) is
    // module-scoped and only torn down on `destroy`, so sharing a cacheId would
    // leak diff-suppression state across cases.
    beforeEach(() => {
      mockNative.on.mockResolvedValue({ listenerId: 'L1' });
      mockNative.removeCacheListener.mockResolvedValue(undefined);
      mockNative.setProgressCadence.mockResolvedValue(undefined);
      mockNative.clearProgressCadence.mockResolvedValue(undefined);
    });

    it('registers a global (kind 0, key "*") floor for downloadProgress everyMs', async () => {
      await MediaCache.on({
        cacheId: 'cad-a',
        eventType: 'downloadProgress',
        everyMs: 40,
      });

      // Native filter still installed exactly once, with everyMs stripped.
      expect(mockNative.on).toHaveBeenCalledWith({
        cacheId: 'cad-a',
        eventType: 'downloadProgress',
      });
      // Global floor pushed as the "*" key so native applies it to every key.
      expect(mockNative.setProgressCadence).toHaveBeenCalledWith({
        cacheId: 'cad-a',
        kind: 0,
        key: '*',
        intervalMs: 40,
        minBytes: -1,
      });
    });

    it('does not register a cadence when everyMs is omitted', async () => {
      await MediaCache.on({ cacheId: 'cad-b', eventType: 'downloadProgress' });
      expect(mockNative.setProgressCadence).not.toHaveBeenCalled();
    });

    it('ignores everyMs for non-progress event types', async () => {
      await MediaCache.on({
        cacheId: 'cad-c',
        eventType: 'downloadCompleted',
        everyMs: 40,
      });
      expect(mockNative.setProgressCadence).not.toHaveBeenCalled();
    });

    it('relaxes the global floor when its listener is removed', async () => {
      mockNative.on.mockResolvedValue({ listenerId: 'L-relax' });
      await MediaCache.on({
        cacheId: 'cad-d',
        eventType: 'downloadProgress',
        everyMs: 40,
      });
      expect(mockNative.setProgressCadence).toHaveBeenCalledTimes(1);

      await MediaCache.removeCacheListener({
        cacheId: 'cad-d',
        listenerId: 'L-relax',
      });
      // Producer relaxes (no live subscriber left) + native filter detached.
      expect(mockNative.clearProgressCadence).toHaveBeenCalledWith({
        cacheId: 'cad-d',
        kind: 0,
        key: '*',
      });
      expect(mockNative.removeCacheListener).toHaveBeenCalledWith({
        cacheId: 'cad-d',
        listenerId: 'L-relax',
      });
    });

    it('takes the finest everyMs across two keyless subscribers', async () => {
      mockNative.on
        .mockResolvedValueOnce({ listenerId: 'coarse' })
        .mockResolvedValueOnce({ listenerId: 'fine' });

      await MediaCache.on({
        cacheId: 'cad-e',
        eventType: 'downloadProgress',
        everyMs: 200,
      });
      await MediaCache.on({
        cacheId: 'cad-e',
        eventType: 'downloadProgress',
        everyMs: 50,
      });

      // Diff-suppressed: first push 200, then re-push 50 (the new min).
      const pushes = mockNative.setProgressCadence.mock.calls.map(
        (c) => c[0].intervalMs,
      );
      expect(pushes).toEqual([200, 50]);

      // Removing the fine one relaxes back up to the coarse floor (200).
      await MediaCache.removeCacheListener({ cacheId: 'cad-e', listenerId: 'fine' });
      const last = mockNative.setProgressCadence.mock.calls.at(-1)?.[0];
      expect(last).toMatchObject({ key: '*', intervalMs: 200 });
      // The coarse floor is still live, so nothing is cleared yet.
      expect(mockNative.clearProgressCadence).not.toHaveBeenCalled();
    });

    it('removeCacheListener without a cadence entry just detaches the filter', async () => {
      mockNative.on.mockResolvedValue({ listenerId: 'plain' });
      await MediaCache.on({ cacheId: 'cad-f', eventType: 'downloadProgress' });
      await MediaCache.removeCacheListener({ cacheId: 'cad-f', listenerId: 'plain' });
      expect(mockNative.clearProgressCadence).not.toHaveBeenCalled();
      expect(mockNative.removeCacheListener).toHaveBeenCalledWith({
        cacheId: 'cad-f',
        listenerId: 'plain',
      });
    });
  });

  // ── Proxy pass-through ────────────────────────────────────────────────────

  describe('Proxy pass-through', () => {
    it('routes non-overridden methods straight to the native plugin', async () => {
      mockNative.has.mockResolvedValue({ hit: true });
      mockNative.invalidate.mockResolvedValue({ removed: 1 });
      mockNative.clear.mockResolvedValue(undefined);
      mockNative.getStats.mockResolvedValue({
        entries: 3,
        sizeBytes: 10,
        hits: 2,
        misses: 1,
      });

      const hasResult = await MediaCache.has({
        cacheId: 'x',
        url: 'https://cdn.test/a',
      });
      const invResult = await MediaCache.invalidate({
        cacheId: 'x',
        url: 'https://cdn.test/a',
      });
      await MediaCache.clear({ cacheId: 'x' });
      const stats = await MediaCache.getStats({ cacheId: 'x' });

      expect(hasResult).toEqual({ hit: true });
      expect(invResult).toEqual({ removed: 1 });
      expect(stats.entries).toBe(3);

      expect(mockNative.has).toHaveBeenCalledWith({
        cacheId: 'x',
        url: 'https://cdn.test/a',
      });
      expect(mockNative.invalidate).toHaveBeenCalledWith({
        cacheId: 'x',
        url: 'https://cdn.test/a',
      });
      expect(mockNative.clear).toHaveBeenCalledWith({ cacheId: 'x' });
      expect(mockNative.getStats).toHaveBeenCalledWith({ cacheId: 'x' });
    });
  });

  // ── prefetch — JS proxy: normalize + merge + fan-out to get() ─────────────
  //
  // `prefetch` runs entirely in the JS proxy (loops `overrides.get`, which here
  // resolves to `mockNative.get`), so we assert on the fanned-out native `get`
  // calls: the three call forms, the shared/item merge (item wins, tags union,
  // shared cacheKey dropped), the low-priority default, and the fire-and-forget
  // contract. `overrides.get` normalises a native placeholder to null, so a
  // default `{ key: '' }` mock is enough — the return value is discarded anyway.
  describe('prefetch', () => {
    beforeEach(async () => {
      await createCache('cache-prefetch');
      mockNative.get.mockResolvedValue({
        src: 'file:///x',
        key: 'k',
        sizeBytes: 1,
        fromCache: true,
      });
    });
    afterEach(async () => {
      try {
        await MediaCache.destroy({ cacheId: 'cache-prefetch' });
      } catch {}
    });

    /** All native get calls' forwarded `{ url, options }`. */
    function getArgs(): Array<{ url: string; options: Record<string, unknown> }> {
      return mockNative.get.mock.calls.map((c) => ({
        url: c[0].url as string,
        options: (c[0].options ?? {}) as Record<string, unknown>,
      }));
    }

    it('single URL form: one low-priority get honoring this URL own cacheKey', async () => {
      await MediaCache.prefetch({
        cacheId: 'cache-prefetch',
        input: 'https://cdn.test/a.mp4',
        sharedOptions: { cacheKey: 'custom-a' },
      });

      const args = getArgs();
      expect(args).toHaveLength(1);
      expect(args[0].url).toBe('https://cdn.test/a.mp4');
      expect(args[0].options.cacheKey).toBe('custom-a');
      expect(args[0].options.priority).toBe('low');
    });

    it('does NOT warn about cacheKey on the single-URL form', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await MediaCache.prefetch({
        cacheId: 'cache-prefetch',
        input: 'https://cdn.test/a.mp4',
        sharedOptions: { cacheKey: 'custom-a' },
      });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('URL-array form: warms every URL at low priority with shared tags', async () => {
      await MediaCache.prefetch({
        cacheId: 'cache-prefetch',
        input: ['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4'],
        sharedOptions: { tags: ['feed'] },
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
      await MediaCache.prefetch({
        cacheId: 'cache-prefetch',
        input: [
          { url: 'https://cdn.test/a.mp4' }, // inherits shared wholesale
          {
            url: 'https://cdn.test/b.mp4',
            options: { cacheKey: 'key-b', tags: ['item-b'], priority: 'normal' },
          },
        ],
        sharedOptions: { tags: ['shared'] },
      });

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
      await MediaCache.prefetch({
        cacheId: 'cache-prefetch',
        input: [{ url: 'https://cdn.test/a.mp4' }, { url: 'https://cdn.test/b.mp4' }],
        sharedOptions: { cacheKey: 'shared-key' } as GetOptionsLike,
      });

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
      await MediaCache.prefetch({ cacheId: 'cache-prefetch', input: [] });
      expect(mockNative.get).not.toHaveBeenCalled();
    });

    it('resolves (does not reject) even when a per-URL get fails', async () => {
      mockNative.get.mockReset();
      mockNative.get
        .mockRejectedValueOnce(new Error('boom-500'))
        .mockResolvedValueOnce({ src: 'file:///y', key: 'k2', sizeBytes: 1, fromCache: true });

      await expect(
        MediaCache.prefetch({
          cacheId: 'cache-prefetch',
          input: ['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4'],
        }),
      ).resolves.toBeUndefined();
      expect(mockNative.get).toHaveBeenCalledTimes(2);
    });
  });
});

// A loose GetOptions-ish shape for the "shared cacheKey" negative test, which
// deliberately passes a field the public type discourages.
type GetOptionsLike = Parameters<typeof MediaCache.get>[0]['options'];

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
    key: 'https://cdn.test/photo.jpg',
  };

  it('preserves wire fields verbatim', async () => {
    const { attachBodyMethods } = await import('../index');
    const result = attachBodyMethods(wire);
    expect(result.src).toBe(wire.src);
    expect(result.fromCache).toBe(wire.fromCache);
    expect(result.sizeBytes).toBe(wire.sizeBytes);
    expect(result.key).toBe(wire.key);
  });

  it('data() reads bytes from src via fetch and returns ArrayBuffer', async () => {
    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(buffer),
    });

    const { attachBodyMethods } = await import('../index');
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

    const { attachBodyMethods } = await import('../index');
    const result = attachBodyMethods(wire);
    expect(await result.text()).toBe('hello world');
  });

  it('json<T>() parses JSON body', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ a: 1, b: 'two' }),
    });

    const { attachBodyMethods } = await import('../index');
    const result = attachBodyMethods(wire);
    const parsed = await result.json<{ a: number; b: string }>();
    expect(parsed).toEqual({ a: 1, b: 'two' });
  });

  it('throws a descriptive error on non-2xx fetch', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    const { attachBodyMethods } = await import('../index');
    const result = attachBodyMethods(wire);
    await expect(result.data()).rejects.toThrow(/media-cache-capacitor.*Failed to read cached body.*photo\.jpg.*500/);
  });
});
