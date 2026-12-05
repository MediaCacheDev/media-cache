/**
 * The iOS / Android engine: the MediaCacheKit and media-cache-android SDKs,
 * reached over the Capacitor plugin bridge.
 *
 * The plugin keeps its caches in a map keyed by `"cache-N"`; that key is this
 * instance's private `_cacheId` and never reaches app code. Everything the app
 * calls is written out here - the {@link MediaCache} contract, plus the
 * native-only extras (sweeps, storage pressure, the player verbs) that the JS
 * engine has no equivalent for.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

import { attachBodyMethods, attachInMemoryBody } from './attach-body-methods';
import { base64ToArrayBuffer, stripFileUriScheme, toBase64 } from './bytes';
import type { MediaCache } from './media-cache';
import type {
  CompositeEntry,
  StreamHandle,
  VideoMemberStore,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
} from './contract';
import { DEFAULT_CACHE_NAME } from './default-cache-name';
import type {
  ByteRange,
  CacheEntry,
  CacheEvent,
  CacheMetrics,
  CacheStats,
  CachedMedia,
  CachedMediaWire,
  CompositeMemberInfo,
  DownloadPriority,
  EventType,
  FailureRecord,
  GetOptions,
  MediaCachePlugin,
  MemberKind,
  NativeMediaCacheConfig,
  PrefetchItem,
  PutData,
  PutOptions,
  SignedUrlResolver,
  StreamingSessionOptions,
  SubscribeOptions,
  SyncResult,
  InvalidationMode,
  RevalidateResult,
  VideoCacheProgressEvent,
  VideoMemberStoreConfig,
  VideoPlaybackEvent,
  VideoShape,
} from './definitions';
import { Handle, makeThrottled } from './Handle';
import { asError, createLog, silentLog, type Log, type LogContext } from './logging';
import { LogEvent, type EmittableLevel } from './log-vocabulary';
import { nextEvent } from './next-event';
import {
  downloadGetOptions,
  type PlayerBounds,
  type PlayerHost,
  type PlayerRequest,
  type PlayerSession,
} from './player-session';
import { prefetchRequests } from './prefetch';
import { NativeProgressCadence } from './progress-cadence';

let registeredPlugin: MediaCachePlugin | undefined;

/** The plugin, registered on first use so a web build never registers it. */
function nativePlugin(): MediaCachePlugin {
  return (registeredPlugin ??= registerPlugin<MediaCachePlugin>('MediaCache'));
}

/** Download priorities as the bridge carries them. */
const PRIORITY_MAP: Record<DownloadPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
  background: 3,
};

/** Cadence aggregation knows two producers; only downloads are retunable here. */
const EVENT_TO_PROGRESS_KIND: Partial<Record<EventType, number>> = {
  downloadProgress: 0,
};

/**
 * Mints the per-`get` identity that makes `handle.cancel()` subscriber-aware.
 * Module-scoped and monotonic across every instance: the native engine reads 0
 * as "no identity", and two caches never need to compare theirs.
 */
let requestIdCounter = 0;

function isForbiddenError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? String(err ?? '');
  return /\b403\b|forbidden/i.test(msg);
}

async function callResolver(resolver: SignedUrlResolver, cacheKey: string): Promise<{ url?: string } | null> {
  const raw = await resolver(cacheKey);
  if (!raw) return null;
  if (typeof raw === 'string') return { url: raw };
  return raw;
}

/** A native streaming session: the {@link StreamHandle} plus the range controls. */
export interface NativeStreamHandle extends StreamHandle {
  readonly sessionId: string;
  /** Ask the session to fetch `[fromBytes, toBytes)` ahead of the player. */
  requestRange(fromBytes: number, toBytes: number): Promise<void>;
  /** Tell the session the player has stopped reading, so it can idle its downloads. */
  playerIdle(): Promise<void>;
}

/** What {@link NativeMediaCache.create} hands the instance. @internal */
export interface NativeMediaCacheInit {
  plugin: MediaCachePlugin;
  /** The plugin's map key. Private from here on. */
  cacheId: string;
  log: Log;
  /** Config-level resolver; a JS function, so it never crossed the bridge. */
  resolveSignedUrl?: SignedUrlResolver;
  /** Whether the native side was told to forward its log records to us. */
  forwardLogs?: boolean;
}

