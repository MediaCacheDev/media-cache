// @vitest-environment jsdom
/**
 * Dispatch tests for subscriber-aware cancellation on the Capacitor bridge.
 *
 * Several `get()`s for one URL are deduplicated onto a single transfer in the
 * native engine, so a cancel keyed only on the cache key abandons the bytes for
 * every caller sharing it - closing one popup would blank the same image in a nav
 * bar. The engine can refcount instead, but only if each caller is named:
 * `get()` mints an id, sends it as `requestId`, and `handle.cancel()` sends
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

import { NativeMediaCache } from '../native-media-cache';

const { native: mockNative } = hoisted;
const URL = 'https://cdn.test/hero.jpg';

describe('handle.cancel() - request-scoped cancellation dispatch', () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(mockNative)) fn.mockReset();
    mockNative.create.mockResolvedValue({ cacheId: 'cancel-dispatch' });
    mockNative.get.mockResolvedValue({ src: 'file:///hero.jpg', cacheKey: URL, sizeBytes: 3 });
    mockNative.cancelDownload.mockResolvedValue(undefined);
    mockNative.cancelAllDownloads.mockResolvedValue(undefined);
    mockNative.on.mockResolvedValue({ listenerId: 1 });
    mockNative.addListener.mockResolvedValue({ remove: async () => {} });
    cache = await NativeMediaCache.create({ name: 'cancel-dispatch' });
  });

  function sentRequestId(callIndex = 0): unknown {
    return (mockNative.get.mock.calls[callIndex][0] as { requestId?: unknown }).requestId;
  }

  it('sends a requestId with every get so the fetch has an identity to cancel', async () => {
    const handle = cache.get(URL);
    await handle;
    expect(sentRequestId()).toEqual(expect.any(Number));
  });

  it('gives two handles for the same url different identities', async () => {
    await Promise.all([cache.get(URL), cache.get(URL)]);
    expect(sentRequestId(0)).not.toBe(sentRequestId(1));
  });

  it('cancels by identity, so the shared download survives while others wait', async () => {
    const handle = cache.get(URL);
    const id = sentRequestId();

    handle.cancel();

    expect(mockNative.cancelDownload).toHaveBeenCalledWith({
      cacheId: 'cancel-dispatch',
      cacheKey: URL,
      requestId: id,
    });
    expect(handle.state.status).toBe('cancelled');
    await handle;
  });

  it('omits the identity when the caller stops the download outright', async () => {
    await cache.cancelDownload(URL);
    expect(mockNative.cancelDownload).toHaveBeenCalledWith({
      cacheId: 'cancel-dispatch',
      cacheKey: URL,
    });
  });

  // The engine reports its own abort as a failed get; the handles the cache
  // just cancelled must read as cancelled, as they do after `handle.cancel()`.
  it('cancelDownload settles every loading handle for the key as cancelled', async () => {
    const hang = () => new Promise<never>(() => {});
    mockNative.get.mockImplementationOnce(hang).mockImplementationOnce(hang).mockImplementationOnce(hang);
    const shared = [cache.get(URL), cache.get(URL)];
    const other = cache.get('https://cdn.test/other.jpg');

    await cache.cancelDownload(URL);

    for (const h of shared) {
      expect(h.state.status).toBe('cancelled');
      await expect(h).resolves.toBeNull();
    }
    expect(other.state.status).toBe('loading');
    expect(mockNative.cancelDownload).toHaveBeenCalledTimes(1);
  });

  it('cancelAllDownloads settles every loading handle, and leaves settled ones alone', async () => {
    const done = cache.get(URL);
    await done;
    const hang = () => new Promise<never>(() => {});
    mockNative.get.mockImplementationOnce(hang).mockImplementationOnce(hang);
    const loading = [cache.get('https://cdn.test/a.jpg'), cache.get('https://cdn.test/b.jpg')];

    await cache.cancelAllDownloads();

    expect(mockNative.cancelAllDownloads).toHaveBeenCalledWith({ cacheId: 'cancel-dispatch' });
    expect(loading.map((h) => h.state.status)).toEqual(['cancelled', 'cancelled']);
    expect(done.state.status).toBe('cached');
  });

  it('is idempotent - a second cancel does not withdraw twice', async () => {
    const handle = cache.get(URL);
    handle.cancel();
    handle.cancel();
    expect(mockNative.cancelDownload).toHaveBeenCalledTimes(1);
    await handle;
  });

  it('does not send a fetch for a caller that withdrew while its URL was being signed', async () => {
    let sign!: (value: { url: string }) => void;
    const resolveSignedUrl = vi.fn(
      () => new Promise<{ url: string; expiresAt: number }>((r) => (sign = (v) => r({ ...v, expiresAt: 0 }))),
    );
    const handle = cache.get(URL, { resolveSignedUrl });
    await vi.waitFor(() => expect(resolveSignedUrl).toHaveBeenCalled());

    handle.cancel();
    sign({ url: `${URL}?sig=1` });

    await expect(handle).resolves.toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(mockNative.get).not.toHaveBeenCalled();
  });

  it('cancels when called detached from its handle, as a stored callback', async () => {
    const handle = cache.get(URL);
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
