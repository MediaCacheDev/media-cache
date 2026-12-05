/**
 * `MediaCache.create` - the one way to create a cache on Capacitor.
 *
 * It holds no engine. The app names a cache per platform, usually as a factory
 * that builds one, and this picks the entry for the platform it is running on
 * and builds only that one. So `NativeMediaCache.create` is never called in a
 * browser, and a `JsMediaCache` factory for iOS costs nothing on Android.
 */
import { Capacitor } from '@capacitor/core';

import type { MediaCache as MediaCacheShape } from './contract';

/** The platforms {@link MediaCache.create} can choose between. */
export type MediaCachePlatform = 'ios' | 'android' | 'web';

/** A cache for one platform: one already built, or a factory that builds it. */
export type MediaCacheSpec = MediaCache | (() => MediaCache | Promise<MediaCache>);

/** What {@link MediaCache.create} takes: a cache per platform. */
export interface MediaCachePlatforms {
  ios?: MediaCacheSpec;
  android?: MediaCacheSpec;
  web?: MediaCacheSpec;
  /** Used on a platform that has no entry of its own. */
  default?: MediaCacheSpec;
  /**
   * Which entry to use, instead of `Capacitor.getPlatform()`. For forcing a
   * particular entry in a test.
   */
  platform?: MediaCachePlatform;
}

/** The cache a {@link MediaCacheSpec} gives: the cache itself, or what its factory resolves to. */
export type Built<S> = S extends (...args: never[]) => infer R ? Awaited<R> : S;

/**
 * The cache {@link MediaCache.create} resolves to: whichever engines the map
 * names. A map of `NativeMediaCache` factories gives a `NativeMediaCache`, with
 * its native-only members, and a mixed map gives the union to narrow with
 * `instanceof`.
 */
export type MediaCacheFrom<P> = {
  [K in keyof P]-?: K extends MediaCachePlatform | 'default' ? Built<NonNullable<P[K]>> : never;
}[keyof P];

/** Rejects keys in `P` that {@link MediaCachePlatforms} doesn't have, so a misspelt platform fails to compile. */
export type NoExtraKeys<P> = Record<Exclude<keyof P, keyof MediaCachePlatforms>, never>;

/** @internal The picker behind {@link MediaCache.create}. */
export async function chooseMediaCache(platforms: MediaCachePlatforms): Promise<MediaCache> {
  const platform = platforms.platform ?? (Capacitor.getPlatform() as MediaCachePlatform);
  const spec = platforms[platform] ?? platforms.default;
  const configured = Object.keys(platforms).filter((k) => k !== 'platform');

  if (spec === undefined) {
    throw new Error(
      `[MediaCache] No cache configured for platform "${platform}" and no "default" cache ` +
        `was provided (configured: ${configured.join(', ') || 'none'}). Add a "${platform}" ` +
        `entry - NativeMediaCache.create() or JsMediaCache.create() on a device, ` +
        `JsMediaCache.create() on web.`,
    );
  }

  const cache = typeof spec === 'function' ? await spec() : spec;
  if (!cache) {
    throw new Error(
      `[MediaCache] The factory for platform "${platform}" returned a falsy value. ` +
        `Factories must return a MediaCache (or a Promise resolving to one).`,
    );
  }
  return cache;
}

/**
 * A media cache on Capacitor, whichever engine is behind it.
 *
 * An interface rather than an alias of the engines' shared contract, so that
 * it carries that contract's members under this, the public, name.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface MediaCache extends MediaCacheShape {}

export const MediaCache = {
  /**
   * Create the cache for the platform this is running on.
   *
   * Only the matching entry is built. Rejects if no entry matches and there is
   * no `default`.
   *
   * @example
   * ```ts
   * import { MediaCache, NativeMediaCache, JsMediaCache } from 'media-cache-capacitor';
   *
   * const cache = await MediaCache.create({
   *   ios:     () => NativeMediaCache.create({ name: 'mediacache', location: 'cache' }),
   *   android: () => NativeMediaCache.create({ name: 'mediacache', location: 'cache' }),
   *   web:     () => JsMediaCache.create({ name: 'mediacache' }),
   * });
   * ```
   */
  create<P extends MediaCachePlatforms>(platforms: P & NoExtraKeys<P>): Promise<MediaCacheFrom<P>> {
    return chooseMediaCache(platforms) as Promise<MediaCacheFrom<P>>;
  },
};