export class NativeMediaCache implements MediaCache, PlayerHost {
  /**
   * Open a cache on the device's native engine. iOS and Android only - the
   * browser has no native engine, and there this rejects. Give genuinely
   * separate caches distinct `name`s; each gets its own engine, index and
   * eviction timer, and each must be destroyed by its own instance.
   */
  static async create(config: NativeMediaCacheConfig = {}): Promise<NativeMediaCache> {
    if (Capacitor.getPlatform() === 'web') {
      throw new Error(
        'NativeMediaCache needs iOS or Android - the browser has no native engine. ' +
          'Use JsMediaCache.create() for the web entry of MediaCache.create({ ... }).',
      );
    }
    const plugin = nativePlugin();
    const { resolveSignedUrl, logger, ...rest } = config;

    // The C ABI encoding (-1 unlimited / 0 never / >0 s): the native plugins
    // read a Long.
    const wire: typeof rest & { forwardLogs?: boolean } = { ...rest };
    if (wire.staleIfError !== undefined) {
      wire.staleIfError = wire.staleIfError === true ? -1 : wire.staleIfError === false ? 0 : wire.staleIfError;
    }
    // A function cannot cross into native, so the sink stays here and native
    // sends records back to it. Telling native whether anyone is listening is
    // what stops it paying for a crossing nobody will receive. Only sent when
    // true: `false` is the native default.
    const forwardLogs = logger !== undefined && rest.logLevel !== 'silent';
    if (forwardLogs) wire.forwardLogs = true;

    const { cacheId } = await plugin.create({ config: wire });

    const log = createLog({
      sink: logger,
      level: rest.logLevel,
      redactUrls: rest.redactUrls,
      // The config name, not the plugin handle: the C++ engine tags its own
      // records this way, so a host filtering by `cacheId` gets one meaning
      // for the field across the stack.
      defaults: { cacheId: rest.name || DEFAULT_CACHE_NAME },
    });

    return new NativeMediaCache({ plugin, cacheId, log, resolveSignedUrl, forwardLogs });
  }

  /** @internal */
  readonly _plugin: MediaCachePlugin;
  /** @internal */
  readonly _cacheId: string;
  /** @internal */
  _log: Log;
  private _resolver?: SignedUrlResolver;
  /** Lazily created: a cache nobody subscribes to pays nothing. */
  private _cadence?: NativeProgressCadence;
  private _logSubscription?: Promise<PluginListenerHandle>;
  /** Handles still loading, by key, so {@link cancelDownload} can settle them. */
  private _liveHandles = new Map<string, Set<Handle>>();
  /** `blob:` URLs minted for network-only results, by key, for {@link release}. */
  private _blobSrcs = new Map<string, Set<string>>();

