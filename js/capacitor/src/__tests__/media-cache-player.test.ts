// @vitest-environment jsdom
/**
 * `<media-cache-player>` on both engines.
 *
 * On a `NativeMediaCache` the element drives a native view: it forwards its own
 * player's `videoCacheProgress` / `videoPlaybackEvent` as DOM events, keeps the
 * view lined up with `updatePlayerBounds`, clips it to its clipping ancestors
 * in `behind` (cut-out) mode, and injects the cut-out's transparency. On any
 * other engine the element hands itself to `_openPlayer` as the container and
 * does none of the native layout work - the `<video>` is laid out by CSS.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { VideoCacheProgressEvent } from '../definitions';
import { silentLog } from '../logging';
import { NativeMediaCache } from '../native-media-cache';
import type { PlayerRequest, PlayerSession } from '../player-session';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
  },
  registerPlugin: () => ({}),
}));

// Importing the module registers the <media-cache-player> custom element.
import '../media-cache-player';

interface MockPlugin {
  _listeners: Record<string, (evt: any) => void>;
  createPlayer: ReturnType<typeof vi.fn>;
  addListener: ReturnType<typeof vi.fn>;
  updatePlayerBounds: ReturnType<typeof vi.fn>;
  destroyPlayer: ReturnType<typeof vi.fn>;
  playerPlay: ReturnType<typeof vi.fn>;
  playerPause: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  removers: Record<string, ReturnType<typeof vi.fn>>;
}

function makePlugin(playerId = 'p1', cacheKey = 'k1'): MockPlugin {
  const listeners: Record<string, (evt: any) => void> = {};
  const removers: Record<string, ReturnType<typeof vi.fn>> = {};
  return {
    _listeners: listeners,
    removers,
    createPlayer: vi.fn(async () => ({ playerId, cacheKey })),
    addListener: vi.fn(async (name: string, cb: (evt: any) => void) => {
      listeners[name] = cb;
      const remove = vi.fn(async () => {
        delete listeners[name];
      });
      removers[name] = remove;
      return { remove };
    }),
    updatePlayerBounds: vi.fn(async () => {}),
    destroyPlayer: vi.fn(async () => {}),
    playerPlay: vi.fn(async () => {}),
    playerPause: vi.fn(async () => {}),
    get: vi.fn(async () => ({ result: { src: '', fromCache: false, sizeBytes: 0, cacheKey: '' } })),
  };
}

function nativeCache(plugin: MockPlugin): NativeMediaCache {
  return new NativeMediaCache({ plugin: plugin as any, cacheId: 'cache-1', log: silentLog });
}

/** A stand-in for `JsMediaCache`: any engine that is not the native one. */
function jsHost() {
  const session: PlayerSession = {
    playerId: 'js-player-1',
    cacheKey: 'k-js',
    play: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    seek: vi.fn(async () => {}),
    setFullscreen: vi.fn(async () => {}),
    setMuted: vi.fn(async () => {}),
    setVolume: vi.fn(async () => {}),
    setRate: vi.fn(async () => {}),
    setLoop: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  };
  const requests: { container: HTMLElement; request: PlayerRequest }[] = [];
  const cache = {
    _openPlayer: vi.fn(async (container: HTMLElement, request: PlayerRequest) => {
      requests.push({ container, request });
      return session;
    }),
  };
  return { cache, session, requests };
}

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

let rafQueue: FrameRequestCallback[] = [];
function flushFrames(): void {
  const q = rafQueue;
  rafQueue = [];
  for (const cb of q) cb(0);
}

