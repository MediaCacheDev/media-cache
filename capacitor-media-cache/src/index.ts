import { registerPlugin } from '@capacitor/core';

import type {
  MediaCachePlugin,
  CacheConfig,
  GetOptions,
  CachedMedia,
  CachedMediaWire,
  SignedUrlResolver,
} from './definitions';
import { setPluginRef } from './plugin-ref';

/**
 * Wraps a slim wire-format {@link CachedMediaWire} returned by the native
 * plugin (or web shim) into a public {@link CachedMedia} with `data()`,
 * `text()`, and `json()` body-reader methods. Reads bytes via
 * `fetch(src)`, which uniformly supports `file://` URIs (iOS/Android) and
 * `blob:` / object URLs (web).
 *
 * Bytes do not re-cross the native bridge — they go straight from the
 * file system to JS via the platform's networking layer.
 */
export function attachBodyMethods(wire: CachedMediaWire): CachedMedia {
  const readResponse = async (): Promise<Response> => {
    const res = await fetch(wire.src);
    if (!res.ok) {
      throw new Error(
        `[capacitor-media-cache] Failed to read cached body for key "${wire.key}" (src=${wire.src}, status=${res.status})`,
      );
    }
    return res;
  };
  return {
    src: wire.src,
    fromCache: wire.fromCache,
    sizeBytes: wire.sizeBytes,
    key: wire.key,
    async data(): Promise<ArrayBuffer> {
      return (await readResponse()).arrayBuffer();
    },
    async text(): Promise<string> {
      return (await readResponse()).text();
    },
    async json<T = unknown>(): Promise<T> {
      return (await readResponse()).json() as Promise<T>;
    },
  };
}

const rawPlugin = registerPlugin<MediaCachePlugin>('MediaCache', {
  web: () => import('./web').then((m) => new m.MediaCacheWeb()),
});

// Per-cache config-level signed URL resolvers. `resolveSignedUrl` is a JS function
// and cannot be serialized across the Capacitor bridge, so we track it in JS and
// orchestrate resolution on the JS side before invoking the native plugin.
const configResolvers = new Map<string, SignedUrlResolver>();

function isForbiddenError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? String(err ?? '');
  return /\b403\b|forbidden/i.test(msg);
}

async function callResolver(
  resolver: SignedUrlResolver,
  key: string,
): Promise<{ url?: string } | null> {
  const raw = await resolver(key);
  if (!raw) return null;
  if (typeof raw === 'string') return { url: raw };
  return raw;
}

// Overridden methods that need JS-side orchestration for resolveSignedUrl
// (function callbacks cannot cross the Capacitor native bridge).
const overrides = {
  async create(options: { config: CacheConfig }): Promise<{ cacheId: string }> {
    const { resolveSignedUrl, ...rest } = options.config ?? {};
    const result = await rawPlugin.create({ config: rest as CacheConfig });
    if (resolveSignedUrl) {
      configResolvers.set(result.cacheId, resolveSignedUrl);
    }
    return result;
  },

  async destroy(options: { cacheId: string }): Promise<void> {
    configResolvers.delete(options.cacheId);
    return rawPlugin.destroy(options);
  },

  async get(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
  }): Promise<CachedMedia | null> {
    const opts = options.options ?? {};
    const resolver: SignedUrlResolver | undefined =
      opts.resolveSignedUrl ?? configResolvers.get(options.cacheId);

    const cacheKey = opts.cacheKey ?? options.url;
    let fetchUrl = options.url;

    if (resolver) {
      const resolved = await callResolver(resolver, cacheKey);
      if (resolved?.url) fetchUrl = resolved.url;
    }

    // Strip the function before crossing the bridge – it cannot be serialized.
    const { resolveSignedUrl: _stripped, ...safeOpts } = opts;

    const nativeOpts: GetOptions = { ...safeOpts };
    if (resolver && !nativeOpts.cacheKey) nativeOpts.cacheKey = cacheKey;

    const callOnce = async (u: string): Promise<CachedMedia | null> => {
      try {
        const raw = await rawPlugin.get({
          cacheId: options.cacheId,
          url: u,
          options: nativeOpts,
        });
        // Native plugins (Android/iOS) resolve with an empty placeholder
        // (`{ src: '', key: '', sizeBytes: 0, fromCache: false }`) when the
        // underlying `cache.get()` returned null (e.g. network/403). Normalize
        // that to an actual `null` so the retry path can kick in.
        if (!raw || !raw.key) return null;
        return attachBodyMethods(raw);
      } catch (e) {
        if (resolver && isForbiddenError(e)) return null;
        throw e;
      }
    };

    let result = await callOnce(fetchUrl);
    const canRetry =
      resolver && (opts.strategy ?? 'cache-first') !== 'cache-only';
    if (result == null && canRetry) {
      const retry = await callResolver(resolver!, cacheKey);
      if (retry?.url && retry.url !== fetchUrl) {
        result = await callOnce(retry.url);
      }
    }
    return result;
  },
} as const;

// Wrap the Capacitor plugin proxy so unknown methods pass through to the native
// bridge while `create`/`destroy`/`get` are handled in JS for resolver support.
// NOTE: `registerPlugin` returns a Proxy that doesn't support spread/enumeration,
// so we must delegate via `get` trap rather than `{ ...rawPlugin, ... }`.
const MediaCache = new Proxy(rawPlugin as unknown as Record<string, unknown>, {
  get(target, prop, receiver) {
    if (typeof prop === 'string' && prop in overrides) {
      return (overrides as Record<string, unknown>)[prop];
    }
    return Reflect.get(target, prop, receiver);
  },
}) as unknown as MediaCachePlugin;

setPluginRef(MediaCache);

import './media-cache-player';

export * from './definitions';
export { MediaCache };
export { MediaCachePlayerElement } from './media-cache-player';
export {
  watchMedia,
  stampUri,
  deriveVersion,
  type CachedMediaState,
  type MediaWatcher,
} from './use-cached-media';
