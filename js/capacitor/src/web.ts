import { WebPlugin } from '@capacitor/core';

// The core → facade entry translation, shared with the React Native binding so
// the two cannot disagree about what an entry looks like. Statically imported
// where the engine itself is loaded lazily below: this module is only reached
// on web (index.ts loads the whole shim behind `web: () => import('./web')`),
// and it carries no runtime dependencies of its own.
import { toFacadeEntry, entryCachedBytes, DEFAULT_CACHE_NAME } from 'media-cache';
// The engine's own type. The instance is created by a lazy `import('media-cache')`,
// which is why this was left as `any` for a long time - but a type-only import
// costs nothing at runtime, and typing the handle is what surfaces a `??` chain
// over a field name the engine does not have. Four such chains were silently
// returning their fallback.
import type { MediaCache as MediaCacheEngine } from 'media-cache';

import { asError, createLog, silentLog, type Log } from './logging';
import { LogEvent } from './log-vocabulary';
import { getAdaptiveLibs } from './adaptive-libs';
import type {
  MediaCachePlugin,
  CacheConfig,
  CacheConfigBase,
  WebPlatformConfig,
  WebStorageType,
  ServiceWorkerConfig,
  GetOptions,
  PutOptions,
  CachedMediaWire,
  CacheStats,
  CacheMetrics,
  CacheEntry,
  FailureRecord,
  SyncResult,
  StreamingSessionResult,
  StreamingSessionOptions,
  ByteRange,
  DownloadPriority,
  CacheStrategy,
  VideoShape,
  EventType,
  EvictionPolicyType,
  WebStorageAdapter,
  WebEvictionPolicy,
  WebCachePlugin,
} from './definitions';

/** Resolved web config - shared fields + web-only pluggables. */
interface ResolvedWebConfig extends CacheConfigBase {
  storage?: WebStorageAdapter;
  storageType?: WebStorageType;
  cacheName?: string;
  serviceWorker?: ServiceWorkerConfig;
  webEvictionPolicy?: EvictionPolicyType | WebEvictionPolicy;
  /**
   * `config.web.plugins` - JS plugin objects. Renamed on the way through for
   * the same reason as `webEvictionPolicy`: the inherited `plugins` holds
   * native factory names, and the two must not be mistaken for each other.
   */
  webPlugins?: WebCachePlugin[];
}

/**
 * Merge shared config with the `web` platform overrides.
 *
 * The `web` section can override any `CacheConfigBase` field and also
 * carry web-only pluggable fields (`storage`, object-style `evictionPolicy`).
 */
function resolveWebConfig(cfg: CacheConfig): ResolvedWebConfig {
  const { web: _web, native: _native, ios: _ios, android: _android, ...shared } = cfg;
  const webOverrides: WebPlatformConfig = cfg.web ?? {};
  const {
    storage,
    storageType,
    cacheName,
    serviceWorker,
    evictionPolicy: webEvictionPolicy,
    plugins: webPlugins,
    ...webBase
  } = webOverrides;
  return {
    ...shared,
    ...webBase,
    storage,
    storageType,
    cacheName,
    serviceWorker,
    webEvictionPolicy,
    webPlugins,
  };
}

/**
 * Web implementation of MediaCachePlugin.
 *
 * On the web this delegates to the `media-cache` npm package which provides
 * pluggable storage, MSE video streaming, and full strategy support.
 * Ionic apps running in a browser or Android WebView get this implementation
 * automatically.
 *
 * Storage resolution:
 * 1. `config.web.storage` - explicit per-instance adapter.
 * 2. Falls back to IndexedDB if not provided.
 */
interface PlayerState {
  video: HTMLVideoElement;
  /** The `cache.stream()` handle driving this element (MSE or SW/native). */
  handle: any;
  cacheKey: string;
}

/**
 * Subset of the JS core's `Handle` we touch from the Capacitor
 * web adapter. `then` lets us await it (the JS core's handle is
 * thenable); `cancel` / `setPriority` map to the wire methods of the
 * same name. Typed loosely (`any` for handle parameters) because the
 * cache instance is dynamically imported and we don't want to take a
 * hard dependency on `media-cache`'s type surface here.
 */
interface HandleLike {
  then: (
    onFulfilled: (value: unknown) => void,
    onRejected: (reason: unknown) => void,
  ) => unknown;
  cancel: () => void;
  setPriority?: (p: 'high' | 'normal' | 'low' | 'background') => void;
  /**
   * Both optional: older `media-cache` builds don't surface them
   * synchronously, so every read stays guarded.
   */
  src?: string | null;
  key?: string;
}

/**
 * Map a Capacitor priority int (0=high … 3=background - the same
 * ordering used by every cross-platform binding) to the JS core's
 * named priority literal. Out-of-range values fall back to `normal`,
 * matching the native plugins' `DownloadPriority.entries.getOrElse`
 * branch.
 */
function intToPriority(p: number | undefined): 'high' | 'normal' | 'low' | 'background' {
  switch (p) {
    case 0: return 'high';
    case 2: return 'low';
    case 3: return 'background';
    default: return 'normal';
  }
}

/**
 * Map the C ABI `ProgressKind` int used by the cadence aggregator
 * (`0` = downloadProgress, `1` = cacheProgress) to the JS core's
 * `CacheEventType` string the emitter's `registerProgressCadence` expects.
 * Returns `null` for unknown kinds so the web cadence path stays a no-op
 * rather than registering against a bogus event type. Typed as `string`
 * (not the Capacitor `EventType`) because `cacheProgress` is a streaming-tier
 * event on Capacitor - not a `handle.on`/`cache.on` `EventType` - but the JS
 * core emitter still understands it, so we keep the mapping forward-compatible.
 */
function progressKindToEventType(kind: number): string | null {
  switch (kind) {
    case 0: return 'downloadProgress';
    case 1: return 'cacheProgress';
    default: return null;
  }
}

/**
 * The engine's internal progress-cadence registry, as reached by
 * {@link MediaCacheWeb.setProgressCadence}. Declared here rather than widened
 * on the engine because it is deliberately not public API.
 */
type ProgressCadenceEngine = MediaCacheEngine & {
  _emitter?: {
    registerProgressCadence?: (
      type: string,
      key: string | null,
      intervalMs: number,
    ) => () => void;
  };
};

export class MediaCacheWeb extends WebPlugin implements MediaCachePlugin {
  private caches = new Map<string, MediaCacheEngine>();
  /**
   * The resolved config each cache was created with, for the settings the
   * engine takes but does not read back. `getCacheKey` needs the cache's
   * `includeQueryString` default to answer the same key the engine stored
   * under, and reading it off the instance is not possible.
   */
  private cacheConfigs = new Map<string, ResolvedWebConfig>();
  /**
   * The plugin's own log per cache - separate from the engine's, because it
   * covers what happens around the engine (storage selection, the service
   * worker) rather than inside it.
   */
  private logs = new Map<string, Log>();
  private cacheStorages = new Map<string, WebStorageAdapter>();
  private sessions = new Map<string, any>();
  /** JS-core VideoMemberStore instances, by storeId (web ↔ native parity). */
  private videoStores = new Map<string, { cacheId: string; store: any }>();
  private players = new Map<string, PlayerState>();
  /**
   * One core subscription per `(cacheId, eventType)`, refcounted - the same
   * shape the iOS and Android plugins keep.
   *
   * It matters because every subscription re-broadcasts onto a *single*
   * Capacitor channel (`notifyListeners('MediaCacheEvent')`). Subscribing to
   * one event type twice therefore does not give two independent streams, it
   * gives every consumer of that channel two copies of each event. Two
   * components each calling `on('downloadCompleted')` was enough to double
   * every listener's counts.
   */
  private sharedSubs = new Map<string, Map<string, { cancel: () => void; refCount: number }>>();
  /** listenerId → the `(cacheId, eventType)` pair whose refcount it holds. */
  private listenerTypes = new Map<string, { cacheId: string; eventType: string }>();
  private listenerCaches = new Map<string, string>();
  /**
   * In-flight `cache.get(...)` handles, indexed by `(cacheId, key)`.
   * Used by the Capacitor wire methods `cancelDownload` and
   * `setPriority` to reach the JS core's `Handle.cancel()` /
   * `Handle.setPriority()` without round-tripping through the
   * browser fetch API. Entries are cleaned up when the handle settles
   * so completed downloads don't pin handle references.
   */
  private liveHandles = new Map<string, Map<string, HandleLike>>();
  /**
   * Blob URLs minted by `get()` in non-SW mode, indexed by
   * `cacheId → key → Set<blobUrl>`. The JS core's `Handle` is
   * awaited and dropped inside `get()` (only a plain wire object crosses
   * the plugin bridge), so its `release()` can never be reached by the
   * consumer - the plugin must own revocation instead. A set per key
   * because repeated `get()`s for one key can mint several blob URLs.
   * Swept by `release({cacheId, key})` and by `destroy({cacheId})`.
   */
  private blobSrcs = new Map<string, Map<string, Set<string>>>();
  /**
   * Active producer-cadence registrations on the JS core, indexed by
   * `cacheId → "${kind}:${key}" → disposer`. The Capacitor JS proxy's
   * `NativeProgressCadence` aggregator pushes one *resolved* interval per
   * `(kind, key)` through `setProgressCadence`; on web we forward each push
   * to the core emitter's `registerProgressCadence`, holding a single live
   * registration per `(kind, key)` and replacing it when the resolved value
   * moves (or dropping it on `clearProgressCadence`). This gives web the same
   * subscription-driven producer retuning the native plugins get through the
   * C ABI - the JS core's download producer resolves its emit interval via
   * `emitter.minProgressInterval(...)`. See design §10.
   */
  private cadenceDisposers = new Map<string, Map<string, () => void>>();
  private swRegistration: ServiceWorkerRegistration | null = null;
  private swCacheCount = 0;
  private nextId = 1;