beforeEach(() => {
  (globalThis as any).ResizeObserver = FakeResizeObserver;
  rafQueue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => {
  document.body.innerHTML = '';
  document.head.querySelectorAll('[data-media-cache-behind]').forEach((n) => n.remove());
  vi.unstubAllGlobals();
});

function makeElement(cache: unknown, attrs: Record<string, string> = {}): HTMLElement {
  const el = document.createElement('media-cache-player');
  el.setAttribute('url', 'https://cdn.test/v.mp4');
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  (el as any).cache = cache;
  return el;
}

const progress = (over: Partial<VideoCacheProgressEvent> = {}): VideoCacheProgressEvent => ({
  playerId: 'p1',
  cachedBytes: 1000,
  totalSize: 5000,
  percent: 20,
  ranges: [{ fromBytes: 0, toBytes: 1000 }],
  cacheKey: 'k1',
  ...over,
});

describe('<media-cache-player> on the native engine', () => {
  let plugin: MockPlugin;
  beforeEach(() => {
    plugin = makePlugin();
  });

  it('creates the native player and subscribes to its events', async () => {
    const el = makeElement(nativeCache(plugin));
    await (el as any).create();
    expect(plugin.createPlayer).toHaveBeenCalledWith(
      expect.objectContaining({ cacheId: 'cache-1', url: 'https://cdn.test/v.mp4', playbackMode: 'stream' }),
    );
    expect(plugin.addListener).toHaveBeenCalledWith('videoCacheProgress', expect.any(Function));
    expect(plugin.addListener).toHaveBeenCalledWith('videoPlaybackEvent', expect.any(Function));
    expect((el as any).playerId).toBe('p1');
    expect((el as any).cacheKey).toBe('k1');
  });

  it('forwards its own videoCacheProgress as player-cache-progress, verbatim', async () => {
    const el = makeElement(nativeCache(plugin));
    await (el as any).create();
    const received: VideoCacheProgressEvent[] = [];
    el.addEventListener('player-cache-progress', (e) => {
      received.push((e as CustomEvent<VideoCacheProgressEvent>).detail);
    });

    const payload = progress();
    plugin._listeners['videoCacheProgress'](payload);
    plugin._listeners['videoCacheProgress'](progress({ playerId: 'someone-else' }));

    expect(received).toEqual([payload]);
  });

  it('tracks playback state from its own videoPlaybackEvent', async () => {
    const el = makeElement(nativeCache(plugin));
    await (el as any).create();
    const updates: unknown[] = [];
    el.addEventListener('player-update', (e) => updates.push((e as CustomEvent).detail));

    plugin._listeners['videoPlaybackEvent']({ playerId: 'p1', currentTime: 3, duration: 10, isPlaying: true });
    plugin._listeners['videoPlaybackEvent']({ playerId: 'other', currentTime: 99 });

    expect(updates).toHaveLength(1);
    expect((el as any).currentTime).toBe(3);
    expect((el as any).duration).toBe(10);
    expect((el as any).isPlaying).toBe(true);
  });

  it('routes verbs to the plugin and detaches listeners on destroy', async () => {
    const el = makeElement(nativeCache(plugin));
    await (el as any).play();
    expect(plugin.playerPlay).toHaveBeenCalledWith({ playerId: 'p1' });

    const removers = { ...plugin.removers };
    await (el as any).destroy();
    expect(removers['videoCacheProgress']).toHaveBeenCalledTimes(1);
    expect(removers['videoPlaybackEvent']).toHaveBeenCalledTimes(1);
    expect(plugin.destroyPlayer).toHaveBeenCalledWith({ playerId: 'p1' });
    expect((el as any).playerId).toBeNull();
  });

  it('sends bounds on create in overlay mode, without a clip rect', async () => {
    const el = makeElement(nativeCache(plugin));
    document.body.appendChild(el);
    await (el as any).create();
    expect(plugin.updatePlayerBounds).toHaveBeenCalledTimes(1);
    const bounds = plugin.updatePlayerBounds.mock.calls[0][0];
    expect(bounds.playerId).toBe('p1');
    expect(bounds).not.toHaveProperty('clipTop');
  });

  it('clips to its clipping ancestors in behind mode and injects the cut-out stylesheet', async () => {
    const scroller = document.createElement('div');
    scroller.style.overflow = 'hidden';
    scroller.getBoundingClientRect = () =>
      ({ top: 50, left: 0, bottom: 400, right: 300, width: 300, height: 350 }) as DOMRect;
    document.body.appendChild(scroller);

    const el = makeElement(nativeCache(plugin), { 'player-position': 'behind' });
    scroller.appendChild(el);
    expect(document.head.querySelector('[data-media-cache-behind]')).not.toBeNull();
    expect(el.style.backgroundColor).toBe('transparent');

    await (el as any).create();
    expect(plugin.createPlayer).toHaveBeenCalledWith(expect.objectContaining({ playerPosition: 'behind' }));
    const bounds = plugin.updatePlayerBounds.mock.calls[0][0];
    const dpr = window.devicePixelRatio || 1;
    expect(bounds.clipTop).toBe(Math.round(50 * dpr));
    expect(bounds.clipBottom).toBe(Math.round(400 * dpr));
    expect(bounds.clipRight).toBe(Math.round(300 * dpr));
  });

  it('coalesces scroll into one deduped bounds update per frame', async () => {
    const el = makeElement(nativeCache(plugin));
    document.body.appendChild(el);
    await (el as any).create();
    plugin.updatePlayerBounds.mockClear();

    let top = 0;
    el.getBoundingClientRect = () => ({ top, left: 0, width: 100, height: 50 }) as DOMRect;
    top = 20;
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('scroll'));
    flushFrames();
    expect(plugin.updatePlayerBounds).toHaveBeenCalledTimes(1);

    // Same rect again: deduped.
    window.dispatchEvent(new Event('scroll'));
    flushFrames();
    expect(plugin.updatePlayerBounds).toHaveBeenCalledTimes(1);
  });

  it('adopts a player named by the player-id attribute', async () => {
    const el = makeElement(nativeCache(plugin));
    document.body.appendChild(el);
    el.setAttribute('player-id', 'external-7');
    expect((el as any).playerId).toBe('external-7');
    expect(plugin.updatePlayerBounds).toHaveBeenCalledWith(expect.objectContaining({ playerId: 'external-7' }));

    await (el as any).pause();
    expect(plugin.playerPause).toHaveBeenCalledWith({ playerId: 'external-7' });
  });

  it('adopts once the cache arrives when player-id came first', () => {
    const el = document.createElement('media-cache-player');
    el.setAttribute('player-id', 'external-8');
    expect((el as any).playerId).toBeNull();
    (el as any).cache = nativeCache(plugin);
    expect((el as any).playerId).toBe('external-8');
  });

  it('reports a download-tier failure as player-error', async () => {
    const el = makeElement(nativeCache(plugin), { 'playback-mode': 'download' });
    const errors: unknown[] = [];
    el.addEventListener('player-error', (e) => errors.push((e as CustomEvent).detail));
    await (el as any).create();
    expect(errors).toEqual([{ error: 'Download produced no local file' }]);
    expect(plugin.createPlayer).not.toHaveBeenCalled();
  });

  it('downloads under the cacheKey named in stream-options', async () => {
    plugin.get.mockResolvedValue({
      src: 'capacitor://localhost/_capacitor_file_/clip',
      fromCache: false,
      sizeBytes: 1,
      cacheKey: 'clip-v1',
    });
    const el = makeElement(nativeCache(plugin), {
      'playback-mode': 'download',
      'cache-strategy': 'network-first',
      'stream-options': '{"cacheKey":"clip-v1"}',
    });
    await (el as any).create();
    expect(plugin.get).toHaveBeenCalledWith(
      expect.objectContaining({ options: expect.objectContaining({ cacheKey: 'clip-v1', strategy: 'network-first' }) }),
    );
    expect(plugin.createPlayer).toHaveBeenCalledWith(
      expect.objectContaining({ localSrc: 'capacitor://localhost/_capacitor_file_/clip', playbackMode: 'download' }),
    );
  });

  it('streams with every request field, which the native HLS member store also reads', async () => {
    const streamOptions = {
      ttl: 120,
      ignoreServerHeaders: true,
      tags: ['a'],
      pinned: true,
      priority: 'high',
      retry: { transport: { maxRetries: 2 } },
      timeouts: { stallMs: 45_000 },
    };
    const el = makeElement(nativeCache(plugin), {
      url: 'https://cdn.test/v.m3u8',
      'stream-options': JSON.stringify(streamOptions),
    });
    await (el as any).create();
    expect(plugin.createPlayer).toHaveBeenCalledWith(
      expect.objectContaining({ playbackMode: 'stream', options: expect.objectContaining(streamOptions) }),
    );
  });

  it('removes the cut-out stylesheet when switched back to overlay', () => {
    const el = makeElement(nativeCache(plugin), { 'player-position': 'behind' });
    document.body.appendChild(el);
    expect(document.head.querySelector('[data-media-cache-behind]')).not.toBeNull();
    el.setAttribute('player-position', 'overlay');
    expect(document.head.querySelector('[data-media-cache-behind]')).toBeNull();
  });
});

