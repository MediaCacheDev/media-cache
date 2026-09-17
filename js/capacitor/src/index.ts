import { registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

import type {
  MediaCachePlugin,
  CacheConfig,
  CacheEvent,
  CachedMedia,
  EventType,
  GetOptions,
  PrefetchItem,
  PutOptions,
  SignedUrlResolver,
} from './definitions';
import { attachBodyMethods } from './attach-body-methods';
import { Handle } from './Handle';
import { asError, createLog, silentLog, type Log, type LogContext } from './logging';
import { LogEvent, type EmittableLevel } from './log-vocabulary';
import { setPluginRef } from './plugin-ref';
import { NativeProgressCadence } from './progress-cadence';

export { attachBodyMethods } from './attach-body-methods';

const rawPlugin = registerPlugin<MediaCachePlugin>('MediaCache', {
  web: () => import('./web').then((m) => new m.MediaCacheWeb()),
});

/**
 * Encode a `Uint8Array` as base64 without depending on `btoa` (which is
 * undefined under Node test harnesses) or Buffer (which doesn't exist in
 * the browser). Mirrors the helper used by the RN bridge / Flutter
 * channel - same wire shape ends up at the native plugin in all three
 * runtimes.
 */
function bytesToBase64(bytes: Uint8Array): string {
  // Prefer Node's `Buffer` when present (test runners under jsdom +
  // Vitest expose it on `globalThis`) - saves the chunked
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

// ─── Subscription-driven producer cadence (design §10) ──────────────────────
//
// Only `downloadProgress` is retunable through the Capacitor event bus:
// `cacheProgress` is a streaming-tier event (`videoCacheProgress`), not a
// `handle.on`/`cache.on` `EventType` - same split as React Native.
const PROGRESS_KIND_DOWNLOAD = 0;
const EVENT_TO_PROGRESS_KIND: Partial<Record<EventType, number>> = {
  downloadProgress: PROGRESS_KIND_DOWNLOAD,
};

// One aggregator per live cache instance (keyed by cacheId). Created lazily on
// first cadence registration and torn down in `destroy`.
const cadences = new Map<string, NativeProgressCadence>();

// Cache-level `on(…, { everyMs })` listenerId → its global-cadence disposer, so
// `removeCacheListener` relaxes the producer floor the subscription requested.
const cadenceByListener = new Map<string, () => void>();

function cadenceFor(cacheId: string): NativeProgressCadence {
  let c = cadences.get(cacheId);
  if (!c) {
    c = new NativeProgressCadence(
      (kind, key, intervalMs) => {
        const fn = rawPlugin.setProgressCadence;
        // Fire-and-forget. Older native builds without the method reject -
        // swallow so the per-subscriber JS throttle still applies.
        if (typeof fn === 'function') {
          void fn({ cacheId, kind, key, intervalMs, minBytes: -1 }).catch(() => {});
        }
      },
      (kind, key) => {
        const fn = rawPlugin.clearProgressCadence;
        if (typeof fn === 'function') {
          void fn({ cacheId, kind, key }).catch(() => {});
        }
      },
    );
    cadences.set(cacheId, c);
  }
  return c;
}

/**
 * Register a subscriber's requested producer cadence for `eventType` on
 * `(cacheId, key)`. No-op for non-progress event types or a non-positive
 * `everyMs`. `key === null` registers a global (keyless) floor.
 */
function registerCadence(
  cacheId: string,
  eventType: EventType,
  key: string | null,
  everyMs: number | undefined,
): () => void {
  const kind = EVENT_TO_PROGRESS_KIND[eventType];
  if (kind === undefined) return () => {};
  return cadenceFor(cacheId).register(kind, key, everyMs);
}

/**
 * Mints the per-`getLive` identity that makes `handle.cancel()` subscriber-aware.
 * Starts at 1 because the native engine reads 0 as "no identity".
 */
let liveRequestIdCounter = 0;

/** One log per live cache, keyed the way every other per-cache map here is. */
const logs = new Map<string, Log>();
const logSubscriptions = new Map<string, Promise<PluginListenerHandle>>();

/** Silent for a cache that was never created here, or is already destroyed. */
function logOf(cacheId: string): Log {
  return logs.get(cacheId) ?? silentLog;
}

/**
 * Routes records emitted below JavaScript - by the Kotlin/Swift SDK and the C++
 * core under it - into this cache's logger, so an app installs one sink and
 * sees the whole stack rather than only its WebView third.
 *
 * They arrive already levelled and already redacted by the side that emitted
 * them, and asynchronously: a record can land slightly after the JS line that
 * caused it. Each carries a `thread` field for untangling that.
 */
async function subscribeToNativeLogs(cacheId: string, log: Log): Promise<void> {
  const handle = rawPlugin.addListener(
    'MediaCacheLogEvent',
    (record: { cacheId?: string; level?: string; event?: string; context?: LogContext }) => {
      if (record?.cacheId !== cacheId) return;
      const level = record.level as EmittableLevel | undefined;
      if (!level || !record.event) return;
      log.deliver(level, record.event, record.context);
    },
  );
  logSubscriptions.set(cacheId, handle);
  try {
    await handle;
  } catch (error) {
    // Web has no native records to forward, and an older native plugin has no
    // such event - neither is a failure, but the host should know why its sink
    // is only seeing half the stack.
    log.debug(LogEvent.configOptionDowngraded, {
      field: 'logger',
      reason: 'native-log-channel-unavailable',
      error: asError(error),
    });
  }
}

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

/**
 * Merge a prefetch batch's `shared` options with one item's `options`: shallow,
 * item-wins per field - except `tags`, which are UNIONED (deduped) so a shared
 * batch tag survives alongside per-item tags. `priority` defaults to `'low'`
 * when neither layer set it. Mirrors the JS-core / C++ / Swift / Kotlin / RN /
 * Flutter merge so every platform warms with identical semantics.
 */
export function mergePrefetchOptions(
  shared: GetOptions,
  item: GetOptions = {},
): GetOptions {
  const merged: GetOptions = { ...shared, ...item };
  if (shared.tags || item.tags) {
    merged.tags = Array.from(
      new Set([...(shared.tags ?? []), ...(item.tags ?? [])]),
    );
  }
  merged.priority = merged.priority ?? 'low';
  return merged;
}

// Overridden methods that need JS-side orchestration for resolveSignedUrl
// (function callbacks cannot cross the Capacitor native bridge).
const overrides = {
  async create(options: { config: CacheConfig }): Promise<{ cacheId: string }> {
    const { resolveSignedUrl, logger, ...rest } = options.config ?? {};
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
    const result = await rawPlugin.create({
      // Only sent when true: `false` is the native default, and a flag on every
      // create would show up in every config dump for no benefit.
      config: (forwardLogs ? { ...rest, forwardLogs } : rest) as CacheConfig,
    });
    if (resolveSignedUrl) {
      configResolvers.set(result.cacheId, resolveSignedUrl);
    }
    const log = createLog({
      sink: logger,
      level: rest.logLevel,
      redactUrls: rest.redactUrls,
      defaults: { cacheId: result.cacheId },
    });
    logs.set(result.cacheId, log);
    if (forwardLogs) void subscribeToNativeLogs(result.cacheId, log);
    return result;
  },

  async destroy(options: { cacheId: string }): Promise<void> {
    configResolvers.delete(options.cacheId);
    cadences.delete(options.cacheId);
    try {
      return await rawPlugin.destroy(options);
    } catch (error) {
      // The cache is gone from this side either way, but a native teardown
      // that failed is what a later "why are these files still here"
      // investigation needs to find.
      logOf(options.cacheId).error(LogEvent.bridgeCallFailed, {
        method: 'destroy',
        error: asError(error),
      });
      throw error;
    } finally {
      // Last, so anything the teardown logs still has a route.
      void (await logSubscriptions.get(options.cacheId))?.remove();
      logSubscriptions.delete(options.cacheId);
      logs.delete(options.cacheId);
    }
  },

  // ── on() / removeCacheListener() ──────────────────────────────────────
  //
  // Cache-level (keyless) event registration. `on` delegates to the native
  // refcounted filter and, when `everyMs` is supplied, also contributes a
  // GLOBAL producer-cadence floor across every key (design §10 - mirrors RN's
  // `MediaCache.on(type, cb, { everyMs })`). The floor is tied to the returned
  // listenerId so `removeCacheListener` relaxes it. `everyMs` cannot cross the
  // native bridge as a producer knob, so the aggregation lives here in JS and
  // pushes resolved diffs via `setProgressCadence`.
  async on(options: {
    cacheId: string;
    eventType: EventType;
    everyMs?: number;
  }): Promise<{ listenerId: string }> {
    const { cacheId, eventType, everyMs } = options;
    const res = await rawPlugin.on({ cacheId, eventType });
    if (everyMs && everyMs > 0) {
      cadenceByListener.set(res.listenerId, registerCadence(cacheId, eventType, null, everyMs));
    }
    return res;
  },

  async removeCacheListener(options: { cacheId: string; listenerId: string }): Promise<void> {
    const off = cadenceByListener.get(options.listenerId);
    if (off) {
      off();
      cadenceByListener.delete(options.listenerId);
    }
    return rawPlugin.removeCacheListener(options);
  },

  // ── put() ───────────────────────────────────────────────────────────
  //
  // Accept the cross-SDK `ArrayBuffer | Uint8Array` shape at the JS
  // surface but serialise to base64 before crossing the Capacitor bridge
  // - Capacitor's JSON codec doesn't carry typed-array buffers, so every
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
    // directly. Bytes never cross the WebView↔native bridge - the whole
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
      // Strip `file://` URI prefix - `Filesystem.getUri()` and
      // `expo-file-system` both return `file:///...` URIs, but the native
      // side wants a plain absolute path. Idempotent for already-clean
      // paths so callers can pass either shape.
      const srcPath = stripFileUriScheme(filePut.path);
      return rawPlugin.putFromPath({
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
    requestId?: number;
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
          // Survives the signed-URL retry below on purpose: a re-resolved URL is
          // the same caller having another go, so it keeps its identity.
          ...(options.requestId ? { requestId: options.requestId } : {}),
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

  /**
   * Warm one or more entries ahead of first use - the cross-platform file
   * prefetch verb. Runs entirely in the JS proxy: it normalizes the three call
   * forms, merges shared+item options, and loops `get(...)` fire-and-forget, so
   * it works identically on web and on device (each `get` bridges to the native
   * plugin / JS core respectively). Resolves once every request has been
   * *enqueued* (never rejects per URL); warming an already-fresh entry is a
   * cheap no-op (the engine short-circuits fresh hits). Requests default to
   * `priority: 'low'` unless an item/shared option overrides.
   *
   * Three call forms via the `input` field:
   *  - `string` - a single URL (`sharedOptions` are that URL's own, so a
   *    `cacheKey` is allowed here).
   *  - `string[]` - many URLs sharing one option set.
   *  - `PrefetchItem[]` - per-URL options; item wins over shared (tags union),
   *    a shared `cacheKey` is ignored (would collide across URLs; dev-mode warn).
   */
  async prefetch(options: {
    cacheId: string;
    input: string | string[] | PrefetchItem[];
    sharedOptions?: GetOptions;
  }): Promise<void> {
    const { cacheId, input } = options;

    // Normalize the three call forms to one per-URL entry list.
    let items: PrefetchItem[];
    let shared = options.sharedOptions ?? {};
    if (typeof input === 'string') {
      // Single URL: `sharedOptions` are *this URL's* options (cacheKey allowed).
      items = [{ url: input, options: shared }];
      shared = {};
    } else if (input.length === 0) {
      return; // nothing to warm
    } else if (typeof input[0] === 'string') {
      items = (input as string[]).map((url) => ({ url }));
    } else {
      items = input as PrefetchItem[];
    }

    // `cacheKey` can't be shared across a batch - every URL would collide onto
    // the same key. Strip it from the shared layer (dev-mode warn); per-item
    // `cacheKey` is honored via the merge below.
    if (shared.cacheKey !== undefined) {
      logOf(cacheId).warn(LogEvent.apiMisuse, {
        method: 'prefetch',
        field: 'cacheKey',
        reason:
          "'cacheKey' on shared prefetch options would collide across URLs; ignored. " +
          'Set a per-item cacheKey via prefetch({ input: [{ url, options: { cacheKey } }] }).',
      });
      const { cacheKey: _ignored, ...rest } = shared;
      shared = rest;
    }

    const doGet = overrides.get as (o: {
      cacheId: string;
      url: string;
      options?: GetOptions;
    }) => Promise<CachedMedia | null>;

    // Fire-and-forget: never reject per URL; resolve once every request has
    // been enqueued.
    await Promise.allSettled(
      items.map((item) =>
        doGet({
          cacheId,
          url: item.url,
          options: mergePrefetchOptions(shared, item.options),
        }),
      ),
    );
  },

  /**
   * Awaitable + observable {@link Handle} for an in-flight cache
   * request. Mirrors `cache.get(...)` returning a Handle on Swift /
   * Kotlin / RN / JS, but exposed under a different name so the
   * Capacitor binding's existing `Promise<CachedMedia | null>`
   * `cache.get(...)` shape doesn't break for callers.
   *
   * Per-key event filtering happens JS-side for now: Capacitor's
   * `addListener` fans out cache-level events and the {@link Handle}
   * filters by `key`. Once the C++ engine's `onForKey` index is wired
   * through the Capacitor bridge (parity with Swift's
   * `eventEmitter().onForKey`), this upgrades transparently.
   *
   * Returns synchronously - the underlying fetch and the per-key
   * subscription are kicked off as background promises and observed
   * through `handle.state` / `handle.on(...)` / `handle.onChange(...)`.
   */
  getLive(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
  }): Handle {
    const subscribe = (
      eventType: EventType,
      cb: (event: CacheEvent) => void,
    ): Promise<PluginListenerHandle> => {
      // 1) Register a JS-side listener bound to this `cacheId`. Filter
      //    out events from sibling caches that share the bridge channel
      //    (e.g. mounted simultaneously) so the Handle's per-key
      //    matcher only ever sees its own cache's events.
      // 2) Tell the native side to start emitting this `eventType`. The
      //    pair is undone in the returned `PluginListenerHandle.remove`
      //    so unsubscribers don't leave dangling native registrations.
      const onPromise = rawPlugin.on({ cacheId: options.cacheId, eventType });
      const listenerHandlePromise = rawPlugin.addListener('MediaCacheEvent', (event) => {
        if (event.cacheId && event.cacheId !== options.cacheId) return;
        if (event.type !== eventType) return;
        cb(event);
      });

      return Promise.all([listenerHandlePromise, onPromise]).then(
        ([listenerHandle, onResult]) => ({
          remove: async () => {
            await listenerHandle.remove();
            await rawPlugin.removeCacheListener({
              cacheId: options.cacheId,
              listenerId: onResult.listenerId,
            });
          },
        }),
      );
    };

    const opts = options.options ?? {};
    // Resolve the cache key synchronously where we can - explicit
    // `cacheKey` wins, otherwise the URL is used as-is. Query-string
    // stripping still happens on the native side at fetch time, so a
    // mismatch here only affects per-key event filtering for the rare
    // `includeQueryString: false` case. Callers who need precise
    // filtering should pass an explicit `cacheKey`.
    const key = opts.cacheKey ?? options.url;
    // Identity for this one fetch, so `handle.cancel()` can say "*this* caller is
    // done" rather than "stop this key". Several handles on the same key share one
    // download in the native engine; without an id the first cancel would abort it
    // for all of them and discard the bytes.
    const requestId = ++liveRequestIdCounter;
    const fetchPromise = (overrides.get as (o: {
      cacheId: string;
      url: string;
      options?: GetOptions;
      requestId?: number;
    }) => Promise<CachedMedia | null>)({
      cacheId: options.cacheId,
      url: options.url,
      options: opts,
      requestId,
    });

    return new Handle({
      plugin: rawPlugin,
      cacheId: options.cacheId,
      url: options.url,
      key,
      options: opts,
      promise: fetchPromise,
      requestId,
      subscribe,
      registerCadence: (eventType, everyMs) =>
        registerCadence(options.cacheId, eventType, key, everyMs),
      log: logOf(options.cacheId),
    });
  },
} as const;

/**
 * Public-facing surface of the JS proxy. Identical to [MediaCachePlugin]
 * except `put.data` accepts the cross-SDK `ArrayBuffer | Uint8Array | string`
 * shape (the proxy serialises it to base64 before crossing the bridge).
 * Native plugin authors only ever see the base64 string; consumers get
 * the same ergonomic surface as Swift/Kotlin/Flutter/RN's `MediaCache.put`.
 */
export type MediaCacheClient = Omit<MediaCachePlugin, 'put' | 'get'> & {
  /**
   * Resolve a cached src, plus the `data()` / `text()` / `json()` body
   * readers.
   *
   * [MediaCachePlugin] declares the slim {@link CachedMediaWire} the native
   * side puts on the bridge. The proxy wraps that in a {@link CachedMedia}
   * before any caller sees it, and this override is what says so - inheriting
   * the wire shape left the body readers unreachable without a cast, so no
   * consumer called them and nothing noticed they were fetching a path the
   * WebView could not load.
   */
  get(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
    requestId?: number;
  }): Promise<CachedMedia | null>;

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
     *   On web this branch throws - there's no real-FS equivalent.
     */
    data: ArrayBuffer | Uint8Array | string | { path: string; move?: boolean };
    options?: PutOptions;
  }): Promise<{ key: string }>;

  /**
   * Awaitable + observable {@link Handle} for an in-flight cache
   * request. Returns synchronously; the fetch and per-key event
   * subscription are observed via `handle.state` / `handle.on(...)`.
   * Capacitor's idiomatic `cache.get(...)` keeps its
   * `Promise<CachedMedia | null>` shape, so this is the additive
   * opt-in for live progress and per-key events.
   */
  getLive(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
  }): Handle;

  /**
   * Warm one or more entries ahead of first use (fire-and-forget). See the
   * `overrides.prefetch` implementation for the full contract: three call forms
   * via `input` (`string` | `string[]` | `PrefetchItem[]`), shared+item option
   * merge (item wins, tags union, shared `cacheKey` ignored), `priority`
   * defaulting to `'low'`, and idempotency over already-fresh entries. Runs in
   * the JS proxy so it behaves identically on web and device.
   */
  prefetch(options: {
    cacheId: string;
    input: string | string[] | PrefetchItem[];
    sharedOptions?: GetOptions;
  }): Promise<void>;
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