  private genId(prefix: string): string {
    return `${prefix}-${this.nextId++}`;
  }

  private async resolveStorage(resolved: ResolvedWebConfig): Promise<WebStorageAdapter> {
    if (resolved.storage) return resolved.storage;

    const dbName = resolved.name || DEFAULT_CACHE_NAME;
    const bucket = resolved.cacheName ?? 'media-cache';

    switch (resolved.storageType) {
      case 'cache-api': {
        const { CacheApiStorageAdapter } = await import('media-cache/web');
        return new CacheApiStorageAdapter({ cacheName: bucket });
      }
      case 'opfs': {
        const { OPFSStorageAdapter } = await import('media-cache/web');
        return new OPFSStorageAdapter({ directoryName: dbName });
      }
      case 'indexeddb':
      default: {
        const { IndexedDBStorageAdapter } = await import('media-cache/web');
        return new IndexedDBStorageAdapter({ dbName });
      }
    }
  }

  private async registerSW(config: ServiceWorkerConfig, log: Log): Promise<void> {
    this.swCacheCount++;
    if (this.swRegistration) return;

    try {
      const { registerMediaCacheSW } = await import('media-cache/sw-register');
      this.swRegistration = await registerMediaCacheSW(config.scriptUrl, {
        scope: config.scope,
        waitForControl: config.waitForControl,
      });
    } catch (error) {
      // The cache still works; what is lost is interception of requests the
      // page did not make through us - <img>, <video>, third-party fetches.
      // That looks like "the cache ignores half my media" from the outside.
      log.warn(LogEvent.configOptionDowngraded, {
        field: 'serviceWorker',
        reason: 'registration-failed',
        error: asError(error),
      });
    }
  }

  private async unregisterSW(log: Log): Promise<void> {
    this.swCacheCount--;
    if (this.swCacheCount > 0 || !this.swRegistration) return;
    try {
      await this.swRegistration.unregister();
    } catch (error) {
      // A worker that outlives its cache keeps serving from a cache nobody
      // owns any more, which is worth a line during teardown debugging.
      log.debug(LogEvent.configOptionDowngraded, {
        field: 'serviceWorker',
        reason: 'unregister-failed',
        error: asError(error),
      });
    }
    this.swRegistration = null;
  }

  /**
   * Resolve eviction policy for the JS core.
   *
   * Priority: web.evictionPolicy (object or string) → shared evictionPolicy → 'decay'.
   * When the resolved value is an object (WebEvictionPolicy), pass it directly.
   * When it's a string, use it as the policy type with optional decay params.
   */
  private resolveEvictionPolicy(resolved: ResolvedWebConfig): {
    evictionPolicy: any;
    decayPolicy: any;
  } {
    const policy = resolved.webEvictionPolicy ?? resolved.evictionPolicy ?? 'decay';

    if (typeof policy === 'object') {
      return { evictionPolicy: policy, decayPolicy: undefined };
    }

    const decayPolicy =
      policy === 'decay'
        ? {
            decayHalfLifeMs: resolved.decayHalfLifeMs,
            sizeWeight: resolved.sizeWeight,
            ageWeight: resolved.ageWeight,
          }
        : undefined;

    return { evictionPolicy: policy, decayPolicy };
  }

  async create(options: { config: CacheConfig }): Promise<{ cacheId: string }> {
    const { MediaCache } = await import('media-cache');

    const resolved = resolveWebConfig(options.config);
    // The plugin's own log, distinct from the engine's below: it covers what
    // happens before and around the engine - storage selection, the service
    // worker - which the engine never sees.
    const log = createLog({
      sink: options.config.logger,
      level: resolved.logLevel,
      redactUrls: resolved.redactUrls,
      defaults: { cacheId: resolved.name || DEFAULT_CACHE_NAME },
    });
    const storage = await this.resolveStorage(resolved);
    const { evictionPolicy, decayPolicy } = this.resolveEvictionPolicy(resolved);

    if (resolved.serviceWorker) {
      await this.registerSW(resolved.serviceWorker, log);
    }

    const cache = new MediaCache({
      name: resolved.name || DEFAULT_CACHE_NAME,
      storage,
      resolveSignedUrl: options.config.resolveSignedUrl,
      maxSizeBytes: resolved.maxSizeBytes ?? 500 * 1024 * 1024,
      defaultStrategy: mapStrategy(resolved.defaultStrategy),
      defaultTTL: resolved.defaultTTL,
      ignoreServerHeaders: resolved.ignoreServerHeaders,
      // 0 / -1 / undefined = unlimited (DownloadQueue caps internally at 64).
      maxConcurrentDownloads: resolved.maxConcurrentDownloads,
      cleanupIntervalMs: resolved.cleanupIntervalMs,
      // Progress-producer defaults - the source's coalescing floor before any
      // subscription-driven `everyMs` retunes it finer (design §10). Forwarded
      // so a coarse app-configured default is honoured on web exactly as it is
      // on native, and `handle.on(…, { everyMs })` can genuinely make the JS
      // core producer emit faster (not just filter per-subscriber).
      downloadProgressIntervalMs: resolved.downloadProgressIntervalMs,
      downloadProgressMinBytes: resolved.downloadProgressMinBytes,
      cacheProgressIntervalMs: resolved.cacheProgressIntervalMs,
      cacheProgressMinBytes: resolved.cacheProgressMinBytes,
      // The engine does its own gating and redaction, so the config goes
      // straight through rather than being wrapped a second time here.
      logLevel: resolved.logLevel,
      logger: options.config.logger,
      redactUrls: resolved.redactUrls,
      retry: resolved.retry,
      negativeCache: resolved.negativeCache,
      // Read off `config.web` alone, never the top-level `plugins`: that one
      // holds factory *names* for the C++ registry, and handing a string to
      // the JS engine's PluginRunner would fail at the first hook call. The
      // two fields are the same plugin said twice, once per runtime - see
      // `WebPlatformConfig.plugins`.
      plugins: resolved.webPlugins,
      // `cookies` is how a whole cache says "present the app's session", and
      // both native plugins honour it; on web the browser owns the store, so
      // the only thing left to decide is whether a request may carry it.
      // Read raw rather than off `resolved`, because unset has to stay
      // distinguishable from an explicit `true`: the native default is on, but
      // a credentialed cross-origin request is *rejected* by the browser when
      // the origin answers `Access-Control-Allow-Origin: *`, so mapping the
      // default to `include` would break every wildcard-CORS CDN. Unset keeps
      // fetch's own default, under which same-origin requests still carry
      // cookies - which is the case that needs nothing from anyone.
      credentials:
        options.config.cookies === true
          ? 'include'
          : options.config.cookies === false
            ? 'omit'
            : undefined,
      evictionPolicy,
      decayPolicy,
      proactiveSweep: resolved.proactiveSweep
        ? {
            enabled: resolved.proactiveSweep.enabled ?? false,
            targetPercent: resolved.proactiveSweep.targetPercent ?? 50,
            intervalHours: resolved.proactiveSweep.intervalHours ?? 24,
          }
        : undefined,
      idleCacheDecay: resolved.idleCacheDecay
        ? {
            enabled: resolved.idleCacheDecay.enabled ?? false,
            halfLifeDays: resolved.idleCacheDecay.halfLifeDays ?? 7,
            minBudgetBytes: resolved.idleCacheDecay.minBudgetBytes ?? 0,
            sweepIntervalHours: resolved.idleCacheDecay.sweepIntervalHours ?? 12,
          }
        : undefined,
      // Forwarded as-is: the engine has to tell "unset" from an explicit
      // 'whole', because only the latter refuses a chunk-eviction request
      // rather than promoting storage to satisfy it.
      videoStorageMode: resolved.videoStorageMode,
      videoEvictionMode: resolved.videoEvictionMode,
      chunkSizeBytes: resolved.chunkSizeBytes,
      videoPrefetch: resolved.videoPrefetch
        ? {
            downloadMode: resolved.videoPrefetch.downloadMode ?? 'progressive',
            prefetchBytes: resolved.videoPrefetch.prefetchBytes ?? 0,
            prefetchSeconds: resolved.videoPrefetch.prefetchSeconds ?? 0,
            fetchAheadSeconds: resolved.videoPrefetch.fetchAheadSeconds ?? 0,
          }
        : undefined,
      // Index write cadence + cross-realm coherence (index-persistence §5) -
      // forwarded verbatim; the JS core owns mode resolution + capability gates.
      indexPersistence: resolved.indexPersistence,
      indexCoherence: resolved.indexCoherence,
      // Index sync - forwarded verbatim; the JS core owns the defaults, and
      // they are the same defaults the native halves apply.
      sync: resolved.sync,
      // Key derivation and the stale-if-error window. Both are public config
      // on this plugin and both are honoured by the engine, but this
      // field-by-field mapping had omitted them, so a cache asked for
      // `includeQueryString: false` still derived keys with the query string
      // and one asked for `staleIfError: false` still served expired bytes
      // after a failed fetch. Neither omission could fail a type-check while
      // the engine handle was `any`.
      //
      // `layout` and `defaultNaming` are also unforwarded, and deliberately
      // so: the engine ignores both, and on web they are options of the
      // storage adapter `resolveStorage` builds instead.
      includeQueryString: resolved.includeQueryString,
      staleIfError: resolved.staleIfError,
    });

    const cacheId = this.genId('cache');
    this.caches.set(cacheId, cache);
    this.cacheConfigs.set(cacheId, resolved);
    this.logs.set(cacheId, log);
    this.cacheStorages.set(cacheId, storage);
    return { cacheId };
  }

