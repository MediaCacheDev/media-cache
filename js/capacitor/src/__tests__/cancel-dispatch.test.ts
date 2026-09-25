// @vitest-environment jsdom
/**
 * Dispatch tests for subscriber-aware cancellation on the Capacitor bridge.
 *
 * Several `getLive()`s for one URL are deduplicated onto a single transfer in the
 * native engine, so a cancel keyed only on the cache key abandons the bytes for
 * every caller sharing it - closing one popup would blank the same image in a nav
 * bar. The engine can refcount instead, but only if each caller is named:
 * `getLive()` mints an id, sends it as `requestId`, and `handle.cancel()` sends
 * the same id back so the engine can decide whether anyone is left.
 *
 * These guard that plumbing across the plugin wire. The refcount *semantics* (who
 * wins, when bytes are discarded) are covered by test_cancel_refcount.cpp in the
 * native suite.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => {
  const native = {
    create: vi.fn(),
    destroy: vi.fn(),
    get: vi.fn(),
    cancelDownload: vi.fn(),
    cancelAllDownloads: vi.fn(),
    on: vi.fn(),
    addListener: vi.fn(),
    removeCacheListener: vi.fn(),
    setProgressCadence: vi.fn(),
    clearProgressCadence: vi.fn(),
  };
  return { native };
});

vi.mock('@capacitor/core', () => ({
  registerPlugin: vi.fn(() => hoisted.native),
  Capacitor: { isNativePlatform: vi.fn(() => true), getPlatform: vi.fn(() => 'ios') },
  WebPlugin: class {
    notifyListeners(_name: string, _data: unknown) {}
  },
}));

vi.mock('../media-cache-player', () => ({
  MediaCachePlayerElement: class {},
}));

import { MediaCache } from '../index';
import type { CacheInstance } from '../cache-instance';

const { native: mockNative } = hoisted;
const URL = 'https://cdn.test/hero.jpg';

describe('handle.cancel() - request-scoped cancellation dispatch', () => {
  let cache: CacheInstance;

  beforeEach(async () => {
    for (const fn of Object.values(mockNative)) fn.mockReset();
    mockNative.create.mockResolvedValue({ cacheId: 'cancel-dispatch' });
    mockNative.get.mockResolvedValue({ src: 'file:///hero.jpg', key: URL, sizeBytes: 3 });
    mockNative.cancelDownload.mockResolvedValue(undefined);
    mockNative.cancelAllDownloads.mockResolvedValue(undefined);
    mockNative.on.mockResolvedValue({ listenerId: 1 });
    mockNative.addListener.mockResolvedValue({ remove: async () => {} });
    cache = await MediaCache.create({ name: 'cancel-dispatch' });
  });

  function sentRequestId(callIndex = 0): unknown {
    return (mockNative.get.mock.calls[callIndex][0] as { requestId?: unknown }).requestId;
  }

  it('sends a requestId with every getLive so the fetch has an identity to cancel', async () => {
    const handle = cache.getLive(URL);
    await handle;
    expect(sentRequestId()).toEqual(expect.any(Number));
  });

  it('gives two handles for the same url different identities', async () => {
    await Promise.all([cache.getLive(URL), cache.getLive(URL)]);
    expect(sentRequestId(0)).not.toBe(sentRequestId(1));
  });

  it('cancels by identity, so the shared download survives while others wait', async () => {
    const handle = cache.getLive(URL);
    const id = sentRequestId();

    handle.cancel();

    expect(mockNative.cancelDownload).toHaveBeenCalledWith({
      cacheId: 'cancel-dispatch',
      key: URL,
      requestId: id,
    });
    expect(handle.state.status).toBe('cancelled');
    await handle;
  });

  it('omits the identity when the caller stops the download outright', async () => {
    await cache.cancelDownload({ key: URL });
    expect(mockNative.cancelDownload).toHaveBeenCalledWith({
      cacheId: 'cancel-dispatch',
      key: URL,
    });
  });

  // The engine reports its own abort as a failed get; the handles the cache
  // just cancelled must read as cancelled, as they do after `handle.cancel()`.
  it('cancelDownload settles every loading handle for the key as cancelled', async () => {
    const hang = () => new Promise<never>(() => {});
    mockNative.get.mockImplementationOnce(hang).mockImplementationOnce(hang).mockImplementationOnce(hang);
    const shared = [cache.getLive(URL), cache.getLive(URL)];
    const other = cache.getLive('https://cdn.test/other.jpg');

    await cache.cancelDownload({ key: URL });

    for (const h of shared) {
      expect(h.state.status).toBe('cancelled');
      await expect(h).resolves.toBeNull();
    }
    expect(other.state.status).toBe('loading');
    expect(mockNative.cancelDownload).toHaveBeenCalledTimes(1);
  });

  it('cancelAllDownloads settles every loading handle, and leaves settled ones alone', async () => {
    const done = cache.getLive(URL);
    await done;
    const hang = () => new Promise<never>(() => {});
    mockNative.get.mockImplementationOnce(hang).mockImplementationOnce(hang);
    const loading = [cache.getLive('https://cdn.test/a.jpg'), cache.getLive('https://cdn.test/b.jpg')];

    await cache.cancelAllDownloads();

    expect(mockNative.cancelAllDownloads).toHaveBeenCalledWith({ cacheId: 'cancel-dispatch' });
    expect(loading.map((h) => h.state.status)).toEqual(['cancelled', 'cancelled']);
    expect(done.state.status).toBe('cached');
  });

  it('is idempotent - a second cancel does not withdraw twice', async () => {
    const handle = cache.getLive(URL);
    handle.cancel();
    handle.cancel();
    expect(mockNative.cancelDownload).toHaveBeenCalledTimes(1);
    await handle;
  });

  it('cancels when called detached from its handle, as a stored callback', async () => {
    const handle = cache.getLive(URL);
    const { cancel, onChange } = handle;
    const seen: string[] = [];
    onChange((s) => seen.push(s.status));

    expect(() => cancel()).not.toThrow();

    expect(mockNative.cancelDownload).toHaveBeenCalledTimes(1);
    expect(handle.state.status).toBe('cancelled');
    expect(seen).toEqual(['loading', 'cancelled']);
    await expect(handle).resolves.toBeNull();
  });
});