  /** @internal Use {@link NativeMediaCache.create}. */
  constructor(init: NativeMediaCacheInit) {
    this._plugin = init.plugin;
    this._cacheId = init.cacheId;
    this._log = init.log;
    this._resolver = init.resolveSignedUrl;
    if (init.forwardLogs) void this._subscribeToNativeLogs();
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  /** Release this cache's native resources. The instance is spent afterwards. */
  async destroy(): Promise<void> {
    this._resolver = undefined;
    this._cadence = undefined;
    this._liveHandles.clear();
    try {
      await this._plugin.destroy({ cacheId: this._cacheId });
    } catch (error) {
      this._log.error(LogEvent.bridgeCallFailed, { method: 'destroy', error: asError(error) });
      throw error;
    } finally {
      // Last, so anything the teardown logs still has a route.
      void (await this._logSubscription?.catch(() => undefined))?.remove();
      this._logSubscription = undefined;
      this._log = silentLog;
    }
  }

  // ── Read / write ───────────────────────────────────────────────────────

  /**
   * Resolve `url` from the cache, fetching and storing it if needed. The
   * handle is awaitable for the `CachedMedia` - `null` on a soft miss or a
   * cancel - and observable while it loads.
   *
   * A signed-URL resolver - per request, or from the config - runs here in JS
   * (a function cannot cross the bridge) and, on a miss that looks like an
   * expired signature, is given one more go before the result is believed.
   *
   * Per-key event filtering happens here in JS: the bridge delivers cache-level
   * events, and the handle keeps its own key's.
   */
  get(url: string, options: GetOptions = {}): Handle {
    // Explicit `cacheKey` wins, otherwise the URL as-is. Query-string stripping
    // still happens natively at fetch time, so a mismatch only affects per-key
    // event filtering for `includeQueryString: false`; pass a `cacheKey` for
    // precise filtering there.
    const cacheKey = options.cacheKey ?? url;
    // Identity for this one fetch, so `handle.cancel()` withdraws *this* caller:
    // several handles on the same key share one download natively, and without
    // an id the first cancel would abort it for all of them.
    const requestId = ++requestIdCounter;
    let withdrawn = false;
    const promise = this._get(url, options, requestId, () => withdrawn);

    const handle = new Handle({
      url,
      cacheKey,
      promise,
      log: this._log,
      cancelFetch: () => {
        withdrawn = true;
        return this._plugin.cancelDownload({ cacheId: this._cacheId, cacheKey, requestId });
      },
      setPriority: (priority) =>
        this._plugin.setPriority({ cacheId: this._cacheId, cacheKey, priority: PRIORITY_MAP[priority] ?? 1 }),
      subscribe: (eventType, cb) => this._subscribe(eventType, cb),
      registerCadence: (eventType, everyMs) => this._registerCadence(eventType, cacheKey, everyMs),
      revalidate: (options) => this.revalidate(cacheKey, options),
    });

    let live = this._liveHandles.get(cacheKey);
    if (!live) this._liveHandles.set(cacheKey, (live = new Set()));
    live.add(handle);
    const forget = () => {
      live.delete(handle);
      if (live.size === 0 && this._liveHandles.get(cacheKey) === live) this._liveHandles.delete(cacheKey);
    };
    promise.then(forget, forget);
    return handle;
  }

  async prefetch(input: string | string[] | PrefetchItem[], sharedOptions: GetOptions = {}): Promise<void> {
    await Promise.allSettled(
      prefetchRequests(input, sharedOptions, this._log).map(({ url, options }) => this._get(url, options)),
    );
  }

  /**
   * Insert or replace an entry. `data` is bytes (base64-encoded here, because
   * Capacitor's JSON codec cannot carry a typed array), a base64 string, or
   * `{ path, move? }` to install a file already on disk - the bytes never cross
   * the bridge in that case.
   */
  async put(url: string | null, data: PutData, options: PutOptions = {}): Promise<string> {
    const hasUrl = typeof url === 'string' && url.length > 0;
    const hasCacheKey = typeof options.cacheKey === 'string' && options.cacheKey.length > 0;
    if (!hasUrl && !hasCacheKey) {
      throw new Error('put: cacheKey is required when url is null');
    }
    const { resolveSignedUrl: _stripped, ...wireOptions } = options;

    if (
      data !== null &&
      typeof data === 'object' &&
      !(data instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(data) &&
      typeof (data as { path?: unknown }).path === 'string'
    ) {
      const file = data as { path: string; move?: boolean };
      const res = await this._plugin.putFromPath({
        cacheId: this._cacheId,
        url,
        // `Filesystem.getUri()` returns `file:///...`; native wants the path.
        srcPath: stripFileUriScheme(file.path),
        move: file.move === true,
        options: wireOptions,
      });
      return res.cacheKey;
    }

    const bytes = data as ArrayBuffer | Uint8Array | string;
    const res = await this._plugin.put({
      cacheId: this._cacheId,
      url,
      data: typeof bytes === 'string' ? bytes : toBase64(bytes),
      options: wireOptions,
    });
    return res.cacheKey;
  }

  // ── Lookup ─────────────────────────────────────────────────────────────

  async has(urlOrCacheKey: string): Promise<boolean> {
    return (await this._plugin.has({ cacheId: this._cacheId, cacheKey: urlOrCacheKey })).value;
  }

  getEntry(cacheKey: string): Promise<CacheEntry | null> {
    return this._plugin.getEntry({ cacheId: this._cacheId, cacheKey });
  }

  async listAll(): Promise<CacheEntry[]> {
    return (await this._plugin.listAll({ cacheId: this._cacheId })).entries;
  }

  async listChunks(cacheKey: string): Promise<CacheEntry[]> {
    return (await this._plugin.listChunks({ cacheId: this._cacheId, cacheKey })).entries;
  }

  async resolveCacheKey(
    url: string,
    options: { cacheKey?: string; includeQueryString?: boolean } = {},
  ): Promise<string> {
    return (await this._plugin.resolveCacheKey({ cacheId: this._cacheId, url, ...options })).cacheKey;
  }

  async getTotalSize(cacheKey: string): Promise<number> {
    return (await this._plugin.getTotalSize({ cacheId: this._cacheId, cacheKey })).size;
  }

  async getBufferedRanges(cacheKey: string): Promise<ByteRange[]> {
    return (await this._plugin.getBufferedRanges({ cacheId: this._cacheId, cacheKey })).ranges;
  }

  async readRange(cacheKey: string, fromBytes: number, toBytes: number): Promise<ArrayBuffer | null> {
    const { data } = await this._plugin.readRange({ cacheId: this._cacheId, cacheKey, fromBytes, toBytes });
    return data == null ? null : base64ToArrayBuffer(data);
  }

  // ── Negative cache ─────────────────────────────────────────────────────

  async getFailure(urlOrCacheKey: string): Promise<FailureRecord | null> {
    return (await this._plugin.getFailure({ cacheId: this._cacheId, urlOrCacheKey })).record;
  }

  async clearFailure(urlOrCacheKey: string): Promise<boolean> {
    return (await this._plugin.clearFailure({ cacheId: this._cacheId, urlOrCacheKey })).cleared;
  }

  async clearFailures(): Promise<number> {
    return (await this._plugin.clearFailures({ cacheId: this._cacheId })).count;
  }

  // ── Invalidation / pinning ─────────────────────────────────────────────

  invalidate(cacheKey: string, options?: { mode?: InvalidationMode }): Promise<void> {
    return this._plugin.invalidate({ cacheId: this._cacheId, cacheKey, soft: options?.mode === 'soft' });
  }

  async invalidateMany(cacheKeys: string[], options?: { mode?: InvalidationMode }): Promise<number> {
    if (cacheKeys.length === 0) return 0;
    const soft = options?.mode === 'soft';
    return (await this._plugin.invalidateMany({ cacheId: this._cacheId, cacheKeys, soft })).count;
  }

  async invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number> {
    const soft = options?.mode === 'soft';
    return (await this._plugin.invalidateByTag({ cacheId: this._cacheId, tag, soft })).count;
  }

  async revalidate(cacheKey: string, options?: { force?: boolean }): Promise<RevalidateResult> {
    const r = await this._plugin.revalidate({
      cacheId: this._cacheId,
      cacheKey,
      force: options?.force === true,
    });
    switch (r.status) {
      case 'updated':
      case 'not-modified':
        return { status: r.status, cacheKey: r.cacheKey, entry: await this.getEntry(r.cacheKey) };
      case 'unsupported':
        return { status: 'unsupported', cacheKey: r.cacheKey, reason: r.reason ?? 'partial' };
      default:
        return {
          status: 'failed',
          cacheKey: r.cacheKey,
          error: new Error(r.error ?? 'revalidation failed'),
          ...(r.errorCode ? { errorCode: r.errorCode } : {}),
        };
    }
  }

  pin(cacheKey: string): Promise<void> {
    return this._plugin.pin({ cacheId: this._cacheId, cacheKey });
  }

  unpin(cacheKey: string): Promise<void> {
    return this._plugin.unpin({ cacheId: this._cacheId, cacheKey });
  }

  clear(): Promise<void> {
    return this._plugin.clear({ cacheId: this._cacheId });
  }

  /**
   * Revoke the `blob:` URLs minted for `cacheKey`'s network-only results. A stored
   * result's `src` is a file, so there is nothing else to free.
   */
  async release(cacheKey: string): Promise<void> {
    const urls = this._blobSrcs.get(cacheKey);
    if (!urls) return;
    for (const url of urls) URL.revokeObjectURL(url);
    this._blobSrcs.delete(cacheKey);
  }

  async setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean> {
    return (await this._plugin.setVideoEvictionMode({ cacheId: this._cacheId, cacheKey, mode })).value;
  }

  // ── Downloads ──────────────────────────────────────────────────────────

  async cancelDownload(cacheKey: string): Promise<void> {
    for (const handle of [...(this._liveHandles.get(cacheKey) ?? [])]) handle._markCancelled();
    await this._plugin.cancelDownload({ cacheId: this._cacheId, cacheKey });
  }

  async cancelAllDownloads(): Promise<void> {
    for (const live of [...this._liveHandles.values()]) {
      for (const handle of [...live]) handle._markCancelled();
    }
    await this._plugin.cancelAllDownloads({ cacheId: this._cacheId });
  }

  /**
   * Queue a download for `cacheKey` without waiting on it - optionally just the
   * byte window `[fromBytes, toBytes)`.
   */
  enqueueDownload(
    cacheKey: string,
    url: string,
    options: { fromBytes?: number; toBytes?: number; priority?: DownloadPriority } = {},
  ): Promise<void> {
    return this._plugin.enqueueDownload({ cacheId: this._cacheId, cacheKey, url, ...options });
  }

  // ── Stats / maintenance ────────────────────────────────────────────────

  stats(): Promise<CacheStats> {
    return this._plugin.stats({ cacheId: this._cacheId });
  }

  metrics(): Promise<CacheMetrics> {
    return this._plugin.metrics({ cacheId: this._cacheId });
  }

  resetMetrics(): Promise<void> {
    return this._plugin.resetMetrics({ cacheId: this._cacheId });
  }

  flushIndex(): Promise<void> {
    return this._plugin.flushIndex({ cacheId: this._cacheId });
  }

  sync(options: { removeOrphans?: boolean } = {}): Promise<SyncResult> {
    return this._plugin.sync({ cacheId: this._cacheId, ...options });
  }

  /** Tell the idle-decay clock the app is in use. */
  markActive(): Promise<void> {
    return this._plugin.markActive({ cacheId: this._cacheId });
  }

  /**
   * Run a storage-pressure check now; resolves the bytes evicted (0 = no
   * pressure, cooling down, or disabled). `deviceFreeBytes` omitted = measure
   * free space natively; `signalled: true` marks an OS-signalled check.
   */
  async checkStoragePressure(options: { deviceFreeBytes?: number; signalled?: boolean } = {}): Promise<number> {
    return (await this._plugin.checkStoragePressure({ cacheId: this._cacheId, ...options })).evictedBytes;
  }

  /** Resolves how many entries the sweep evicted. */
  async runProactiveSweep(): Promise<number> {
    return (await this._plugin.runProactiveSweep({ cacheId: this._cacheId })).evicted;
  }

  async runIdleSweep(): Promise<number> {
    return (await this._plugin.runIdleSweep({ cacheId: this._cacheId })).evicted;
  }

  async runBackgroundSweep(): Promise<number> {
    return (await this._plugin.runBackgroundSweep({ cacheId: this._cacheId })).evicted;
  }

  // ── Events ─────────────────────────────────────────────────────────────

  /**
   * Subscribe to one cache event type. Both halves - the broadcast listener and
   * the native-side filter - are set up in the background and scoped to this
   * cache; events flow once both are in place.
   *
   * `everyMs` makes this a **cache-level producer-cadence** subscriber: a global
   * floor across every key for the finest requested interval, relaxed when the
   * subscription goes. The other throttle options filter this listener's view.
   */
  on(eventType: EventType, listener: (event: CacheEvent) => void, options: SubscribeOptions = {}): () => void {
    const deliver = makeThrottled(listener, options);
    const relax =
      options.everyMs && options.everyMs > 0 ? this._registerCadence(eventType, null, options.everyMs) : undefined;
    const subscription = this._subscribe(eventType, (event) => {
      try {
        deliver(event);
      } catch (error) {
        this._log.error(LogEvent.listenerThrew, { event: eventType, error: asError(error) });
      }
    });
    subscription.catch((error: unknown) => {
      // The caller already has its unsubscribe and nothing to await, so a
      // registration that failed has no other way to be noticed.
      this._log.error(LogEvent.bridgeCallFailed, { method: 'on', event: eventType, error: asError(error) });
    });

    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      relax?.();
      void subscription.then((s) => s.remove()).catch(() => {});
    };
  }

  once(eventType: EventType, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CacheEvent> {
    return nextEvent((cb) => this.on(eventType, cb), eventType, options);
  }

  /**
   * The two player event channels, which are scoped to a `playerId` rather than
   * to a cache - the listener checks `event.playerId` itself.
   */
  addListener(
    eventName: 'videoPlaybackEvent',
    listenerFunc: (event: VideoPlaybackEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'videoCacheProgress',
    listenerFunc: (event: VideoCacheProgressEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'videoPlaybackEvent' | 'videoCacheProgress',
    listenerFunc: (event: never) => void,
  ): Promise<{ remove: () => Promise<void> }> {
    return this._plugin.addListener(
      eventName as 'videoPlaybackEvent',
      listenerFunc as (event: VideoPlaybackEvent) => void,
    );
  }

  // ── Composite / video members ──────────────────────────────────────────

  composite(parentCacheKey: string): CompositeEntry {
    const cacheId = this._cacheId;
    const plugin = this._plugin;
    return {
      parentCacheKey,
      async write(memberId, data, ttlSec) {
        await plugin.compositeWriteMember({
          cacheId,
          parentCacheKey,
          memberId,
          data: toBase64(data),
          ...(ttlSec != null ? { ttlSec } : {}),
        });
      },
      async read(memberId) {
        const { data } = await plugin.compositeReadMember({ cacheId, parentCacheKey, memberId });
        return data == null ? null : base64ToArrayBuffer(data);
      },
      async has(memberId) {
        return (await plugin.compositeHasMember({ cacheId, parentCacheKey, memberId })).value;
      },
      async list(): Promise<CompositeMemberInfo[]> {
        return (await plugin.compositeListMembers({ cacheId, parentCacheKey })).members;
      },
      evict(memberId) {
        return plugin.compositeEvictMember({ cacheId, parentCacheKey, memberId });
      },
      writeChunk(offset, data) {
        return plugin.compositeWriteChunk({ cacheId, cacheKey: parentCacheKey, offset, data: toBase64(data) });
      },
      async readChunk(offset, length) {
        const { data } = await plugin.compositeReadChunk({ cacheId, cacheKey: parentCacheKey, offset, length });
        return data == null ? null : base64ToArrayBuffer(data);
      },
      async ranges() {
        return (await plugin.compositeGetRanges({ cacheId, cacheKey: parentCacheKey })).ranges;
      },
      evictChunk(offset, length) {
        return plugin.compositeEvictChunk({ cacheId, cacheKey: parentCacheKey, offset, length });
      },
    };
  }

  /**
   * A per-video member store on the native control plane. It borrows this
   * cache's storage and HTTP client, so close it before destroying the cache.
   */
  async createVideoMemberStore(config?: VideoMemberStoreConfig): Promise<VideoMemberStore> {
    const cacheId = this._cacheId;
    const plugin = this._plugin;
    const { storeId } = await plugin.createVideoMemberStore({ cacheId, ...(config ? { config } : {}) });
    const range = (r?: ByteRange) => (r ? { fromBytes: r.fromBytes, toBytes: r.toBytes } : {});
    return {
      note: (url, isManifest) => plugin.videoMemberNote({ cacheId, storeId, url, isManifest }),
      getParentCacheKey: async () => (await plugin.videoMemberParentCacheKey({ cacheId, storeId })).parentCacheKey,
      memberId: async (url, r) => (await plugin.videoMemberId({ cacheId, storeId, url, ...range(r) })).memberId,
      read: async (url, r) => {
        const { data } = await plugin.videoMemberRead({ cacheId, storeId, url, ...range(r) });
        return data == null ? null : base64ToArrayBuffer(data);
      },
      write: (url, data, kind?: MemberKind, r?: ByteRange) =>
        plugin.videoMemberWrite({ cacheId, storeId, url, data: toBase64(data), kind, ...range(r) }),
      fetchThrough: async (url, kind?: MemberKind, r?: ByteRange) =>
        base64ToArrayBuffer(
          (await plugin.videoMemberFetchThrough({ cacheId, storeId, url, kind, ...range(r) })).data,
        ),
      signUrl: async (url, forceRefresh) =>
        (await plugin.videoMemberSignUrl({ cacheId, storeId, url, forceRefresh })).url,
      invalidateSignedUrl: (url) => plugin.videoMemberInvalidateSignedUrl({ cacheId, storeId, url }),
      close: () => plugin.destroyVideoMemberStore({ cacheId, storeId }),
    };
  }

  // ── Streaming ──────────────────────────────────────────────────────────

  /**
   * Open a native streaming session for `url` - the streamed video becomes a
   * first-class cache entry, fetched progressively as the session asks for it.
   */
  async stream(url: string, options: StreamingSessionOptions = {}): Promise<NativeStreamHandle> {
    const cacheKey = options.cacheKey ?? url;
    const resolved = await this._forBridge(url, options);
    const cacheId = this._cacheId;
    const plugin = this._plugin;
    const { sessionId } = await plugin.createStreamingSession({
      cacheId,
      cacheKey,
      url: resolved.url,
      options: resolved.options,
    });
    let destroyed = false;
    return {
      cacheKey,
      sessionId,
      getBufferedRanges: () => this.getBufferedRanges(cacheKey),
      getTotalSize: () => this.getTotalSize(cacheKey),
      requestRange: (fromBytes, toBytes) => plugin.requestRange({ cacheId, sessionId, fromBytes, toBytes }),
      playerIdle: () => plugin.sessionPlayerIdle({ cacheId, sessionId }),
      destroy: async () => {
        if (destroyed) return;
        destroyed = true;
        await plugin.destroyStreamingSession({ cacheId, sessionId });
      },
    };
  }

  async prefetchStream(url: string, options: StreamingSessionOptions = {}): Promise<void> {
    const resolved = await this._forBridge(url, options);
    await this._plugin.prefetchStream({ cacheId: this._cacheId, url: resolved.url, options: resolved.options });
  }

  warmVideoSection(url: string, options: WarmVideoSectionOptions = {}): Promise<WarmVideoSectionResult> {
    return this._plugin.warmVideoSection({ cacheId: this._cacheId, url, ...options });
  }

  // ── Player ─────────────────────────────────────────────────────────────

  /**
   * Create a native player (AVPlayer / ExoPlayer) for `url`. Most apps use
   * `<media-cache-player>`, which calls this and keeps the view lined up with
   * the element; a player created here shows nothing until an element adopts
   * it through its `player-id` attribute.
   */
  createPlayer(options: Omit<Parameters<MediaCachePlugin['createPlayer']>[0], 'cacheId'>): Promise<{
    playerId: string;
    cacheKey: string;
  }> {
    return this._plugin.createPlayer({ ...options, cacheId: this._cacheId });
  }

  updatePlayerBounds(options: Parameters<MediaCachePlugin['updatePlayerBounds']>[0]): Promise<void> {
    return this._plugin.updatePlayerBounds(options);
  }

  playerPlay(options: { playerId: string }): Promise<void> {
    return this._plugin.playerPlay(options);
  }

  playerPause(options: { playerId: string }): Promise<void> {
    return this._plugin.playerPause(options);
  }

  playerSeek(options: { playerId: string; positionMs: number }): Promise<void> {
    return this._plugin.playerSeek(options);
  }

  playerSetFullscreen(options: { playerId: string; fullscreen: boolean }): Promise<void> {
    return this._plugin.playerSetFullscreen(options);
  }

  playerSetMuted(options: { playerId: string; muted: boolean }): Promise<void> {
    return this._plugin.playerSetMuted(options);
  }

  playerSetVolume(options: { playerId: string; volume: number }): Promise<void> {
    return this._plugin.playerSetVolume(options);
  }

  playerSetRate(options: { playerId: string; rate: number }): Promise<void> {
    return this._plugin.playerSetRate(options);
  }

  playerSetLoop(options: { playerId: string; loop: boolean }): Promise<void> {
    return this._plugin.playerSetLoop(options);
  }

  destroyPlayer(options: { playerId: string }): Promise<void> {
    return this._plugin.destroyPlayer(options);
  }

  setPlayerTouchEnabled(options: { playerId: string; enabled: boolean }): Promise<void> {
    return this._plugin.setPlayerTouchEnabled(options);
  }

  /**
   * The element's route to a native player. The download tier fetches the whole
   * file with `get()` first and hands the local file to the same native player,
   * so both tiers keep the overlay / cut-out stacking.
   *
   * @internal
   */
  async _openPlayer(_container: HTMLElement, request: PlayerRequest): Promise<PlayerSession> {
    const isDownload = request.playbackMode === 'download';
    let url = request.url;
    let localSrc: string | undefined;
    let options: StreamingSessionOptions | undefined;
    if (isDownload) {
      const media = await this.get(request.url, downloadGetOptions(request));
      if (!media?.src) throw new Error('Download produced no local file');
      localSrc = media.src;
    } else {
      const resolved = await this._forBridge(request.url, request.options);
      url = resolved.url;
      options = resolved.options;
    }

    const { playerId, cacheKey } = await this.createPlayer({
      url,
      mimeType: request.mimeType,
      playerPosition: request.playerPosition,
      playbackMode: request.playbackMode,
      localSrc,
      ...(options ? { options } : {}),
      muted: request.muted,
      loop: request.loop,
      volume: request.volume,
      rate: request.rate,
    });

    const listeners = await Promise.all([
      this._plugin.addListener('videoPlaybackEvent', (event: VideoPlaybackEvent) => {
        if (event.playerId === playerId) request.onPlayback(event);
      }),
      this._plugin.addListener('videoCacheProgress', (event: VideoCacheProgressEvent) => {
        if (event.playerId === playerId) request.onCacheProgress(event);
      }),
    ]);

    const session = this._adoptPlayer(playerId, cacheKey);
    return {
      ...session,
      destroy: async () => {
        await Promise.all(listeners.map((l) => l.remove().catch(() => {})));
        await session.destroy();
      },
    };
  }

  /**
   * Controls for a player created with {@link createPlayer}, for an element
   * given its id through the `player-id` attribute.
   *
   * @internal
   */
  _adoptPlayer(playerId: string, cacheKey = ''): PlayerSession {
    const plugin = this._plugin;
    return {
      playerId,
      cacheKey,
      play: () => plugin.playerPlay({ playerId }),
      pause: () => plugin.playerPause({ playerId }),
      seek: (positionMs) => plugin.playerSeek({ playerId, positionMs }),
      setFullscreen: (fullscreen) => plugin.playerSetFullscreen({ playerId, fullscreen }),
      setMuted: (muted) => plugin.playerSetMuted({ playerId, muted }),
      setVolume: (volume) => plugin.playerSetVolume({ playerId, volume }),
      setRate: (rate) => plugin.playerSetRate({ playerId, rate }),
      setLoop: (loop) => plugin.playerSetLoop({ playerId, loop }),
      destroy: () => plugin.destroyPlayer({ playerId }).catch(() => {}),
      updateBounds: (bounds: PlayerBounds) => plugin.updatePlayerBounds({ playerId, ...bounds }),
    };
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /** Signed-URL resolution for a request that crosses the bridge. */
  private async _forBridge<O extends GetOptions>(
    url: string,
    options: O,
  ): Promise<{ url: string; options: Omit<O, 'resolveSignedUrl'>; resolver?: SignedUrlResolver }> {
    const resolver = options.resolveSignedUrl ?? this._resolver;
    const { resolveSignedUrl: _stripped, ...rest } = options;
    if (!resolver) return { url, options: rest };
    const cacheKey = options.cacheKey ?? url;
    const resolved = await callResolver(resolver, cacheKey);
    // The resolved URL differs from the stable one; carrying the key keeps the
    // entry where native would otherwise have stored the stable URL.
    return {
      url: resolved?.url ?? url,
      options: { ...rest, cacheKey: rest.cacheKey ?? cacheKey },
      resolver,
    };
  }

  /**
   * Without a resolver the plugin call goes out in this tick, so a cancel made
   * straight after `get()` names a fetch native already has. With one, the call
   * waits on the resolver, and a caller that withdrew meanwhile is not sent.
   */
  private _get(
    url: string,
    options: GetOptions,
    requestId?: number,
    isWithdrawn?: () => boolean,
  ): Promise<CachedMedia | null> {
    if (!(options.resolveSignedUrl ?? this._resolver)) {
      const { resolveSignedUrl: _stripped, ...wire } = options;
      return this._getOnce(url, wire, undefined, requestId);
    }
    return this._getSigned(url, options, requestId, isWithdrawn);
  }

  private async _getSigned(
    url: string,
    options: GetOptions,
    requestId?: number,
    isWithdrawn?: () => boolean,
  ): Promise<CachedMedia | null> {
    const { url: fetchUrl, options: wire, resolver } = await this._forBridge(url, options);
    if (isWithdrawn?.()) return null;
    let result = await this._getOnce(fetchUrl, wire, resolver, requestId);
    const strategyType = typeof options.strategy === 'object' ? options.strategy.type : options.strategy;
    const canRetry = resolver && strategyType !== 'cache-only';
    if (result == null && canRetry) {
      const retry = await callResolver(resolver, wire.cacheKey ?? url);
      if (retry?.url && retry.url !== fetchUrl) {
        result = await this._getOnce(retry.url, wire, resolver, requestId);
      }
    }
    return result;
  }

  /** One `get` attempt, normalising the native "empty placeholder" to `null`. */
  private async _getOnce(
    url: string,
    options: GetOptions,
    resolver: SignedUrlResolver | undefined,
    requestId?: number,
  ): Promise<CachedMedia | null> {
    try {
      const raw = await this._plugin.get({
        cacheId: this._cacheId,
        url,
        options,
        // Survives the signed-URL retry on purpose: a re-resolved URL is the
        // same caller having another go, so it keeps its identity.
        ...(requestId ? { requestId } : {}),
      });
      // The plugins resolve an empty placeholder when the SDK's `get()`
      // returned null (e.g. network/403); normalising it lets the retry run.
      if (!raw || !raw.cacheKey) return null;
      const { body, ...wire } = raw as CachedMediaWire & { body?: string };
      if (body === undefined) return attachBodyMethods(wire);
      const media = attachInMemoryBody(wire, base64ToArrayBuffer(body));
      const owned = this._blobSrcs.get(media.cacheKey) ?? new Set<string>();
      owned.add(media.src);
      this._blobSrcs.set(media.cacheKey, owned);
      return media;
    } catch (e) {
      if (resolver && isForbiddenError(e)) return null;
      throw e;
    }
  }

  /**
   * One event type on this cache: the broadcast handler first, the native
   * filter second - the filter is what makes the core emit, so nothing slips
   * through the gap. Both calls are sent before the first await: the plugin
   * runs calls in arrival order, so a call the app makes straight after
   * `on()` reaches native behind the filter and its events are not missed.
   * If either half fails to register, the other is taken back off.
   */
  private async _subscribe(
    eventType: EventType,
    cb: (event: CacheEvent) => void,
  ): Promise<{ remove: () => Promise<void> }> {
    const broadcastCall = this._plugin.addListener('MediaCacheEvent', (event) => {
      // Sibling caches share the channel.
      if (event.cacheId && event.cacheId !== this._cacheId) return;
      if (event.type !== eventType) return;
      cb(event);
    });
    const registrationCall = this._plugin.on({ cacheId: this._cacheId, eventType });
    const [broadcastResult, registrationResult] = await Promise.allSettled([broadcastCall, registrationCall]);
    if (broadcastResult.status === 'rejected' || registrationResult.status === 'rejected') {
      if (broadcastResult.status === 'fulfilled') await broadcastResult.value.remove().catch(() => {});
      if (registrationResult.status === 'fulfilled') {
        await this._plugin
          .removeCacheListener({ cacheId: this._cacheId, listenerId: registrationResult.value.listenerId })
          .catch(() => {});
      }
      throw broadcastResult.status === 'rejected' ? broadcastResult.reason : (registrationResult as PromiseRejectedResult).reason;
    }
    const broadcast = broadcastResult.value;
    const registration = registrationResult.value;
    let removed = false;
    return {
      remove: async () => {
        if (removed) return;
        removed = true;
        await broadcast.remove();
        await this._plugin.removeCacheListener({ cacheId: this._cacheId, listenerId: registration.listenerId });
      },
    };
  }

  /**
   * Register a subscriber's requested producer cadence for `eventType` on
   * `cacheKey` (`null` = a global floor). No-op for non-progress types or a
   * non-positive `everyMs`.
   */
  private _registerCadence(eventType: EventType, cacheKey: string | null, everyMs: number | undefined): () => void {
    const kind = EVENT_TO_PROGRESS_KIND[eventType];
    if (kind === undefined) return () => {};
    if (!this._cadence) {
      const cacheId = this._cacheId;
      const plugin = this._plugin;
      this._cadence = new NativeProgressCadence(
        (k, evKey, intervalMs) => {
          // Fire-and-forget. Older native builds without the method reject -
          // swallow so the per-subscriber JS throttle still applies.
          const fn = plugin.setProgressCadence;
          if (typeof fn === 'function') {
            void fn.call(plugin, { cacheId, kind: k, cacheKey: evKey, intervalMs, minBytes: -1 }).catch(() => {});
          }
        },
        (k, evKey) => {
          const fn = plugin.clearProgressCadence;
          if (typeof fn === 'function') {
            void fn.call(plugin, { cacheId, kind: k, cacheKey: evKey }).catch(() => {});
          }
        },
      );
    }
    return this._cadence.register(kind, cacheKey, everyMs);
  }

  /**
   * Routes records emitted below JavaScript - by the Kotlin/Swift SDK and the
   * C++ core under it - into this cache's logger, so one sink sees the whole
   * stack. They arrive already levelled and redacted, and asynchronously: a
   * record can land slightly after the JS line that caused it.
   */
  private async _subscribeToNativeLogs(): Promise<void> {
    const handle = this._plugin.addListener(
      'MediaCacheLogEvent',
      (record: { cacheId?: string; level?: string; event?: string; context?: LogContext }) => {
        // Native tags forwarded records with its own map key, not the name this
        // cache logs under - so here the handle is the right thing to compare.
        if (record?.cacheId !== this._cacheId) return;
        const level = record.level as EmittableLevel | undefined;
        if (!level || !record.event) return;
        this._log.deliver(level, record.event, record.context);
      },
    );
    this._logSubscription = handle;
    try {
      await handle;
    } catch (error) {
      // An older native plugin has no such event - not a failure, but the host
      // should know why its sink only sees the WebView's third of the stack.
      this._log.debug(LogEvent.configOptionDowngraded, {
        field: 'logger',
        reason: 'native-log-channel-unavailable',
        error: asError(error),
      });
    }
  }
}