  async destroy(options: { cacheId: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    this.cleanupListenersForCache(options.cacheId);
    // Dispose any live producer-cadence registrations so the emitter's
    // multiset doesn't retain relaxed-away intervals across a recreate.
    const cadence = this.cadenceDisposers.get(options.cacheId);
    if (cadence) {
      for (const off of cadence.values()) off();
      this.cadenceDisposers.delete(options.cacheId);
    }
    for (const [storeId, entry] of this.videoStores) {
      if (entry.cacheId === options.cacheId) this.videoStores.delete(storeId);
    }
    // Sweep every blob URL minted by this cache's get() calls - the cache
    // is going away, nothing can legitimately use them anymore.
    const blobByKey = this.blobSrcs.get(options.cacheId);
    if (blobByKey) {
      for (const urls of blobByKey.values()) {
        for (const url of urls) {
          try {
            URL.revokeObjectURL(url);
          } catch {
            /* best effort */
          }
        }
      }
      this.blobSrcs.delete(options.cacheId);
    }
    // Awaited so this plugin call resolves after the final index flush, not
    // merely after teardown was kicked off.
    if (cache.destroy) await cache.destroy();
    this.caches.delete(options.cacheId);
    this.cacheConfigs.delete(options.cacheId);
    this.cacheStorages.delete(options.cacheId);
    await this.unregisterSW(this.logs.get(options.cacheId) ?? silentLog);
    this.logs.delete(options.cacheId);
  }

  async get(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
  }): Promise<CachedMediaWire | null> {
    const cache = this.getCache(options.cacheId);
    const opts = options.options || {};
    const handle = cache.get(options.url, {
      strategy: mapStrategy(opts.strategy),
      ttl: opts.ttl,
      cacheKey: opts.cacheKey,
      ignoreServerHeaders: opts.ignoreServerHeaders,
      tags: opts.tags,
      headers: opts.headers,
      pinned: opts.pinned,
      retry: opts.retry,
      negativeCache: opts.negativeCache,
      resolveSignedUrl: opts.resolveSignedUrl,
      priority: opts.priority,
      // Change-detection re-render stamp on the entry (parity with the native
      // plugins' get()); the JS core writes it via applyRequestDefaultsToEntry.
      version: (opts as { version?: string }).version,
      // Slice get(): map Capacitor's byte `{fromBytes, toBytes}` onto the JS-core
      // RangeRequest `{fromBytes, toBytes}` (both half-open, end exclusive), or
      // pass a `{fromSeconds, toSeconds}` seconds window straight through (the JS core
      // resolves it against the moov, same as native).
      range: opts.range,
    });
    // Index this handle by `(cacheId, key)` so `cancelDownload` /
    // `setPriority` can find it. The JS core's `Handle` exposes
    // `.key` synchronously the moment the handle is created, mirroring
    // the native bindings' contract - no need to await resolution.
    this.trackHandle(options.cacheId, handle as HandleLike);
    const result = await handle;
    if (result == null) return null;
    // In non-SW mode the JS core materialises the cached bytes into a blob
    // URL on `handle.src`, while the entry's own `src` is whatever the storage
    // could name it (the cache key on the web, a `file://` URI when
    // file-backed). Prefer the handle's - it's the value an `<img>`/`<video>`
    // can consume directly - and track it so `release()` / `destroy()` can
    // revoke it (the handle itself never crosses the bridge).
    const handleSrc = handle.src;
    const unstampedHandleSrc =
      typeof handleSrc === 'string' && handleSrc.startsWith('blob:')
        ? handleSrc.split('#')[0]
        : null;
    const wireSrc =
      unstampedHandleSrc ??
      (result as { src?: string }).src ??
      (result as { uri?: string }).uri ??
      '';
    const wireKey =
      (result as { key?: string }).key ??
      (result as { metadata?: { key?: string } }).metadata?.key ??
      '';
    if (unstampedHandleSrc && wireKey) {
      this.trackBlobSrc(options.cacheId, wireKey, unstampedHandleSrc);
    }
    return {
      // The web `MediaCacheCore.get()` resolves to a JS-core `CachedMedia`
      // whose path field is `src`; older drafts used `uri`. Read both and
      // normalise so the wire format stays stable.
      src: wireSrc,
      fromCache: result.fromCache ?? false,
      // Natively this is `GetResult.sizeBytes`, which the C++ engine fills from
      // `entry->cachedBytes`. The JS core's entry spells the same quantity
      // `bytesReceived`, falling back to `size` for an entry that was stored in
      // one piece and so never counted progress - the mapping `JsBackend` uses
      // for React Native.
      //
      // Both arms of the chain this replaced looked for fields nothing here
      // has: `CachedMedia` has no `sizeBytes`, and `cachedBytes` is an *event*
      // payload field, not an entry one. So it always reached the `0`, and
      // every op asserting on a size got a confident zero. Some passed anyway
      // - `swr-stale-revalidate-304` compares two sizes for equality and
      // `0 === 0` holds - which is why this survived so long.
      sizeBytes: entryCachedBytes(result.metadata),
      key: wireKey,
    };
  }

