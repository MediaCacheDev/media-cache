// @vitest-environment jsdom
/**
 * `<media-cache-player>` cache-progress forwarding.
 *
 * The web component subscribes to the plugin's `videoCacheProgress` event and
 * re-emits it as a DOM `player-cache-progress` CustomEvent so component users
 * get a buffer-bar feed without wiring a second listener. Both cores (web MSE
 * push + native C++ `CacheProgress` push) deliver the same
 * `VideoCacheProgressEvent` payload, so this DOM contract is core-agnostic.
 *
 * These tests drive the element with a mock plugin (no native bridge): they
 * assert the element forwards its own player's events, filters others, and
 * detaches the listener on destroy.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { VideoCacheProgressEvent } from '../definitions';

// Mutable holders so each test installs a fresh mock plugin behind
// getPluginRef, plus the cache instance the element reads from.
const h = vi.hoisted(() => ({ plugin: null as any, cache: null as any }));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
    getPlatform: () => 'web',
  },
}));

vi.mock('../plugin-ref', () => ({
  getPluginRef: () => h.plugin,
}));

// Importing the module registers the <media-cache-player> custom element.
import '../media-cache-player';

interface MockPlugin {
  _listeners: Record<string, (evt: any) => void>;
  createPlayer: ReturnType<typeof vi.fn>;
  addListener: ReturnType<typeof vi.fn>;
  updatePlayerBounds: ReturnType<typeof vi.fn>;
  destroyPlayer: ReturnType<typeof vi.fn>;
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
  };
}

/**
 * The cache the element plays from. Only the two cache-scoped calls go through
 * it (`createPlayer` here, plus `get` on the download tier); the player verbs
 * and the event channels still come off the plugin ref.
 */
function makeCache(plugin: MockPlugin) {
  return { createPlayer: plugin.createPlayer, get: vi.fn(async () => null) };
}

// Build a created, unconnected element (avoids connectedCallback →
// ResizeObserver, which jsdom lacks). dispatch/addEventListener work fine on an
// unconnected element.
async function makePlayer(): Promise<HTMLElement> {
  const el = document.createElement('media-cache-player');
  (el as any).cache = h.cache;
  el.setAttribute('url', 'https://cdn.test/v.mp4');
  await (el as any).create();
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

describe('<media-cache-player> cache-progress forwarding', () => {
  beforeEach(() => {
    h.plugin = makePlugin();
    h.cache = makeCache(h.plugin);
  });

  it('subscribes to videoCacheProgress on create', async () => {
    await makePlayer();
    expect(h.plugin.addListener).toHaveBeenCalledWith(
      'videoCacheProgress',
      expect.any(Function),
    );
  });

  it('forwards videoCacheProgress → player-cache-progress for its own player', async () => {
    const el = await makePlayer();
    const received: VideoCacheProgressEvent[] = [];
    el.addEventListener('player-cache-progress', (e) => {
      received.push((e as CustomEvent<VideoCacheProgressEvent>).detail);
    });

    const payload = progress();
    h.plugin._listeners['videoCacheProgress'](payload);

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(payload);
    // Payload passes through verbatim - the DOM contract is the plugin payload.
    expect(received[0].ranges[0].fromBytes).toBe(0);
    expect(received[0].percent).toBe(20);
  });

  it('ignores videoCacheProgress addressed to a different playerId', async () => {
    const el = await makePlayer();
    const received: VideoCacheProgressEvent[] = [];
    el.addEventListener('player-cache-progress', (e) => {
      received.push((e as CustomEvent<VideoCacheProgressEvent>).detail);
    });

    h.plugin._listeners['videoCacheProgress'](progress({ playerId: 'someone-else' }));

    expect(received).toHaveLength(0);
  });

  it('detaches the videoCacheProgress listener on destroy', async () => {
    const el = await makePlayer();
    const remover = h.plugin.removers['videoCacheProgress'];
    expect(remover).toBeTypeOf('function');

    await (el as any).destroy();

    expect(remover).toHaveBeenCalledTimes(1);
    expect(h.plugin._listeners['videoCacheProgress']).toBeUndefined();
  });
});
