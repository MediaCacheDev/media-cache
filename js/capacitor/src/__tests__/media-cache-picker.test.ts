/**
 * `MediaCache.create({ ios, android, web, default })`: builds only the entry
 * for the running platform.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ platform: 'ios' as string }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => h.platform, isNativePlatform: () => h.platform !== 'web' },
  registerPlugin: () => ({}),
}));

import { MediaCache } from '../media-cache';
import type { MediaCache as MediaCacheShape } from '../contract';

const fake = (name: string) => ({ name }) as unknown as MediaCacheShape;

describe('MediaCache.create', () => {
  beforeEach(() => {
    h.platform = 'ios';
  });

  it('builds only the running platform entry', async () => {
    const ios = vi.fn(() => fake('ios'));
    const android = vi.fn(() => fake('android'));
    const web = vi.fn(async () => fake('web'));

    h.platform = 'android';
    expect(await MediaCache.create({ ios, android, web })).toMatchObject({ name: 'android' });
    expect(ios).not.toHaveBeenCalled();
    expect(web).not.toHaveBeenCalled();

    h.platform = 'web';
    expect(await MediaCache.create({ ios, android, web })).toMatchObject({ name: 'web' });
  });

  it('accepts an already-built cache', async () => {
    const built = fake('built');
    expect(await MediaCache.create({ ios: built })).toBe(built);
  });

  it('falls back to default', async () => {
    h.platform = 'web';
    expect(await MediaCache.create({ ios: fake('ios'), default: () => fake('default') })).toMatchObject({
      name: 'default',
    });
  });

  it('honours an explicit platform over detection', async () => {
    expect(
      await MediaCache.create({ platform: 'web', ios: fake('ios'), web: fake('web') }),
    ).toMatchObject({ name: 'web' });
  });

  it('rejects when nothing matches, naming what was configured', async () => {
    h.platform = 'android';
    await expect(MediaCache.create({ ios: fake('ios') })).rejects.toThrow(
      /No cache configured for platform "android".*configured: ios/,
    );
  });

  it('rejects a factory that returns nothing', async () => {
    await expect(
      MediaCache.create({ ios: () => undefined as unknown as MediaCacheShape }),
    ).rejects.toThrow(/returned a falsy value/);
  });
});
