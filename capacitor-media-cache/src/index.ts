import { registerPlugin } from '@capacitor/core';

import type {
  MediaCachePlugin,
  CacheConfig,
  CachedMedia,
  GetOptions,
  PutOptions,
  SignedUrlResolver,
} from './definitions';
import { attachBodyMethods } from './attach-body-methods';
import { setPluginRef } from './plugin-ref';

export { attachBodyMethods } from './attach-body-methods';

const rawPlugin = registerPlugin<MediaCachePlugin>('MediaCache', {
  web: () => import('./web').then((m) => new m.MediaCacheWeb()),
});

/**
 * Encode a `Uint8Array` as base64 without depending on `btoa` (which is
 * undefined under Node test harnesses) or Buffer (which doesn't exist in
 * the browser). Mirrors the helper used by the RN bridge / Flutter
 * channel — same wire shape ends up at the native plugin in all three
 * runtimes.
 */
function bytesToBase64(bytes: Uint8Array): string {
  // Prefer Node's `Buffer` when present (test runners under jsdom +
  // Vitest expose it on `globalThis`) — saves the chunked
  // `String.fromCharCode` dance below. We dodge the typed-`Buffer`
  // import to keep `@types/node` out of the public Capacitor surface.
  const g = globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } };
  if (typeof g.Buffer !== 'undefined') {
    return g.Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  // Chunked to dodge the "Maximum call stack size exceeded" trap that
  // hits `String.fromCharCode(...largeArray)` on big payloads (~125 KB).
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunk) as unknown as number[],
    );
  }
  return (globalThis as { btoa(s: string): string }).btoa(binary);
}

/**
 * Strip the `file://` URI scheme from a path. Capacitor's
 * `Filesystem.getUri()` returns `file:///absolute/path`, but the native
 * side wants the plain absolute path (`std::filesystem` and `java.io.File`
 * both reject the scheme). Idempotent for already-clean paths.
 */
function stripFileUriScheme(p: string): string {
  if (p.startsWith('file:///')) return p.slice('file://'.length);
  if (p.startsWith('file://')) return p.slice('file://'.length);
  if (p.startsWith('file:/')) return p.slice('file:'.length);
  return p;
}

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

  // ── put() ───────────────────────────────────────────────────────────
  //
  // Accept the cross-SDK `ArrayBuffer | Uint8Array` shape at the JS
  // surface but serialise to base64 before crossing the Capacitor bridge
  // — Capacitor's JSON codec doesn't carry typed-array buffers, so every
  // other plugin (RN's `MediaCacheModule`, Flutter's MethodChannel, the
  // Swift / Kotlin facades) ends up doing the same encode-then-decode
  // dance. Doing it in the JS proxy keeps the rest of the platform
  // plugins identical to RN's iOS/Android handlers.
  async put(options: {
    cacheId: string;
    url: string | null;
    data: ArrayBuffer | Uint8Array | string | { path: string; move?: boolean };
    options?: PutOptions;
  }): Promise<{ key: string }> {
    if (!options.cacheId) throw new Error('put: cacheId is required');
    const opts = options.options ?? {};
    const hasUrl = typeof options.url === 'string' && options.url.length > 0;
    const hasCacheKey =
      typeof opts.cacheKey === 'string' && opts.cacheKey.length > 0;
    if (!hasUrl && !hasCacheKey) {
      throw new Error(
        'put: cacheKey is required when url is null',
      );
    }

    // File-install dispatch: native side renames or copies the file
    // directly. Bytes never cross the WebView↔native bridge — the whole
    // point of the path-based variant. Web has no real-FS analogue;
    // MediaCacheWeb.putFromPath throws a clear UnsupportedError instead
    // of trying to fake it via OPFS / Origin Private FS.
    const data = options.data;
    if (
      data !== null &&
      typeof data === 'object' &&
      !(data instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(data) &&
      typeof (data as { path?: unknown }).path === 'string'
    ) {
      const filePut = data as { path: string; move?: boolean };
      // Strip `file://` URI prefix — `Filesystem.getUri()` and
      // `expo-file-system` both return `file:///...` URIs, but the native
      // side wants a plain absolute path. Idempotent for already-clean
      // paths so callers can pass either shape.
      const srcPath = stripFileUriScheme(filePut.path);
      return (rawPlugin as unknown as {
        putFromPath: (opts: {
          cacheId: string;
          url: string | null;
          srcPath: string;
          move: boolean;
          options: PutOptions;
        }) => Promise<{ key: string }>;
      }).putFromPath({
        cacheId: options.cacheId,
        url: options.url,
        srcPath,
        move: filePut.move === true,
        options: opts,
      });
    }

    let dataB64: string;
    if (typeof data === 'string') {
      dataB64 = data;
    } else {
      // Type narrowing: PutFilePath was already handled above, so `data`
      // here must be ArrayBuffer | Uint8Array. The cast keeps tsc happy
      // without a runtime check (the proxy's discriminator is the
      // `typeof data === 'object' && typeof data.path === 'string'` test
      // a few lines up).
      const buf = data as ArrayBuffer | Uint8Array;
      const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      dataB64 = bytesToBase64(bytes);
    }

    return rawPlugin.put({
      cacheId: options.cacheId,
      url: options.url,
      data: dataB64,
      options: opts,
    });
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

/**
 * Public-facing surface of the JS proxy. Identical to [MediaCachePlugin]
 * except `put.data` accepts the cross-SDK `ArrayBuffer | Uint8Array | string`
 * shape (the proxy serialises it to base64 before crossing the bridge).
 * Native plugin authors only ever see the base64 string; consumers get
 * the same ergonomic surface as Swift/Kotlin/Flutter/RN's `MediaCache.put`.
 */
export type MediaCacheClient = Omit<MediaCachePlugin, 'put'> & {
  put(options: {
    cacheId: string;
    url: string | null;
    /**
     * Discriminated payload accepted by the JS proxy:
     *
     * - `ArrayBuffer` / `Uint8Array` → binary (base64-encoded for the
     *   bridge).
     * - `string` → already-base64 payload.
     * - `{ path, move? }` → file-install, native-only. Bytes never cross
     *   the bridge; the native plugin renames (`move = true`; `rename(2)`,
     *   atomic on same FS, copy + unlink across FS) or copies the file.
     *   On web this branch throws — there's no real-FS equivalent.
     */
    data: ArrayBuffer | Uint8Array | string | { path: string; move?: boolean };
    options?: PutOptions;
  }): Promise<{ key: string }>;
};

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
}) as unknown as MediaCacheClient;

setPluginRef(MediaCache as unknown as MediaCachePlugin);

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
