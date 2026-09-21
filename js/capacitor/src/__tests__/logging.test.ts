// @vitest-environment jsdom
/**
 * The plugin's logging: the facade's gating and redaction, and the wiring that
 * carries records from Kotlin/Swift/C++ up to a sink installed in JavaScript.
 *
 * The facade is a separate copy of the core's (see `../logging`), so it is
 * tested separately - an untested copy is one that will drift.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createLog, redactUrl, type Logger } from '../logging';
import { LogEvent } from '../log-vocabulary';

const hoisted = vi.hoisted(() => ({
  native: {
    create: vi.fn(),
    destroy: vi.fn(),
    addListener: vi.fn(),
  },
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: vi.fn(() => hoisted.native),
  Capacitor: { isNativePlatform: vi.fn(() => false), getPlatform: vi.fn(() => 'ios') },
  WebPlugin: class {
    notifyListeners(_name: string, _data: unknown) {}
  },
}));

vi.mock('../media-cache-player', () => ({ MediaCachePlayerElement: class {} }));

import { MediaCache } from '../index';

const { native } = hoisted;

function recordingSink(): { sink: Logger; records: Array<[string, string, unknown]> } {
  const records: Array<[string, string, unknown]> = [];
  return {
    records,
    sink: { log: (level, event, context) => records.push([level, event, context]) },
  };
}

describe('createLog', () => {
  it('drops records below the configured level', () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: 'warn' });

    log.trace(LogEvent.videoReadProgress);
    log.debug(LogEvent.bridgeCallFailed);
    log.info(LogEvent.lifecycleCreated);
    log.warn(LogEvent.apiMisuse);
    log.error(LogEvent.bridgeCallFailed);

    expect(records.map((r) => r[0])).toEqual(['warn', 'error']);
  });

  it('emits nothing at all when silent', () => {
    const { sink, records } = recordingSink();
    createLog({ sink, level: 'silent' }).error(LogEvent.bridgeCallFailed);
    expect(records).toEqual([]);
  });

  it('merges child defaults under the call’s own fields', () => {
    const { sink, records } = recordingSink();
    const log = createLog({ sink, level: 'info' }).child({ cacheId: 'c1', key: 'default' });
    log.info(LogEvent.lifecycleCreated, { key: 'call' });
    expect(records[0][2]).toEqual({ cacheId: 'c1', key: 'call' });
  });

  it('does not let a throwing sink reach the caller', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = createLog({
      sink: {
        log: () => {
          throw new Error('sink is broken');
        },
      },
      level: 'info',
    });

    expect(() => log.info(LogEvent.lifecycleCreated)).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe('redaction', () => {
  it('strips the query string, which is where signatures live', () => {
    expect(redactUrl('https://cdn.test/v.mp4?X-Amz-Signature=deadbeef')).toBe(
      'https://cdn.test/v.mp4?…',
    );
  });

  it('strips embedded credentials', () => {
    expect(redactUrl('https://user:secret@cdn.test/v.mp4')).toBe('https://cdn.test/v.mp4');
  });

  it('covers URL-valued cache keys, not only fields named url', () => {
    const { sink, records } = recordingSink();
    createLog({ sink, level: 'info' }).info(LogEvent.lifecycleCreated, {
      cacheKey: 'https://cdn.test/c.mp4?sig=3',
    });
    expect(records[0][2]).toEqual({ cacheKey: 'https://cdn.test/c.mp4?…' });
  });
});

describe('native record forwarding', () => {
  beforeEach(() => {
    native.create.mockReset();
    native.destroy.mockReset();
    native.addListener.mockReset();
    native.destroy.mockResolvedValue(undefined);
  });

  /** Runs `create` and hands back the listener the plugin installed, if any. */
  async function createWith(config: Record<string, unknown>, cacheId: string) {
    native.create.mockResolvedValue({ cacheId });
    const remove = vi.fn();
    let listener: ((record: unknown) => void) | undefined;
    native.addListener.mockImplementation((_name: string, cb: (record: unknown) => void) => {
      listener = cb;
      return Promise.resolve({ remove });
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cache = await MediaCache.create({ name: cacheId, ...config } as any);
    return { listener, remove, cache };
  }

  it('tells native to forward only when a sink is installed', async () => {
    await createWith({}, 'cache-no-sink');
    expect(native.create.mock.calls[0][0].config.forwardLogs).toBeUndefined();

    const { sink } = recordingSink();
    await createWith({ logger: sink }, 'cache-sink');
    expect(native.create.mock.calls[1][0].config.forwardLogs).toBe(true);
  });

  it('does not forward when the level silences everything anyway', async () => {
    const { sink } = recordingSink();
    await createWith({ logger: sink, logLevel: 'silent' }, 'cache-silent');
    expect(native.create.mock.calls[0][0].config.forwardLogs).toBeUndefined();
  });

  it('keeps the sink function on this side of the bridge', async () => {
    const { sink } = recordingSink();
    await createWith({ logger: sink }, 'cache-fn');
    expect(native.create.mock.calls[0][0].config.logger).toBeUndefined();
  });

  it('delivers a native record to the sink without re-gating it', async () => {
    const { sink, records } = recordingSink();
    // `info` is below the configured `warn`, but native only sends what the
    // host asked for; dropping it here would lose records deliberately enabled.
    const { listener } = await createWith(
      { logger: sink, logLevel: 'warn' },
      'cache-forward',
    );

    listener?.({
      cacheId: 'cache-forward',
      level: 'info',
      event: 'download.completed',
      context: { key: 'k1', bytes: 10 },
    });

    expect(records).toEqual([['info', 'download.completed', { cacheId: 'cache-forward', key: 'k1', bytes: 10 }]]);
  });

  it('ignores records belonging to another cache', async () => {
    const { sink, records } = recordingSink();
    const { listener } = await createWith({ logger: sink }, 'cache-mine');

    listener?.({ cacheId: 'cache-other', level: 'warn', event: 'download.failed' });

    expect(records).toEqual([]);
  });

  it('ignores a malformed record rather than throwing in the event handler', async () => {
    const { sink, records } = recordingSink();
    const { listener } = await createWith({ logger: sink }, 'cache-malformed');

    expect(() => listener?.({ cacheId: 'cache-malformed' })).not.toThrow();
    expect(() =>
      listener?.({ cacheId: 'cache-malformed', level: 'warn' }),
    ).not.toThrow();
    expect(records).toEqual([]);
  });

  it('detaches the native subscription on destroy', async () => {
    const { sink } = recordingSink();
    const { remove, cache } = await createWith({ logger: sink }, 'cache-teardown');

    await cache.destroy();

    expect(remove).toHaveBeenCalledTimes(1);
  });
});
