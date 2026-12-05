// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE - do not edit.
//
//   source:     js/core/src/react-native/choose-media-cache.ts
//   regenerate: make gen-rn-shared
//
// `MediaCache.create` holds no engine, so a native-only app gets the same
// call without installing the JS core. Detection reads the tag both of
// this package's entries set, see ./detect-platform.ts.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `MediaCache.create` - the one way to create a cache on React Native.
 *
 * It holds no engine. The app names a cache per platform, usually as a factory
 * that builds one, and this picks the entry for the platform it is running on
 * and builds only that one. So a web-only import inside the `web` factory is
 * never evaluated on a device, and `NativeMediaCache.create` is never called on
 * web.
 *
 * Both packages ship it: the binding's copy is generated from this file (see
 * scripts/gen-rn-shared.mjs), so an app with only `media-cache-react-native`
 * installed writes the same call as one with both.
 */
import type { MediaCache as MediaCacheShape } from "./backend-contract";
import { detectPlatformAsync } from "./detect-platform";

/** The platforms {@link MediaCache.create} can choose between. */
export type MediaCachePlatform = "ios" | "android" | "web" | "macos" | "windows";

/** A cache for one platform: one already built, or a factory that builds it. */
export type MediaCacheSpec = MediaCache | (() => MediaCache | Promise<MediaCache>);

/** What {@link MediaCache.create} takes: a cache per platform. */
export interface MediaCachePlatforms {
  ios?: MediaCacheSpec;
  android?: MediaCacheSpec;
  web?: MediaCacheSpec;
  macos?: MediaCacheSpec;
  windows?: MediaCacheSpec;
  /** Used on a platform that has no entry of its own. */
  default?: MediaCacheSpec;
  /**
   * Which entry to use, instead of detecting it.
   *
   * Detection handles every normal case; pass `Platform.OS` here when you would
   * rather state it than have it worked out, or to force a particular entry in
   * a test or on a platform this package does not recognise.
   */
  platform?: MediaCachePlatform | "unknown";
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
  [K in keyof P]-?: K extends MediaCachePlatform | "default" ? Built<NonNullable<P[K]>> : never;
}[keyof P];

/** Rejects keys in `P` that {@link MediaCachePlatforms} doesn't have, so a misspelt platform fails to compile. */
export type NoExtraKeys<P> = Record<Exclude<keyof P, keyof MediaCachePlatforms>, never>;

/** @internal The picker behind {@link MediaCache.create}. */
export async function chooseMediaCache(platforms: MediaCachePlatforms): Promise<MediaCache> {
  const platform = platforms.platform ?? (await detectPlatformAsync());
  const spec = (platform !== "unknown" ? platforms[platform] : undefined) ?? platforms.default;
  const configured = Object.keys(platforms).filter((k) => k !== "platform");

  if (spec === undefined) {
    throw new Error(
      platform === "unknown"
        ? `[MediaCache] Could not detect the platform, so none of the configured caches ` +
          `(${configured.join(", ") || "none"}) could be chosen. Pass \`platform: Platform.OS\` ` +
          `from "react-native", or a "default" cache.`
        : `[MediaCache] No cache configured for platform "${platform}" and no "default" cache ` +
          `was provided (configured: ${configured.join(", ") || "none"}). Add a "${platform}" ` +
          `entry - NativeMediaCache.create() on a device, JsMediaCache.create() on web.`,
    );
  }

  const cache = typeof spec === "function" ? await spec() : spec;
  if (!cache) {
    throw new Error(
      `[MediaCache] The factory for platform "${platform}" returned a falsy value. ` +
        `Factories must return a MediaCache (or a Promise resolving to one).`,
    );
  }
  return cache;
}

/**
 * A media cache on React Native, whichever engine is behind it.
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
   * Only the matching entry is built, so each factory may import what only its
   * own platform has. Rejects if no entry matches and there is no `default`.
   *
   * @example
   * ```ts
   * import { MediaCache, NativeMediaCache } from "media-cache-react-native";
   * import { JsMediaCache } from "media-cache/react-native";
   * import { CacheApiStorageAdapter } from "media-cache/web";
   *
   * const cache = await MediaCache.create({
   *   ios:     () => NativeMediaCache.create({ name: "mediacache", location: "cache" }),
   *   android: () => NativeMediaCache.create({ name: "mediacache", location: "cache" }),
   *   web:     () => JsMediaCache.create({ name: "mediacache", storage: new CacheApiStorageAdapter() }),
   * });
   * ```
   */
  create<P extends MediaCachePlatforms>(platforms: P & NoExtraKeys<P>): Promise<MediaCacheFrom<P>> {
    return chooseMediaCache(platforms) as Promise<MediaCacheFrom<P>>;
  },
};