  /**
   * Revoke every blob URL minted by `get()` for `key` (web-only effect -
   * see the interface doc in definitions.ts). No-op when nothing is
   * tracked, so cross-platform code can call it unconditionally.
   */
  async release(options: { cacheId: string; key: string }): Promise<void> {
    const byKey = this.blobSrcs.get(options.cacheId);
    const urls = byKey?.get(options.key);
    if (!urls) return;
    for (const url of urls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* best effort */
      }
    }
    byKey!.delete(options.key);
    if (byKey!.size === 0) this.blobSrcs.delete(options.cacheId);
  }

  private trackBlobSrc(cacheId: string, key: string, blobUrl: string): void {
    let byKey = this.blobSrcs.get(cacheId);
    if (!byKey) {
      byKey = new Map();
      this.blobSrcs.set(cacheId, byKey);
    }
    let urls = byKey.get(key);
    if (!urls) {
      urls = new Set();
      byKey.set(key, urls);
    }
    urls.add(blobUrl);
  }

  async has(options: { cacheId: string; key: string }): Promise<{ value: boolean }> {
    const cache = this.getCache(options.cacheId);
    const value = await cache.has(options.key);
    return { value };
  }

  async put(options: {
    cacheId: string;
    url: string | null;
    /** Base64-encoded payload - see definitions.ts for the wire-format
     *  rationale. Empty / missing strings are treated as zero-length
     *  payloads (matches the JS engine's "metadata-only" branch). */
    data: string;
    options?: PutOptions;
  }): Promise<{ key: string }> {
    const cache = this.getCache(options.cacheId);
    const opts = options.options ?? {};
    const bytes = base64ToBytes(options.data ?? '');

    // Pass straight through to the JS engine's `put()` which already
    // implements the cross-SDK contract (URL-less puts require
    // `cacheKey`, persists `requestDefaults`, etc.). We deliberately
    // forward ALL persistable PutOptions fields so the JS-engine
    // resolver sees the same shape as the native SDKs do.
    const key = await cache.put(options.url, bytes, {
      strategy: mapStrategy(opts.strategy),
      ttl: opts.ttl,
      cacheKey: opts.cacheKey,
      ignoreServerHeaders: opts.ignoreServerHeaders,
      tags: opts.tags,
      headers: opts.headers,
      pinned: opts.pinned,
      includeQueryString: opts.includeQueryString,
      retry: opts.retry,
      priority: opts.priority,
      // PutOptions-only persistable fields. The JS engine ignores
      // anything it doesn't recognise so passing them through is
      // forward-compatible - older `media-cache` builds simply skip
      // them.
      credentials: (opts as { credentials?: string }).credentials,
      naming: (opts as { naming?: string }).naming,
      filename: (opts as { filename?: string }).filename,
      version: (opts as { version?: string }).version,
    } as Parameters<typeof cache.put>[2]);
    return { key };
  }

  /**
   * File-install variant of [put]. Browsers have no concept of an
   * absolute on-disk file path that the cache could rename / copy from
   * (the File System Access API still requires user-granted handles
   * scoped to a single picker session - incompatible with the contract
   * the native plugins offer), so the web shim explicitly throws
   * instead of silently faking it. Callers should branch on platform
   * (Capacitor `getPlatform() !== 'web'`) before reaching for the
   * file-install dispatch - the binary / base64 `put` paths cover web.
   */
  async putFromPath(_options: {
    cacheId: string;
    url: string | null;
    srcPath: string;
    move: boolean;
    options?: PutOptions;
  }): Promise<{ key: string }> {
    throw new Error(
      "MediaCache.putFromPath is not available on web - pass the bytes " +
      "directly via ArrayBuffer / Uint8Array / base64 instead. (Browsers " +
      "have no real-FS path the cache can rename or copy from.)"
    );
  }

  async getEntry(options: { cacheId: string; key: string }): Promise<any> {
    const cache = this.getCache(options.cacheId);
    const entry = await cache.getEntry(options.key);
    if (!entry) return null;
    return toFacadeEntry(entry);
  }

  async getFailure(options: {
    cacheId: string;
    urlOrKey: string;
  }): Promise<{ record: FailureRecord | null }> {
    const cache = this.getCache(options.cacheId);
    // Wrapped rather than returned bare so the web fallback resolves the same
    // shape the native bridges have to use - a plain null is not a valid
    // Capacitor result.
    return { record: cache.getFailure(options.urlOrKey) };
  }

  async clearFailure(options: {
    cacheId: string;
    urlOrKey: string;
  }): Promise<{ cleared: boolean }> {
    const cache = this.getCache(options.cacheId);
    return { cleared: await cache.clearFailure(options.urlOrKey) };
  }

  async clearFailures(options: { cacheId: string }): Promise<{ count: number }> {
    const cache = this.getCache(options.cacheId);
    return { count: await cache.clearFailures() };
  }

  async invalidate(options: { cacheId: string; key: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.invalidate(options.key);
  }

  async invalidateMany(options: {
    cacheId: string;
    keys: string[];
  }): Promise<{ count: number }> {
    const cache = this.getCache(options.cacheId);
    const count = await cache.invalidateMany(options.keys);
    return { count };
  }

  async invalidateByTag(options: {
    cacheId: string;
    tag: string;
  }): Promise<{ count: number }> {
    const cache = this.getCache(options.cacheId);
    const count = await cache.invalidateByTag(options.tag);
    return { count };
  }

  async clear(options: { cacheId: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.clear();
  }

  // Pin / Unpin

  async pin(options: { cacheId: string; key: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    if (cache.pin) await cache.pin(options.key);
  }

  async unpin(options: { cacheId: string; key: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    if (cache.unpin) await cache.unpin(options.key);
  }

  // Stats / Metrics

  async getStats(options: { cacheId: string }): Promise<CacheStats> {
    const cache = this.getCache(options.cacheId);
    const s = await cache.stats();
    // Native reports one struct; the JS core splits it. `stats()` is the
    // on-disk totals only - the in-flight queue counts live on `getMetrics()`,
    // and `usagePercent` is not computed at all. Reading them off `stats()`
    // (as this did) silently pinned all three to the `?? 0` tail, so a web
    // caller polling for a busy queue waited forever on zeros.
    const m = cache.getMetrics();
    const { totalSizeBytes } = s;
    // The engine reports "no ceiling" as null; this facade reports it as 0,
    // which is also what the native plugins send for an unbounded cache.
    const maxSizeBytes = s.maxSizeBytes ?? 0;
    return {
      totalSizeBytes,
      maxSizeBytes,
      // The engine calls this `totalFiles`. The `s.entryCount` this used to try
      // first has never existed on a `CacheStats`.
      entryCount: s.totalFiles,
      // Matches EvictionManager::usagePercent() - a 0-100 scale, not 0-1.
      usagePercent: maxSizeBytes > 0 ? (totalSizeBytes / maxSizeBytes) * 100 : 0,
      activeDownloads: m.activeDownloads,
      queuedDownloads: m.queuedDownloads,
    };
  }

  async getMetrics(options: { cacheId: string }): Promise<CacheMetrics> {
    const cache = this.getCache(options.cacheId);
    // Every field below is required on the engine's `CacheMetrics`, so the
    // `?? 0` tails these reads used to carry could only ever hide a rename.
    const m = cache.getMetrics();
    return {
      totalRequests: m.totalRequests,
      cacheHits: m.cacheHits,
      cacheMisses: m.cacheMisses,
      hitRate: m.hitRate,
      totalBytesDownloaded: m.totalBytesDownloaded,
      totalBytesServedFromCache: m.totalBytesServedFromCache,
      bandwidthSaved: m.bandwidthSaved,
      bandwidthSavedPercent: m.bandwidthSavedPercent,
      avgCacheLatencyMs: m.avgCacheLatencyMs,
      avgNetworkLatencyMs: m.avgNetworkLatencyMs,
      totalErrors: m.totalErrors,
      totalRetries: m.totalRetries,
      failedDownloads: m.failedDownloads,
      activeDownloads: m.activeDownloads,
      queuedDownloads: m.queuedDownloads,
      completedDownloads: m.completedDownloads,
      suppressedRequests: m.suppressedRequests,
      activeFailures: m.activeFailures,
    };
  }

  async resetMetrics(options: { cacheId: string }): Promise<void> {
    // Guarded on a method the engine did not have until now, so this call did
    // nothing at all on web: counters carried across a reset, and the one op
    // that exercises it asserts `>=` so it could not notice.
    this.getCache(options.cacheId).resetMetrics();
  }

  // List / Sync / Chunks

  async listAll(options: { cacheId: string }): Promise<{ entries: CacheEntry[] }> {
    const cache = this.getCache(options.cacheId);
    const list = await cache.list();
    const entries: CacheEntry[] = (list ?? []).map((e: any) => toFacadeEntry(e));
    return { entries };
  }

  async listChunks(options: {
    cacheId: string;
    key: string;
  }): Promise<{ entries: CacheEntry[] }> {
    const cache = this.getCache(options.cacheId);
    if (cache.listChunks) {
      const chunks = await cache.listChunks(options.key);
      return { entries: (chunks ?? []).map((e: any) => toFacadeEntry(e)) };
    }
    return { entries: [] };
  }

  async setVideoEvictionMode(options: {
    cacheId: string;
    key: string;
    mode: VideoShape;
  }): Promise<{ value: boolean }> {
    const cache = this.getCache(options.cacheId);
    if (!cache.setVideoEvictionMode) return { value: false };
    return { value: !!(await cache.setVideoEvictionMode(options.key, options.mode)) };
  }

  async getTotalSize(options: {
    cacheId: string;
    key: string;
  }): Promise<{ size: number }> {
    // Check active stream handles first - they know the totalSize
    for (const [, state] of this.players) {
      if (state.cacheKey === options.key && state.handle) {
        const total = state.handle.totalSize;
        if (total && total > 0) return { size: total };
      }
    }
    const cache = this.getCache(options.cacheId);
    const entry = await cache.getEntry(options.key);
    return { size: entry?.totalBytes ?? entry?.size ?? 0 };
  }

  async sync(options: {
    cacheId: string;
    removeOrphans?: boolean;
  }): Promise<SyncResult> {
    const cache = this.getCache(options.cacheId);
    // Forwarded as given: omitted means "inherit the cache's own
    // sync.removeOrphanedFiles", which is not the same as false.
    const r = await cache.sync({ removeOrphans: options.removeOrphans });
    // The engine reports the two orphan sets as arrays of keys and this
    // facade reports counts, which is why the `.length`. `removedFiles` is
    // the engine's `removedOrphanedFiles`; the second fallback was for a
    // name it has never used.
    return {
      orphanedEntries: r.orphanedEntries.length,
      orphanedFiles: r.orphanedFiles.length,
      removedFiles: r.removedOrphanedFiles,
      repairedEntries: r.repairedEntries,
    };
  }

  // Downloads

  async enqueueDownload(options: {
    cacheId: string;
    key: string;
    url: string;
    fromBytes?: number;
    toBytes?: number;
    priority?: DownloadPriority;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    cache.get(options.url, {
      cacheKey: options.key,
      priority: options.priority,
    });
  }

  async cancelDownload(options: { cacheId: string; key: string }): Promise<void> {
    // Reach into the in-flight handle index and fire the JS core's
    // `Handle.cancel()`. The JS core's queue handler tears
    // down the underlying `fetch` (via AbortController) and emits a
    // terminal `downloadCancelled` event, mirroring the native
    // plugins' behaviour byte-for-byte.
    const map = this.liveHandles.get(options.cacheId);
    const handle = map?.get(options.key);
    if (handle) handle.cancel();
  }

  async cancelAllDownloads(options: { cacheId: string }): Promise<void> {
    const map = this.liveHandles.get(options.cacheId);
    if (!map) return;
    // Drain a snapshot - `cancel()` removes from the map via the
    // settle hook, which would invalidate iteration mid-loop.
    for (const handle of [...map.values()]) {
      try { handle.cancel(); } catch { /* swallow */ }
    }
  }

  async setPriority(options: {
    cacheId: string;
    key: string;
    priority: number;
  }): Promise<void> {
    // The JS core's queue-backed download manager DOES expose
    // `handle.setPriority(...)`; just forward through the in-flight
    // index. No-op when the key isn't currently downloading (engine
    // guard), matching the iOS/Android Capacitor plugins.
    const handle = this.liveHandles.get(options.cacheId)?.get(options.key);
    handle?.setPriority?.(intToPriority(options.priority));
  }

  async resolveCacheKey(options: {
    cacheId: string;
    url: string;
    cacheKey?: string;
    includeQueryString?: boolean;
  }): Promise<{ key: string }> {
    // Delegate to the JS core's resolver so we get the *exact* same
    // key the native plugins would compute (explicit-cacheKey wins,
    // then `includeQueryString` precedence: per-call > cache default
    // > true, query params sorted for stability, URL fragments
    // stripped, etc.). Falling back to `cacheKey ?? url` would
    // diverge from the iOS/Android Capacitor plugins, breaking
    // per-key listener filtering when the URL has a query string.
    // The cache's own default comes from the config it was created with. It
    // used to be read off the cache instance, which does not carry the field -
    // a double cast made that type-check, so the resolver saw `undefined` and
    // fell through to its own `true`, and a cache created with
    // `includeQueryString: false` reported keys the engine had not stored
    // under. That is exactly the divergence the comment above warns about.
    this.getCache(options.cacheId);
    const config = this.cacheConfigs.get(options.cacheId);
    const { resolveCacheKey } = await import('media-cache');
    return {
      key: resolveCacheKey(
        options.url,
        {
          cacheKey: options.cacheKey,
          includeQueryString: options.includeQueryString,
        },
        config,
      ),
    };
  }

  /**
   * Track an in-flight handle so `cancelDownload` / `setPriority` /
   * `cancelAllDownloads` can find it. Cleanup is hooked onto the
   * handle's own settle path so completed downloads don't pin
   * references - the same lifecycle the React Native `Handle.ts`
   * uses for its lifecycle event listeners.
   */
  private trackHandle(cacheId: string, handle: HandleLike): void {
    // The JS core's `Handle` exposes `.key` synchronously
    // from the moment it's created.
    const key = handle.key;
    if (!key) {
      // Older `media-cache` builds don't surface `key` synchronously.
      // Skip tracking - `cancelDownload` won't find it, but the cache
      // operation still works for callers who only need the awaited
      // result.
      return;
    }
    let map = this.liveHandles.get(cacheId);
    if (!map) {
      map = new Map();
      this.liveHandles.set(cacheId, map);
    }
    map.set(key, handle);

    const cleanup = () => {
      const m = this.liveHandles.get(cacheId);
      if (m?.get(key) === handle) m.delete(key);
    };
    handle.then(cleanup, cleanup);
  }

  // Sweep / Activity

  async markActive(_options: { cacheId: string }): Promise<void> {
    // Visibility API handles this on web
  }

  async flushIndex(options: { cacheId: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.flushIndex();
  }

  async checkStoragePressure(_options: {
    cacheId: string;
    deviceFreeBytes?: number;
    signalled?: boolean;
  }): Promise<{ evictedBytes: number }> {
    // Storage pressure is native-only: browsers already treat origin storage
    // as best-effort/evictable, and there is no reliable device-free-space
    // signal. Resolve as a no-op so shared cross-platform code can call it
    // unconditionally.
    return { evictedBytes: 0 };
  }

  async runProactiveSweep(_options: { cacheId: string }): Promise<{ evicted: number }> {
    return { evicted: 0 };
  }

  async runIdleSweep(_options: { cacheId: string }): Promise<{ evicted: number }> {
    return { evicted: 0 };
  }

  async runBackgroundSweep(_options: { cacheId: string }): Promise<{ evicted: number }> {
    return { evicted: 0 };
  }

  // Events

  async on(options: {
    cacheId: string;
    eventType: EventType;
  }): Promise<{ listenerId: string }> {
    const cache = this.getCache(options.cacheId);
    const listenerId = this.genId('listener');

    if (cache.on) {
      let byType = this.sharedSubs.get(options.cacheId);
      if (!byType) {
        byType = new Map();
        this.sharedSubs.set(options.cacheId, byType);
      }

      // Already broadcasting this type for this cache: take a reference and
      // subscribe nothing. No race to lose - unlike the native plugins, this
      // all happens on one thread.
      const existing = byType.get(options.eventType);
      if (existing) {
        existing.refCount += 1;
      } else {
        const cancel = cache.on(options.eventType, (event: any) => {
          const payload: Record<string, unknown> = {
            cacheId: options.cacheId,
            type: options.eventType,
            key: event.key ?? '',
            sizeBytes: event.sizeBytes ?? event.size ?? 0,
            percent: event.percent ?? 0,
            // Propagate progress fields so the JS-side `Handle`'s
            // throttler can byte-delta gate without round-tripping
            // through native. Mirrors the iOS/Android Capacitor plugin
            // event payloads (which now include the same fields).
            bytesReceived: event.bytesReceived ?? 0,
            totalBytes: event.totalBytes ?? 0,
          };
          // Negative-cache payload, carried the way the iOS and Android
          // plugins carry it: each field present only when it has something to
          // say, never padded to a default, since a padded `httpStatus` reads
          // as HTTP 0 and a padded `suppressUntil` as the epoch. Without this
          // the web plugin declared all four on `CacheEvent` and sent none.
          if (event.reason != null) payload.reason = event.reason;
          if (typeof event.httpStatus === 'number') {
            payload.httpStatus = event.httpStatus;
          }
          if (typeof event.consecutiveFailures === 'number') {
            payload.consecutiveFailures = event.consecutiveFailures;
          }
          if (typeof event.suppressUntil === 'number') {
            payload.suppressUntil = event.suppressUntil;
          }
          this.notifyListeners('MediaCacheEvent', payload);
        });
        byType.set(options.eventType, { cancel, refCount: 1 });
      }

      this.listenerTypes.set(listenerId, {
        cacheId: options.cacheId,
        eventType: options.eventType,
      });
      this.listenerCaches.set(listenerId, options.cacheId);
    }

    return { listenerId };
  }

  async removeCacheListener(options: {
    cacheId: string;
    listenerId: string;
  }): Promise<void> {
    this.releaseListener(options.listenerId);
  }

  /**
   * Drop one reference to a shared subscription, cancelling the underlying
   * `cache.on(...)` only once nothing else holds it.
   */
  private releaseListener(listenerId: string): void {
    const owned = this.listenerTypes.get(listenerId);
    this.listenerTypes.delete(listenerId);
    this.listenerCaches.delete(listenerId);
    if (!owned) return;

    const byType = this.sharedSubs.get(owned.cacheId);
    const sub = byType?.get(owned.eventType);
    if (!sub) return;

    sub.refCount -= 1;
    if (sub.refCount > 0) return;

    sub.cancel();
    byType!.delete(owned.eventType);
    if (byType!.size === 0) this.sharedSubs.delete(owned.cacheId);
  }

  /**
   * Subscription-driven producer cadence (design §10) - web wiring.
   *
   * On native the Capacitor plugin forwards this to the C ABI
   * `mc_set_progress_cadence`; on web there is no ABI, so we register the
   * resolved interval directly on the JS core's event emitter. The core's
   * download producer resolves its emit interval as
   * `min(configDefault, emitter.minProgressInterval(type, key))`, so pushing
   * a finer `intervalMs` here makes the *source* emit faster (and relaxes
   * when the finest observer leaves) - real producer parity with native, not
   * just a per-subscriber consumer throttle.
   *
   * `kind`: `0` = downloadProgress, `1` = cacheProgress. `key`: a cache key,
   * or `"*"` for the global (keyless) floor across all keys - mapped to the
   * emitter's `null` global bucket. `minBytes` is ignored on web: the JS
   * cadence registry gates purely on time (`everyMs`); byte-delta filtering
   * stays a per-subscriber concern applied by the `Handle` throttle.
   */
  async setProgressCadence(options: {
    cacheId: string;
    kind: number;
    key: string;
    intervalMs: number;
    minBytes: number;
  }): Promise<void> {
    const cache = this.caches.get(options.cacheId);
    // Racey teardown / unknown cache: nothing to retune. Swallow rather than
    // throw - the aggregator fires this fire-and-forget on subscribe churn.
    //
    // The cadence registry lives on the engine's emitter, which is not part of
    // its public surface - hence reaching past it here. Narrowed to the one
    // method actually called, so if it moves this stops compiling instead of
    // quietly resolving to undefined.
    const emitter = (cache as ProgressCadenceEngine | undefined)?._emitter;
    if (!emitter || typeof emitter.registerProgressCadence !== 'function') return;
    if (!(options.intervalMs > 0)) return;

    const type = progressKindToEventType(options.kind);
    if (!type) return;
    // `"*"` is the aggregator's global-floor sentinel → the emitter's keyless
    // (null) bucket, which applies to every key lacking a per-key override.
    const emitterKey = options.key === '*' ? null : options.key;

    let byKey = this.cadenceDisposers.get(options.cacheId);
    if (!byKey) {
      byKey = new Map();
      this.cadenceDisposers.set(options.cacheId, byKey);
    }
    const slot = `${options.kind}:${options.key}`;
    // Replace: the aggregator only re-pushes when the resolved value moved, so
    // drop the previous registration before installing the new one - otherwise
    // the stale (coarser/finer) entry would linger in the emitter's multiset.
    byKey.get(slot)?.();
    const off = emitter.registerProgressCadence(type, emitterKey, options.intervalMs);
    byKey.set(slot, off);
  }

  /** Remove a cadence override set via {@link setProgressCadence}; relaxes the producer to its default. */
  async clearProgressCadence(options: {
    cacheId: string;
    kind: number;
    key: string;
  }): Promise<void> {
    const byKey = this.cadenceDisposers.get(options.cacheId);
    if (!byKey) return;
    const slot = `${options.kind}:${options.key}`;
    const off = byKey.get(slot);
    if (off) {
      off();
      byKey.delete(slot);
    }
    if (byKey.size === 0) this.cadenceDisposers.delete(options.cacheId);
  }

  // Streaming

  async createStreamingSession(options: {
    cacheId: string;
    key: string;
    url: string;
    options?: StreamingSessionOptions;
  }): Promise<StreamingSessionResult> {
    const cache = this.getCache(options.cacheId);
    const opts = options.options ?? {};
    // The web core has no `cache.createStreamingSession` - the session-oriented
    // API is `cache.stream()`, whose handle exposes the underlying
    // `StreamingSession` (`.session`) plus teardown (`.cancel`). Route through it
    // and forward the FULL option bundle (ttl/tags/headers/priority/retry/pinned/
    // strategy PLUS downloadMode/prefetchBytes/prefetchSeconds/fetchAheadSeconds/
    // videoStorageMode/videoEvictionMode/chunkSizeBytes), sharing the web `StreamOptions`
    // field names/units - previously only `downloadMode` was forwarded (and to a
    // method that didn't exist, so the session was a no-op undefined).
    const handle = cache.stream(options.url, {
      ...opts,
      cacheKey: options.key,
    });
    // Adapt the handle to the session-op contract the plugin drives
    // (requestRange / requestForTime / playerIdle / destroy). Web is warm-only,
    // so `playerIdle` is a no-op and `destroy` maps to full handle teardown.
    const session = handle
      ? {
          requestRange: (fromBytes: number, toBytes: number) =>
            handle.session?.requestRange(fromBytes, toBytes),
          requestForTime: (timeMs: number, prefetchMs?: number) =>
            handle.session?.requestForTime(timeMs, prefetchMs),
          playerIdle: () => {
            /* no player-idle concept on the web warm path */
          },
          destroy: () => handle.cancel(),
        }
      : undefined;
    const sessionId = this.genId('session');
    this.sessions.set(sessionId, session);
    return { sessionId };
  }

  async prefetchStream(options: {
    cacheId: string;
    url: string;
    options?: StreamingSessionOptions;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    // Canonical verb on the JS core: register + warm the head + release. The
    // cache key comes from `options.cacheKey` (falling back to the URL).
    await cache.prefetchStream(options.url, options.options ?? {});
  }

  async destroyStreamingSession(options: {
    cacheId: string;
    sessionId: string;
  }): Promise<void> {
    const session = this.sessions.get(options.sessionId);
    if (session?.destroy) session.destroy();
    this.sessions.delete(options.sessionId);
  }

  async requestRange(options: {
    cacheId: string;
    sessionId: string;
    fromBytes: number;
    toBytes: number;
  }): Promise<void> {
    const session = this.sessions.get(options.sessionId);
    if (session?.requestRange) session.requestRange(options.fromBytes, options.toBytes);
  }

  async sessionPlayerIdle(options: {
    cacheId: string;
    sessionId: string;
  }): Promise<void> {
    const session = this.sessions.get(options.sessionId);
    if (session?.playerIdle) session.playerIdle();
  }

  async getBufferedRanges(options: {
    cacheId: string;
    key: string;
  }): Promise<{ ranges: ByteRange[] }> {
    // A live handle first: it is driving the fetches, so its view is the
    // freshest. Only when it reports nothing do we fall back - a handle that
    // has just been attached has no coverage yet, while the manifest may.
    for (const [, state] of this.players) {
      if (state.cacheKey === options.key && state.handle) {
        const ranges = await state.handle.getBufferedRanges();
        if (ranges && ranges.length > 0) return { ranges };
      }
    }
    // The cache reads coverage off the range manifest, which is what answers
    // for a key with no player attached - after `prefetchStream()`, or on a
    // fresh page load. This used to be guarded by `if (cache.getBufferedRanges)`
    // against a method the JS core did not have, so it always fell through to
    // the empty array below and every prefetch op read "no ranges cached".
    const cache = this.getCache(options.cacheId);
    return { ranges: (await cache.getBufferedRanges(options.key)) ?? [] };
  }

  // ── Inline player API ────────────────────────────────────────────

  async createPlayer(options: {
    cacheId: string;
    url: string;
    mimeType?: string;
    playbackMode?: 'stream' | 'download';
    localSrc?: string;
    options?: StreamingSessionOptions;
    muted?: boolean;
    loop?: boolean;
    volume?: number;
    rate?: number;
  }): Promise<{ playerId: string; cacheKey: string }> {
    // `getCache` rather than a raw map read, so an unknown cacheId fails with
    // the same "call create() first" error as every other method instead of a
    // `Cannot read properties of undefined` from the `stream()` call below.
    const cacheInstance = this.getCache(options.cacheId);
    // Explicit `options.cacheKey` becomes the storage/composite identity (parity
    // with the native plugins' resolved key); omitted → the URL is the key. Used
    // for player tracking, progress event keying, and the return value.
    const explicitCacheKey = options.options?.cacheKey;
    const cacheKey = explicitCacheKey || options.url;
    const playerId = this.genId('player');

    // Create + style the element ourselves (cache.stream() is element-agnostic;
    // the caller owns the <video>). `height: auto` lets it collapse to its
    // intrinsic aspect ratio inside any container.
    const video = document.createElement('video');
    video.style.width = '100%';
    video.style.height = 'auto';
    video.style.maxHeight = '100%';
    video.style.display = 'block';
    video.style.objectFit = 'contain';
    video.style.backgroundColor = '#000';
    video.setAttribute('playsinline', '');
    video.controls = true;

    // Apply playback props before any play() so `muted` is in place for
    // autoplay policies. Unset fields keep the element defaults.
    if (options.muted != null) video.muted = options.muted;
    if (options.loop != null) video.loop = options.loop;
    if (options.volume != null) video.volume = Math.max(0, Math.min(1, options.volume));
    if (options.rate != null) video.playbackRate = options.rate;

    // Download-then-play (simple tier): the caller already ran get() and passes
    // the finished local blob/object URL. There is no native overlay on web, so
    // play it directly off the element with no cache stream handle.
    if (options.playbackMode === 'download') {
      const src = options.localSrc ?? options.url;
      const emit = () => {
        this.notifyListeners('videoPlaybackEvent', {
          playerId,
          currentTime: video.currentTime || 0,
          duration: isFinite(video.duration) ? video.duration : 0,
          isPlaying: !video.paused && !video.ended,
          cacheKey,
        });
      };
      video.addEventListener('loadedmetadata', emit);
      video.addEventListener('timeupdate', emit);
      video.addEventListener('play', emit);
      video.addEventListener('pause', emit);
      video.addEventListener('ended', emit);
      video.addEventListener('error', () => {
        this.notifyListeners('videoPlaybackEvent', {
          playerId,
          error: 'Video playback error',
          cacheKey,
        });
      });
      video.src = src;

      this.players.set(playerId, { video, handle: undefined, cacheKey });

      const dlEl =
        document.querySelector(`media-cache-player[cache-id="${options.cacheId}"]`) ??
        document.querySelector('media-cache-player');
      if (dlEl) dlEl.appendChild(video);

      return { playerId, cacheKey };
    }

    // Adaptive streaming (HLS/DASH): route through hls.js / dash.js with cache
    // interception instead of the progressive MSE/SW path. Format comes from the
    // explicit `format` streaming option (mirrors native's `stream-options`) or
    // is sniffed from the URL extension. The adaptive handle mirrors the same
    // control/event surface, so player play/pause/seek/destroy work unchanged.
    //
    // `media-cache` is a peerDependency resolved by the consuming app, so this
    // plugin can't type-bind to a specific core version's `video` subpath at
    // build time - the dynamically imported module is typed loosely here (the
    // same way the cache instance is handled throughout this file). Older cores
    // that predate `createAdaptiveStream` simply skip the adaptive branch.
    const videoMod = (await import('media-cache/video')) as unknown as {
      detectAdaptiveFormat?: (url: string) => 'hls' | 'dash' | null;
    };
    const adaptiveFormat =
      options.options?.format ??
      videoMod.detectAdaptiveFormat?.(options.url) ??
      undefined;

    // The format is still worth knowing, for one reason: the two lanes key
    // their cache entries differently. An adaptive source is a *composite* -
    // manifest plus renditions plus segments - and passing no key leaves the
    // member store deriving the parent from the manifest URL, which is the
    // established grouping. An explicit key overrides that to group several
    // manifest URLs under one entry. Progressive video has no members, so it
    // keys on the URL when the caller named nothing.
    //
    // What the format is NOT used for any more is choosing a player.
    // `cache.stream()` does that itself, off exactly this sniff plus the
    // explicit `format` option, and returns a `StreamHandle` either way. This
    // method used to make the choice here and call `createAdaptiveStream()`
    // directly, which cost the adaptive lane three things: whatever only
    // `stream()` does with the option bundle (`prefetchSeconds` warming,
    // config-aware key resolution), any way to pass the player library through
    // - so HLS and DASH could not play on web at all - and a `cacheProgress`
    // subscription, so adaptive playback reported no cache progress whatsoever
    // while the native players reported it fine.
    const streamCacheKey = adaptiveFormat ? explicitCacheKey : cacheKey;

    // Spread the full streaming option bundle (ttl/tags/headers/priority/
    // retry/pinned/strategy/downloadMode/prefetchBytes/prefetchSeconds/
    // fetchAheadSeconds/videoStorageMode/videoEvictionMode/chunkSizeBytes) so the streamed
    // entry is a first-class cache entry; the explicit fields below take
    // precedence. The web core's `stream()` honours the full surface with the
    // same field names/units.
    const adaptiveLibs = getAdaptiveLibs();
    const handle = cacheInstance.stream(options.url, {
      ...(options.options ?? {}),
      cacheKey: streamCacheKey,
      mimeType: options.mimeType,
      ...(adaptiveFormat ? { format: adaptiveFormat } : {}),
      // Ignored on the progressive path, so they cost nothing when the source
      // turns out not to be a manifest.
      ...(adaptiveLibs.hls ? { hlsLib: adaptiveLibs.hls } : {}),
      ...(adaptiveLibs.dash ? { dashLib: adaptiveLibs.dash } : {}),
    });

    // Bridge stream-handle events → Capacitor event bus.
    const onPlayback = (evt: any) => {
      this.notifyListeners('videoPlaybackEvent', {
        playerId,
        currentTime: evt.currentTime,
        duration: evt.duration,
        isPlaying: evt.isPlaying,
        cacheKey,
      });
    };
    handle.on('timeupdate', onPlayback);
    handle.on('playing', onPlayback);
    handle.on('pause', onPlayback);
    handle.on('ended', onPlayback);
    handle.on('error', (evt: any) => {
      this.notifyListeners('videoPlaybackEvent', {
        playerId,
        error: evt.error?.message ?? 'Unknown error',
        cacheKey,
      });
    });
    handle.on('cacheProgress', (evt: any) => {
      this.notifyListeners('videoCacheProgress', {
        playerId,
        cachedBytes: evt.cachedBytes,
        totalSize: evt.totalSize,
        percent: evt.percent,
        ranges: evt.ranges,
        cacheKey,
      });
    });

    // Bind the feed to the element (MSE feed, or `<video src>` on SW/native).
    await handle.attach(video);

    this.players.set(playerId, { video, handle, cacheKey });

    // Attach to the <media-cache-player> web component if one exists.
    const el =
      document.querySelector(`media-cache-player[cache-id="${options.cacheId}"]`) ??
      document.querySelector('media-cache-player');
    if (el) el.appendChild(video);

    return { playerId, cacheKey };
  }

  async updatePlayerBounds(_options: {
    playerId: string;
    x: number; y: number; width: number; height: number;
  }): Promise<void> {
    // On web, bounds are handled by CSS flow - no action needed
  }

  async playerPlay(options: { playerId: string }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (!state) return;
    if (state.handle) {
      await state.handle.play();
    } else {
      await state.video.play();
    }
  }

  async playerPause(options: { playerId: string }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (!state) return;
    if (state.handle) {
      state.handle.pause();
    } else {
      state.video.pause();
    }
  }

  async playerSeek(options: { playerId: string; positionMs: number }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (!state) return;
    if (state.handle) {
      state.handle.seek(options.positionMs);
    } else {
      state.video.currentTime = options.positionMs / 1000;
    }
  }

  async playerSetFullscreen(options: { playerId: string; fullscreen: boolean }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (!state) return;
    if (options.fullscreen) {
      state.video.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  async playerSetMuted(options: { playerId: string; muted: boolean }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (state) state.video.muted = options.muted;
  }

  async playerSetVolume(options: { playerId: string; volume: number }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (state) state.video.volume = Math.max(0, Math.min(1, options.volume));
  }

  async playerSetRate(options: { playerId: string; rate: number }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (state) state.video.playbackRate = options.rate > 0 ? options.rate : 1;
  }

  async playerSetLoop(options: { playerId: string; loop: boolean }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (state) state.video.loop = options.loop;
  }

  async destroyPlayer(options: { playerId: string }): Promise<void> {
    const state = this.players.get(options.playerId);
    if (!state) return;
    if (state.handle) {
      state.handle.cancel();
    } else {
      state.video.pause();
      state.video.removeAttribute('src');
      state.video.load();
    }
    state.video.remove();
    this.players.delete(options.playerId);
  }

  async setPlayerTouchEnabled(_options: { playerId: string; enabled: boolean }): Promise<void> {
    // On web, touch events work naturally - no action needed
  }

  // ── Composite members (Layer-2; delegates to JS-core composite) ───────

  async compositeWriteMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
    data: string;
    ttlSec?: number;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    const bytes = base64ToBytes(options.data ?? '');
    const members = cache.composite(options.parentKey).members();
    await members.write(
      options.memberId,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      options.ttlSec != null && options.ttlSec >= 0 ? { ttl: options.ttlSec } : undefined,
    );
  }

  async compositeReadMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
  }): Promise<{ data: string | null }> {
    const cache = this.getCache(options.cacheId);
    const buf: ArrayBuffer | null = await cache
      .composite(options.parentKey)
      .members()
      .read(options.memberId);
    return { data: buf ? arrayBufferToBase64(buf) : null };
  }

  async compositeHasMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
  }): Promise<{ value: boolean }> {
    const cache = this.getCache(options.cacheId);
    const value: boolean = await cache
      .composite(options.parentKey)
      .members()
      .has(options.memberId);
    return { value };
  }

  async compositeListMembers(options: {
    cacheId: string;
    parentKey: string;
  }): Promise<{ members: import('./definitions').CompositeMemberInfo[] }> {
    const cache = this.getCache(options.cacheId);
    const list: Array<{ id: string; size?: number; length?: number; offset?: number; present: boolean }> =
      await cache.composite(options.parentKey).members().list();
    // The web JS-core member listing surfaces `{id, size, present}` (offset is
    // an internal RangeStore detail there); the cross-platform wire shape wants
    // `{id, offset, length, present}`. Map size→length, offset→0 on web.
    return {
      members: (list ?? []).map((m) => ({
        id: m.id,
        offset: m.offset ?? 0,
        length: m.length ?? m.size ?? 0,
        present: m.present,
      })),
    };
  }

  async compositeEvictMember(options: {
    cacheId: string;
    parentKey: string;
    memberId: string;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.composite(options.parentKey).members().evict(options.memberId);
  }

  // ── Composite Layer-1 offset chunks (delegates to JS-core composite) ───

  async compositeWriteChunk(options: {
    cacheId: string;
    key: string;
    offset: number;
    data: string;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    const bytes = base64ToBytes(options.data ?? '');
    await cache
      .composite(options.key)
      .writeChunk(
        options.offset,
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      );
  }

  async compositeReadChunk(options: {
    cacheId: string;
    key: string;
    offset: number;
    length: number;
  }): Promise<{ data: string | null }> {
    const cache = this.getCache(options.cacheId);
    const buf: ArrayBuffer | null = await cache
      .composite(options.key)
      .readChunk(options.offset, options.length);
    return { data: buf ? arrayBufferToBase64(buf) : null };
  }

  async compositeGetRanges(options: {
    cacheId: string;
    key: string;
  }): Promise<{ ranges: ByteRange[] }> {
    const cache = this.getCache(options.cacheId);
    // The engine's coverage shape is this facade's `ByteRange` verbatim now,
    // so there is nothing to remap.
    return { ranges: (await cache.composite(options.key).ranges()) ?? [] };
  }

  async compositeEvictChunk(options: {
    cacheId: string;
    key: string;
    offset: number;
    length: number;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.composite(options.key).evictChunk(options.offset, options.length);
  }

  // ── VideoMemberStore (per-video control-plane; JS-core delegation) ─────
  //
  // The per-video member store is the native players' control-plane (AVPlayer /
  // ExoPlayer feed through it). On web there is no native player, but the JS
  // core ships the *same* `VideoMemberStore` (it backs the hls.js / dash.js /
  // Shaka adapters), so we materialise a real instance here for true web↔native
  // parity - the bytes-cross-the-bridge concern is moot on web (everything is
  // already in-process). Signed-URL resolution inherits the cache-level
  // resolver passed to `create()`.

  private getVideoStore(storeId: string): any {
    const entry = this.videoStores.get(storeId);
    if (!entry) throw new Error(`VideoMemberStore not found: ${storeId}`);
    return entry.store;
  }

  private static memberRange(
    fromBytes?: number,
    toBytes?: number,
  ): { fromBytes: number; toBytes?: number } | undefined {
    if (fromBytes == null || fromBytes < 0) return undefined;
    return toBytes != null && toBytes > fromBytes
      ? { fromBytes: fromBytes, toBytes: toBytes }
      : { fromBytes: fromBytes };
  }

  async createVideoMemberStore(options: {
    cacheId: string;
    config?: import('./definitions').VideoMemberStoreConfig;
  }): Promise<{ storeId: string }> {
    const cache = this.getCache(options.cacheId);
    const { VideoMemberStore } = await import('media-cache');
    const cfg = options.config ?? {};
    const store = new VideoMemberStore({
      cache,
      format: cfg.format === 'hls' || cfg.format === 'dash' ? cfg.format : undefined,
      options: {
        strategy: mapStrategy(cfg.strategy) as any,
        headers: cfg.headers,
        includeQueryString: cfg.includeQueryString,
        cacheKey: cfg.cacheKey,
        manifestTtl: cfg.manifestTtl,
        segmentTtl: cfg.segmentTtl,
        keyTtl: cfg.keyTtl,
        videoEvictionMode: cfg.videoEvictionMode,
        chunkSizeBytes: cfg.chunkSizeBytes,
        // Parent-entry request defaults - the JS-core applies these to the
        // parent composite entry via its `onParent` hook (full inheritance).
        ttl: cfg.ttl,
        tags: cfg.tags,
        pinned: cfg.pinned,
        priority: cfg.priority as any,
        credentials: cfg.credentials,
        version: cfg.version,
        ignoreServerHeaders: cfg.ignoreServerHeaders,
        retry: cfg.retry as any,
      },
    });
    const storeId = this.genId('vms');
    this.videoStores.set(storeId, { cacheId: options.cacheId, store });
    return { storeId };
  }

  async destroyVideoMemberStore(options: { cacheId: string; storeId: string }): Promise<void> {
    // No native handle to release - the store is GC'd once dropped.
    this.videoStores.delete(options.storeId);
  }

  async videoMemberNote(options: {
    cacheId: string;
    storeId: string;
    url: string;
    isManifest?: boolean;
  }): Promise<void> {
    this.getVideoStore(options.storeId).note(options.url, options.isManifest ?? false);
  }

  async videoMemberParentKey(options: {
    cacheId: string;
    storeId: string;
  }): Promise<{ parentKey: string }> {
    return { parentKey: this.getVideoStore(options.storeId).parentKey ?? '' };
  }

  async videoMemberId(options: {
    cacheId: string;
    storeId: string;
    url: string;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<{ memberId: string }> {
    const range = MediaCacheWeb.memberRange(options.fromBytes, options.toBytes);
    return { memberId: this.getVideoStore(options.storeId).memberId(options.url, range) };
  }

  async videoMemberRead(options: {
    cacheId: string;
    storeId: string;
    url: string;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<{ data: string | null }> {
    const range = MediaCacheWeb.memberRange(options.fromBytes, options.toBytes);
    const buf: ArrayBuffer | null = await this.getVideoStore(options.storeId).read(options.url, range);
    return { data: buf ? arrayBufferToBase64(buf) : null };
  }

  async videoMemberWrite(options: {
    cacheId: string;
    storeId: string;
    url: string;
    data: string;
    kind?: import('./definitions').MemberKind;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<void> {
    const range = MediaCacheWeb.memberRange(options.fromBytes, options.toBytes);
    const bytes = base64ToBytes(options.data ?? '');
    await this.getVideoStore(options.storeId).write(
      options.url,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      options.kind ?? 'segment',
      range,
    );
  }

  async videoMemberFetchThrough(options: {
    cacheId: string;
    storeId: string;
    url: string;
    kind?: import('./definitions').MemberKind;
    fromBytes?: number;
    toBytes?: number;
  }): Promise<{ data: string }> {
    const range = MediaCacheWeb.memberRange(options.fromBytes, options.toBytes);
    const buf: ArrayBuffer = await this.getVideoStore(options.storeId).fetchThrough(
      options.url,
      options.kind ?? 'segment',
      { range },
    );
    return { data: arrayBufferToBase64(buf) };
  }

  async videoMemberSignUrl(options: {
    cacheId: string;
    storeId: string;
    url: string;
    forceRefresh?: boolean;
  }): Promise<{ url: string }> {
    const url: string = await this.getVideoStore(options.storeId).signUrl(
      options.url,
      options.forceRefresh ?? false,
    );
    return { url };
  }

  async videoMemberInvalidateSignedUrl(options: {
    cacheId: string;
    storeId: string;
    url: string;
  }): Promise<void> {
    this.getVideoStore(options.storeId).invalidateSignedUrl(options.url);
  }

  async warmVideoSection(options: {
    cacheId: string;
    url: string;
    storeId?: string;
    fromSeconds?: number;
    toSeconds?: number;
    bitrate?: string;
    format?: 'hls' | 'dash';
  }): Promise<{ membersWarmed: number; membersFailed: number }> {
    const cache = this.getCache(options.cacheId);
    const { url } = options;
    if (!url) throw new Error('warmVideoSection: `url` is required.');
    const hasWindow =
      typeof options.fromSeconds === 'number' &&
      typeof options.toSeconds === 'number' &&
      options.toSeconds > options.fromSeconds;

    // Canonical verb on the JS core (member store implicit): it parses the
    // manifest, picks the `bitrate` rendition, windows the segments, and returns
    // the member tallies directly.
    const res = await cache.warmVideoSection(url, {
      bitrate: options.bitrate ?? 'highest',
      format: options.format,
      ...(hasWindow ? { fromSeconds: options.fromSeconds, toSeconds: options.toSeconds } : {}),
    });
    return { membersWarmed: res.membersWarmed, membersFailed: res.membersFailed };
  }

  private getCache(cacheId: string): MediaCacheEngine {
    const cache = this.caches.get(cacheId);
    if (!cache) throw new Error(`Cache ${cacheId} not found. Call create() first.`);
    return cache;
  }

  private cleanupListenersForCache(cacheId: string): void {
    // Snapshot first: `releaseListener` mutates the map being walked.
    const owned = [...this.listenerCaches.entries()]
      .filter(([, cid]) => cid === cacheId)
      .map(([lid]) => lid);
    for (const lid of owned) this.releaseListener(lid);
    // Belt and braces for a cache being torn down: anything still subscribed
    // here is a reference nobody returned, and the cache is going away.
    const byType = this.sharedSubs.get(cacheId);
    if (byType) {
      for (const sub of byType.values()) sub.cancel();
      this.sharedSubs.delete(cacheId);
    }
  }
}

/**
 * Decode a base64 string back to a `Uint8Array`. Counterpart to the
 * `bytesToBase64` helper in `index.ts` - the JS proxy serialises bytes
 * before crossing the bridge, the web shim decodes them back here.
 *
 * Tolerates the empty-string "metadata-only" payload some test fixtures
 * pass through (returns a zero-length array).
 */
function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  // See `bytesToBase64` in index.ts for the Node-vs-browser rationale.
  const g = globalThis as { Buffer?: { from(s: string, enc: string): Uint8Array } };
  if (typeof g.Buffer !== 'undefined') {
    return new Uint8Array(g.Buffer.from(b64, 'base64'));
  }
  const binary = (globalThis as { atob(s: string): string }).atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Encode an `ArrayBuffer` as base64 for the bridge - counterpart to
 * [base64ToBytes]. Mirrors `bytesToBase64` in index.ts (Node `Buffer` fast
 * path, chunked `fromCharCode` fallback to dodge the call-stack trap).
 */
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const g = globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } };
  if (typeof g.Buffer !== 'undefined') {
    return g.Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunk) as unknown as number[],
    );
  }
  return (globalThis as { btoa(s: string): string }).btoa(binary);
}

function mapStrategy(
  s?: string,
): CacheStrategy | undefined {
  if (!s) return undefined;
  const map: Record<string, CacheStrategy> = {
    'cache-first': 'cache-first',
    'network-first': 'network-first',
    'stale-while-revalidate': 'stale-while-revalidate',
    'cache-only': 'cache-only',
    'network-only': 'network-only',
  };
  return map[s] ?? (s as CacheStrategy);
}
