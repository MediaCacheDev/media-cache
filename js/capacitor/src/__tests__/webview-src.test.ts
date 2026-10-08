import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mimics what Capacitor injects on device: `file://` is rewritten onto the
// local bridge server, and anything else is handed back untouched.
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    convertFileSrc: (url: string) =>
      url.startsWith('file://')
        ? `http://localhost/_capacitor_file_${url.slice('file://'.length)}`
        : url,
  },
}));

import { toWebViewSrc } from '../webview-src';
import { attachBodyMethods } from '../attach-body-methods';

describe('toWebViewSrc', () => {
  it('routes the bare path the core reports through the bridge server', () => {
    expect(toWebViewSrc('/data/user/0/dev.app/files/media-cache/photo.jpg')).toBe(
      'http://localhost/_capacitor_file_/data/user/0/dev.app/files/media-cache/photo.jpg',
    );
  });

  it('percent-encodes characters that are not legal in a URL', () => {
    // A `#` would truncate the path rather than fail it, and `useCachedMedia`
    // appends its own `#v=` stamp on top of whatever comes back.
    const got = toWebViewSrc('/files/my photo #2?.jpg');
    expect(got).toBe('http://localhost/_capacitor_file_/files/my%20photo%20%232%3F.jpg');
    expect(new URL(got).pathname).toBe('/_capacitor_file_/files/my%20photo%20%232%3F.jpg');
  });

  it('keeps path separators as separators', () => {
    expect(toWebViewSrc('/a/b/c.bin')).toContain('/a/b/c.bin');
  });

  it.each([
    ['blob:http://localhost/9f2c-0e11', 'the web shim hands out object URLs'],
    ['http://127.0.0.1:8091/stream/abc', 'a streaming proxy URL'],
    ['file:///already/a/url.jpg', 'a caller or plugin already chose a scheme'],
    ['content://media/external/video/42', 'an Android content URI from a plugin'],
  ])('leaves %s alone (%s)', (src) => {
    expect(toWebViewSrc(src)).toBe(src);
  });

  it('is idempotent, since the hook re-wraps a src it already emitted', () => {
    const once = toWebViewSrc('/files/photo.jpg');
    expect(toWebViewSrc(once)).toBe(once);
  });

  it('passes through an empty src and a relative one', () => {
    expect(toWebViewSrc('')).toBe('');
    // Not a path the core produces, but resolving it against the app origin is
    // still the wrong answer, so it is left for the caller to notice.
    expect(toWebViewSrc('photo.jpg')).toBe('photo.jpg');
  });
});

describe('attachBodyMethods on a native path', () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  const wire = {
    src: '/data/user/0/dev.app/files/media-cache/body.json',
    fromCache: true,
    sizeBytes: 12,
    cacheKey: 'https://cdn.test/body.json',
  };
  const bridged =
    'http://localhost/_capacitor_file_/data/user/0/dev.app/files/media-cache/body.json';

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('exposes the bridged src, not the filesystem path', () => {
    expect(attachBodyMethods(wire).src).toBe(bridged);
  });

  it('fetches the bridged src', async () => {
    // The path on its own is a *relative* URL in a WebView, so this used to
    // resolve against the app origin and hand back `index.html`.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.resolve('{"a":1}'),
    });
    await attachBodyMethods(wire).text();
    expect(fetchMock).toHaveBeenCalledWith(bridged);
  });

  it('reports the src it actually fetched when the read fails', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 });
    await expect(attachBodyMethods(wire).data()).rejects.toThrow(/_capacitor_file_.*404/);
  });
});
