import { Capacitor, registerPlugin } from '@capacitor/core';

import { CacheInstance } from './cache-instance';
import { DEFAULT_CACHE_NAME } from './default-cache-name';
import type { CacheConfig, MediaCachePlugin } from './definitions';
import { createLog } from './logging';
import { setPluginRef } from './plugin-ref';

export { attachBodyMethods } from './attach-body-methods';

const rawPlugin = registerPlugin<MediaCachePlugin>('MediaCache', {
  web: () => import('./web').then((m) => new m.MediaCacheWeb()),
});

// The raw plugin is how this package's own internals reach the bridge - the
// `<media-cache-player>` element's player verbs, and the tests. It is not part
// of the public API: apps go through the `CacheInstance` that `create`
// resolves with.
setPluginRef(rawPlugin);

/**
 * The config native can actually be given: no `web` section, and no function
 * anywhere in what is left.
 *
 * `web` holds live objects - storage adapters, eviction policies, plugin
 * instances - and both native plugins drop it the moment it arrives. Sending
 * it is worse than pointless on iOS: that bridge hands the payload to
 * `postMessage`, whose structured clone throws on a function, and Capacitor
 * catches that throw and logs it. The call never reaches native and the
 * promise it returned is never settled, so a cache configured with
 * `web: { plugins: [...] }` hangs on `create` instead of failing. Android
 * stringifies instead, which drops functions quietly, which is why this only
 * ever showed up on one platform.
 */
function forNativeBridge(config: CacheConfig): CacheConfig {
  const strip = (value: unknown): unknown => {
    if (typeof value === 'function') return undefined;
    if (Array.isArray(value)) return value.map(strip);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const kept = strip(v);
        if (kept !== undefined) out[k] = kept;
      }
      return out;
    }
    return value;
  };
  const { web: _web, ...rest } = config;
  return strip(rest) as CacheConfig;
}

/**
 * Entry point for the Capacitor binding.
 *
 * ```ts
 * const cache = await MediaCache.create({ maxSizeBytes: 512 * 1024 * 1024 });
 * const media = await cache.get('https://cdn.example.com/clip.mp4');
 * cache.on('downloadCompleted', (event) => console.log(event.key));
 * await cache.destroy();
 * ```
 *
 * Everything else lives on the {@link CacheInstance} this resolves with. The
 * plugin's internal `"cache-N"` handle stays where the other bindings keep
 * theirs - private to the binding.
 */
export const MediaCache = {
  /**
   * Open a cache. Safe to call more than once for genuinely separate caches
   * (give them distinct `name`s); each gets its own engine, index and
   * eviction timer, and each must be destroyed by its own instance.
   */
  async create(config: CacheConfig = {}): Promise<CacheInstance> {
    const { resolveSignedUrl, logger, ...rest } = config;

    // Normalize staleIfError to the C-ABI number encoding before crossing the
    // bridge (-1 unlimited / 0 never / >0 s) - native plugins read a Long.
    if (rest.staleIfError !== undefined) {
      rest.staleIfError =
        rest.staleIfError === true ? -1 : rest.staleIfError === false ? 0 : rest.staleIfError;
    }

    // A function cannot cross into native, so the sink stays here and native
    // sends records back to it. Telling native whether anyone is listening is
    // what stops it paying for a crossing nobody will receive.
    const forwardLogs = logger !== undefined && rest.logLevel !== 'silent';

    // Only sent when true: `false` is the native default, and a flag on every
    // create would show up in every config dump for no benefit.
    const wire = (forwardLogs ? { ...rest, forwardLogs } : rest) as CacheConfig;

    // `{ config }` is the wire shape the native plugins read; the nesting ends
    // at this line, and the facade above it takes the config flat.
    const { cacheId } = await rawPlugin.create({
      config: Capacitor.getPlatform() === 'web' ? wire : forNativeBridge(wire),
    });

    const log = createLog({
      sink: logger,
      level: rest.logLevel,
      redactUrls: rest.redactUrls,
      // The config name, not the plugin handle: the C++ engine and the web
      // shim both tag their own records this way, so a host filtering its log
      // stream by `cacheId` gets one meaning for the field across the stack.
      defaults: { cacheId: rest.name || DEFAULT_CACHE_NAME },
    });

    return new CacheInstance({
      plugin: rawPlugin,
      cacheId,
      log,
      resolveSignedUrl,
      forwardLogs,
    });
  },
};

import './media-cache-player';

export * from './definitions';
export {
  CacheInstance,
  mergePrefetchOptions,
  type CacheInstanceInit,
  type CacheSubscription,
} from './cache-instance';
export { Handle } from './Handle';
export { MediaCachePlayerElement } from './media-cache-player';
export {
  watchMedia,
  stampUri,
  deriveVersion,
  type CachedMediaState,
  type MediaWatcher,
} from './use-cached-media';
export { setAdaptiveLibs, type AdaptiveLibs } from './adaptive-libs';
