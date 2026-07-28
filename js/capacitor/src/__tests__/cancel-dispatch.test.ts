// @vitest-environment jsdom
/**
 * Dispatch tests for subscriber-aware cancellation on the Capacitor bridge.
 *
 * Several `getLive()`s for one URL are deduplicated onto a single transfer in the
 * native engine, so a cancel keyed only on the cache key abandons the bytes for
 * every caller sharing it — closing one popup would blank the same image in a nav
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
  Capacitor: { isNativePlatform: vi.fn(() => true) },
  WebPlugin: class {
    notifyListeners(_name: string, _data: unknown) {}
  },
}));

vi.mock('../media-cache-player', () => ({
  MediaCachePlayerElement: class {},
}));

import { MediaCache } from '../index';

const { native: mockNative } = hoisted;
const URL = 'https://cdn.test/hero.jpg';

describe('handle.cancel() — request-scoped cancellation dispatch', () => {
  beforeEach(async () => {
    for (const fn of Object.values(mockNative)) fn.mockReset();
    mockNative.create.mockResolvedValue({ cacheId: 'cancel-dispatch' });
    mockNative.get.mockResolvedValue({ src: 'file:///hero.jpg', key: URL, sizeBytes: 3 });
    mockNative.cancelDownload.mockResolvedValue(undefined);
    mockNative.on.mockResolvedValue({ listenerId: 1 });
    mockNative.addListener.mockResolvedValue({ remove: async () => {} });
    await MediaCache.create({ config: { name: 'cancel-dispatch' } });
  });

  function sentRequestId(callIndex = 0): unknown {
    return (mockNative.get.mock.calls[callIndex][0] as { requestId?: unknown }).requestId;
  }

  it('sends a requestId with every getLive so the fetch has an identity to cancel', async () => {
    const handle = MediaCache.getLive({ cacheId: 'cancel-dispatch', url: URL });
    await handle;
    expect(sentRequestId()).toEqual(expect.any(Number));
  });

  it('gives two handles for the same url different identities', async () => {
    await Promise.all([
      MediaCache.getLive({ cacheId: 'cancel-dispatch', url: URL }),
      MediaCache.getLive({ cacheId: 'cancel-dispatch', url: URL }),
    ]);
    expect(sentRequestId(0)).not.toBe(sentRequestId(1));
  });

  it('cancels by identity, so the shared download survives while others wait', async () => {
    const handle = MediaCache.getLive({ cacheId: 'cancel-dispatch', url: URL });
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
    await MediaCache.cancelDownload({ cacheId: 'cancel-dispatch', key: URL });
    expect(mockNative.cancelDownload).toHaveBeenCalledWith({
      cacheId: 'cancel-dispatch',
      key: URL,
    });
  });

  it('is idempotent — a second cancel does not withdraw twice', async () => {
    const handle = MediaCache.getLive({ cacheId: 'cancel-dispatch', url: URL });
    handle.cancel();
    handle.cancel();
    expect(mockNative.cancelDownload).toHaveBeenCalledTimes(1);
    await handle;
  });
});