describe('<media-cache-player> on the JS engine', () => {
  it('opens the player inside the element with the folded request', async () => {
    const { cache, requests } = jsHost();
    const el = makeElement(cache, {
      'playback-mode': 'stream',
      'cache-strategy': 'cache-first',
      'stream-options': '{"videoEvictionMode":"chunked"}',
      muted: '',
    });
    await (el as any).create();
    expect(requests).toHaveLength(1);
    expect(requests[0].container).toBe(el);
    expect(requests[0].request).toMatchObject({
      url: 'https://cdn.test/v.mp4',
      playbackMode: 'stream',
      strategy: 'cache-first',
      muted: true,
      options: { downloadMode: 'progressive', strategy: 'cache-first', videoEvictionMode: 'chunked' },
    });
    expect((el as any).playerId).toBe('js-player-1');
  });

  it('routes verbs to the session', async () => {
    const { cache, session } = jsHost();
    const el = makeElement(cache);
    await (el as any).play();
    await (el as any).seek(1500);
    await (el as any).setVolume(0.5);
    expect(session.play).toHaveBeenCalled();
    expect(session.seek).toHaveBeenCalledWith(1500);
    expect(session.setVolume).toHaveBeenCalledWith(0.5);
    await (el as any).destroy();
    expect(session.destroy).toHaveBeenCalled();
  });

  it('forwards request callbacks as DOM events', async () => {
    const { cache, requests } = jsHost();
    const el = makeElement(cache);
    await (el as any).create();
    const seen: string[] = [];
    el.addEventListener('player-update', () => seen.push('update'));
    el.addEventListener('player-cache-progress', () => seen.push('progress'));
    el.addEventListener('player-error', () => seen.push('error'));
    const { request } = requests[0];
    request.onPlayback({ playerId: 'js-player-1', currentTime: 1, isPlaying: true });
    request.onCacheProgress(progress({ playerId: 'js-player-1' }));
    request.onPlayback({ playerId: 'js-player-1', error: 'boom' });
    expect(seen).toEqual(['update', 'progress', 'error']);
    expect((el as any).error).toBe('boom');
  });

  it('leaves presentation to CSS: no cut-out stylesheet, no transparency, no bounds', async () => {
    const { cache } = jsHost();
    const el = makeElement(cache, { 'player-position': 'behind' });
    document.body.appendChild(el);
    await (el as any).create();
    window.dispatchEvent(new Event('scroll'));
    flushFrames();
    expect(document.head.querySelector('[data-media-cache-behind]')).toBeNull();
    expect(el.style.backgroundColor).toBe('');
    expect(el.style.overflow).toBe('hidden');
  });

  it('opens one player for concurrent create() calls', async () => {
    const { cache } = jsHost();
    const el = makeElement(cache);
    await Promise.all([(el as any).create(), (el as any).create(), (el as any).play()]);
    expect(cache._openPlayer).toHaveBeenCalledTimes(1);
  });

  it('destroys a player that finishes opening after the element was destroyed', async () => {
    const { cache, session } = jsHost();
    const el = makeElement(cache);
    const pending = (el as any).create();
    await (el as any).destroy();
    await pending;
    expect(session.destroy).toHaveBeenCalled();
    expect((el as any).playerId).toBeNull();
  });
});
