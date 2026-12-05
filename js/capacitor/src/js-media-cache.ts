/**
 * The JS engine: the `media-cache` core running inside the WebView, on any
 * platform - the browser, and the iOS / Android WebViews too.
 *
 * Streaming needs `MediaSource`, which the browser and Android's WebView have
 * and iOS's WKWebView does not (it has only `ManagedMediaSource`, and only on
 * recent versions). So {@link JsMediaCache.stream} is absent on iOS, and
 * `<media-cache-player>` downloads and then plays there.
 */
import { Capacitor } from '@capacitor/core';
import {
  DEFAULT_CACHE_NAME,
  MediaCache as CoreMediaCache,
  VideoMemberStore as CoreVideoMemberStore,
  entryCachedBytes,
  resolveCacheKey,
  toFacadeEntry,
  toFacadeRevalidateResult,
  toFacadeStats,
  toFacadeSyncResult,
} from 'media-cache';
import type {
  AwaitableStreamHandle,
  CacheEvent as CoreCacheEvent,
  CacheEventType,
  CacheRequestOptions,
  Handle as CoreHandle,
  MediaCacheConfig,
  CachedMedia as CoreCachedMedia,
  StorageAdapter,
  StreamOptions as CoreStreamOptions,
} from 'media-cache';

import { getAdaptiveLibs } from './adaptive-libs';
import { base64ToBytes, toArrayBuffer } from './bytes';
import type { MediaCache } from './media-cache';
import type {
  CompositeEntry,
  StreamHandle,
  VideoMemberStore,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
} from './contract';
import type {
  ByteRange,
  CacheEntry,
  CacheEvent,
  CacheMetrics,
  CacheStats,
  CachedMedia,
  CompositeMemberInfo,
  EventType,
  FailureRecord,
  GetOptions,
  PrefetchItem,
  PutData,
  PutOptions,
  StreamingSessionOptions,
  SubscribeOptions,
  SyncResult,
  InvalidationMode,
  RevalidateResult,
  VideoMemberStoreConfig,
  VideoShape,
} from './definitions';
import { Handle } from './Handle';
import { asError, createLog, silentLog, type Log } from './logging';
import { LogEvent } from './log-vocabulary';
import { nextEvent } from './next-event';
import { downloadGetOptions, type PlayerHost, type PlayerRequest, type PlayerSession } from './player-session';
import { prefetchRequests } from './prefetch';

/**
 * Config for {@link JsMediaCache.create}: the `media-cache` core's own config -
 * storage adapters, eviction policy objects, plugin objects and the rest.
 * `storage` defaults to the Cache API, or IndexedDB where the Cache API is
 * unavailable (a non-secure context).
 */
export type JsMediaCacheConfig = MediaCacheConfig;

/** The core's progress-cadence registry. Not public API, hence the narrow type. */
type CadenceEngine = CoreMediaCache & {
  _emitter?: {
    registerProgressCadence?: (type: string, cacheKey: string | null, intervalMs: number) => () => void;
  };
};

let playerCounter = 0;

async function defaultStorage(name: string): Promise<StorageAdapter> {
  const web = await import('media-cache/web');
  const hasCacheApi = typeof (globalThis as { caches?: { open?: unknown } }).caches?.open === 'function';
  // One bucket for every cache: the core namespaces keys by cache name inside
  // it, and it is the adapter's default - the one a service worker handler
  // reads when it is not given a `cacheName`.
  return hasCacheApi
    ? new web.CacheApiStorageAdapter()
    : new web.IndexedDBStorageAdapter({ dbName: name });
}

async function adaptiveFormatOf(url: string): Promise<'hls' | 'dash' | undefined> {
  const videoModule = (await import('media-cache/video')) as {
    detectAdaptiveFormat?: (url: string) => 'hls' | 'dash' | null;
  };
  return videoModule.detectAdaptiveFormat?.(url) ?? undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/**
 * A core event in the shape the native plugins broadcast. The negative-cache
 * fields are present only when they have something to say: a padded
 * `httpStatus` would read as HTTP 0 and a padded `suppressUntil` as the epoch.
 */
function toCacheEvent(type: EventType, e: CoreCacheEvent): CacheEvent {
  const ev = e as unknown as Record<string, unknown>;
  const event: CacheEvent = {
    type,
    cacheKey: typeof ev.cacheKey === 'string' ? ev.cacheKey : '',
    sizeBytes: num(ev.sizeBytes) ?? num(ev.size) ?? 0,
    percent: num(ev.percent) ?? 0,
    bytesReceived: num(ev.bytesReceived) ?? 0,
    totalBytes: num(ev.totalBytes) ?? 0,
  };
  if (typeof ev.reason === 'string') event.reason = ev.reason;
  const httpStatus = num(ev.httpStatus);
  if (httpStatus !== undefined) event.httpStatus = httpStatus;
  const consecutiveFailures = num(ev.consecutiveFailures);
  if (consecutiveFailures !== undefined) event.consecutiveFailures = consecutiveFailures;
  const suppressUntil = num(ev.suppressUntil);
  if (suppressUntil !== undefined) event.suppressUntil = suppressUntil;
  return event;
}

function toCoreRequest(options: GetOptions): CacheRequestOptions {
  return {
    strategy: options.strategy,
    ttl: options.ttl,
    cacheKey: options.cacheKey,
    version: options.version,
    ignoreServerHeaders: options.ignoreServerHeaders,
    tags: options.tags,
    headers: options.headers,
    pinned: options.pinned,
    includeQueryString: options.includeQueryString,
    retry: options.retry,
    timeouts: options.timeouts,
    negativeCache: options.negativeCache,
    maxInMemoryBodyBytes: options.maxInMemoryBodyBytes,
    resolveSignedUrl: options.resolveSignedUrl,
    priority: options.priority,
    range: options.range,
  } as CacheRequestOptions;
}

function toCoreStream(options: StreamingSessionOptions): CoreStreamOptions {
  return { ...toCoreRequest(options), ...options } as CoreStreamOptions;
}

export class JsMediaCache implements MediaCache, PlayerHost {
  /**
   * Open a cache on the JS engine. `storage` defaults to the Cache API, or
   * IndexedDB where the Cache API is unavailable.
   */
  static async create(config: JsMediaCacheConfig = {}): Promise<JsMediaCache> {
    const name = config.name || DEFAULT_CACHE_NAME;
    const storage = config.storage ?? (await defaultStorage(name));
    return new JsMediaCache({ ...config, storage });
  }

  /**
   * Open a streamed entry. Present where the WebView has `MediaSource` - the
   * browser and Android - and absent on iOS, where the player downloads
   * instead. Resolves the core's stream handle, which `attach(video)` binds to
   * a `<video>`.
   */
  readonly stream?: (url: string, options?: StreamingSessionOptions) => Promise<StreamHandle>;

  private readonly _cache: CoreMediaCache;
  private readonly _config: JsMediaCacheConfig;
  /** @internal */
  _log: Log;
  /** Handles still loading, by key, so {@link cancelDownload} can settle them. */
  private _liveHandles = new Map<string, Set<Handle>>();
  /**
   * `blob:` URLs minted for resolved `src`s, by key, for {@link release}. The
   * core's own handle owns them, but only this adapter ever sees that handle.
   */
  private _blobSrcs = new Map<string, Set<string>>();

  /** @internal Use {@link JsMediaCache.create}, which fills in default storage. */
  constructor(config: JsMediaCacheConfig) {
    this._config = config;
    this._cache = new CoreMediaCache({
      // The native engine re-resolves a signed URL once on any 403 while a
      // resolver is active, freshly minted or not; match it. An explicit config
      // value still wins.
      reresolveFreshSignedUrlOn403: true,
      ...config,
    });
    this._log = createLog({
      sink: config.logger,
      level: config.logLevel,
      redactUrls: config.redactUrls,
      defaults: { cacheId: config.name || DEFAULT_CACHE_NAME },
    });
    if (typeof document !== 'undefined' && Capacitor.getPlatform() !== 'ios') {
      this.stream = async (url, options = {}) => this._cache.stream(url, toCoreStream(options));
    }
  }

  /** The core engine underneath, for what this adapter does not expose. */
  get core(): CoreMediaCache {
    return this._cache;
  }

  async destroy(): Promise<void> {
    for (const urls of this._blobSrcs.values()) {
      for (const url of urls) revoke(url);
    }
    this._blobSrcs.clear();
    this._liveHandles.clear();
    // Awaited, so this promise means the final index flush has landed.
    await this._cache.destroy();
    this._log = silentLog;
  }

  // ── Read / write ───────────────────────────────────────────────────────

  get(url: string, options: GetOptions = {}): Handle {
    const core = this._cache.get(url, toCoreRequest(options));
    const promise = core.then(
      // `null` is a soft miss, such as a seconds window the asset cannot resolve.
      (result) => (result ? this._toCachedMedia(core, result) : null),
      (error: unknown) => {
        // A withdrawn caller settles on the handle's own cancel path.
        if (core.status === 'cancelled') return null;
        throw error;
      },
    );
    const cacheKey = core.cacheKey;

    const handle = new Handle({
      url,
      cacheKey,
      promise,
      log: this._log,
      cancelFetch: async () => core.cancel(),
      setPriority: async (priority) => core.setPriority(priority),
      subscribe: async (eventType, cb) => {
        const off = this._cache.on(eventType as CacheEventType, (e) => cb(toCacheEvent(eventType, e)));
        return { remove: async () => off() };
      },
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
      prefetchRequests(input, sharedOptions, this._log).map(({ url, options }) => this.get(url, options)),
    );
  }

  /**
   * Insert or replace an entry. A string `data` is base64, as on the native
   * engine. The `{ path }` form is native-only: a WebView has no file path the
   * cache could rename or copy from.
   */
  async put(url: string | null, data: PutData, options: PutOptions = {}): Promise<string> {
    let bytes: ArrayBuffer;
    if (typeof data === 'string') {
      bytes = toArrayBuffer(base64ToBytes(data));
    } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      bytes = toArrayBuffer(data as ArrayBuffer | Uint8Array);
    } else {
      throw new Error(
        'put: the { path } form needs the native engine - the JS engine has no file path ' +
          'to install from. Pass the bytes as an ArrayBuffer, Uint8Array or base64 string.',
      );
    }
    const { range: _range, ...rest } = options;
    return this._cache.put(url, bytes, {
      ...toCoreRequest(rest),
      credentials: options.credentials,
      naming: options.naming,
      filename: options.filename,
    } as Parameters<CoreMediaCache['put']>[2]);
  }

  // ── Lookup ─────────────────────────────────────────────────────────────

  has(urlOrCacheKey: string): Promise<boolean> {
    return this._cache.has(urlOrCacheKey);
  }

  async getEntry(cacheKey: string): Promise<CacheEntry | null> {
    const entry = await this._cache.getEntry(cacheKey);
    return entry ? (toFacadeEntry(entry) as CacheEntry) : null;
  }

  async listAll(): Promise<CacheEntry[]> {
    return (await this._cache.listAll()).map((e) => toFacadeEntry(e) as CacheEntry);
  }

  async listChunks(cacheKey: string): Promise<CacheEntry[]> {
    return (await this._cache.listChunks(cacheKey)).map((e) => toFacadeEntry(e) as CacheEntry);
  }

  async resolveCacheKey(
    url: string,
    options: { cacheKey?: string; includeQueryString?: boolean } = {},
  ): Promise<string> {
    return resolveCacheKey(url, options, this._config);
  }

  getTotalSize(cacheKey: string): Promise<number> {
    return this._cache.getTotalSize(cacheKey);
  }

  getBufferedRanges(cacheKey: string): Promise<ByteRange[]> {
    return this._cache.getBufferedRanges(cacheKey);
  }

  async readRange(cacheKey: string, fromBytes: number, toBytes: number): Promise<ArrayBuffer | null> {
    if (fromBytes < 0 || !(toBytes > fromBytes)) {
      throw new Error(`readRange: invalid range [${fromBytes}, ${toBytes}) - need 0 <= fromBytes < toBytes`);
    }
    return this._cache.composite(cacheKey).readChunk(fromBytes, toBytes - fromBytes);
  }

  // ── Negative cache ─────────────────────────────────────────────────────

  async getFailure(urlOrCacheKey: string): Promise<FailureRecord | null> {
    return (await this._cache.getFailure(urlOrCacheKey)) as FailureRecord | null;
  }

  async clearFailure(urlOrCacheKey: string): Promise<boolean> {
    return this._cache.clearFailure(urlOrCacheKey);
  }

  async clearFailures(): Promise<number> {
    return this._cache.clearFailures();
  }

  // ── Invalidation / pinning ─────────────────────────────────────────────

  invalidate(cacheKey: string, options?: { mode?: InvalidationMode }): Promise<void> {
    return this._cache.invalidate(cacheKey, options);
  }

  invalidateMany(cacheKeys: string[], options?: { mode?: InvalidationMode }): Promise<number> {
    return this._cache.invalidateMany(cacheKeys, options);
  }

  invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number> {
    return this._cache.invalidateByTag(tag, options);
  }

  async revalidate(cacheKey: string, options?: { force?: boolean }): Promise<RevalidateResult> {
    return toFacadeRevalidateResult(await this._cache.revalidate(cacheKey, options));
  }

  pin(cacheKey: string): Promise<void> {
    return this._cache.pin(cacheKey);
  }

  unpin(cacheKey: string): Promise<void> {
    return this._cache.unpin(cacheKey);
  }

  clear(): Promise<void> {
    return this._cache.clear();
  }

  /**
   * Revoke the `blob:` URLs minted for `cacheKey`'s resolved `src`. With a service
   * worker `src` is the request URL and there is nothing to revoke.
   *
   * Per key, not per consumer: two live consumers of one key both lose the
   * URL. An already-loaded `<img>` keeps displaying; new loads need a fresh
   * `get()`.
   */
  async release(cacheKey: string): Promise<void> {
    const urls = this._blobSrcs.get(cacheKey);
    if (!urls) return;
    for (const url of urls) revoke(url);
    this._blobSrcs.delete(cacheKey);
  }

  setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean> {
    return this._cache.setVideoEvictionMode(cacheKey, mode);
  }

  // ── Downloads ──────────────────────────────────────────────────────────

  async cancelDownload(cacheKey: string): Promise<void> {
    for (const handle of [...(this._liveHandles.get(cacheKey) ?? [])]) handle._markCancelled();
    await this._cache.cancelDownload(cacheKey);
  }

  async cancelAllDownloads(): Promise<void> {
    for (const live of [...this._liveHandles.values()]) {
      for (const handle of [...live]) handle._markCancelled();
    }
    await this._cache.cancelAllDownloads();
  }

  // ── Stats / maintenance ────────────────────────────────────────────────

  async stats(): Promise<CacheStats> {
    return toFacadeStats(await this._cache.stats(), this._cache.getQueueState());
  }

  async metrics(): Promise<CacheMetrics> {
    const m = await this._cache.metrics();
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

  resetMetrics(): Promise<void> {
    return this._cache.resetMetrics();
  }

  flushIndex(): Promise<void> {
    return this._cache.flushIndex();
  }

  async sync(options: { removeOrphans?: boolean } = {}): Promise<SyncResult> {
    // Forwarded as given: omitted means "inherit the cache's own
    // sync.removeOrphanedFiles", which is not the same as false.
    return toFacadeSyncResult(await this._cache.sync({ removeOrphans: options.removeOrphans }));
  }

  // ── Events ─────────────────────────────────────────────────────────────

  on(eventType: EventType, listener: (event: CacheEvent) => void, options?: SubscribeOptions): () => void {
    return this._cache.on(eventType as CacheEventType, (e) => listener(toCacheEvent(eventType, e)), options);
  }

  once(eventType: EventType, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CacheEvent> {
    return nextEvent((cb) => this.on(eventType, cb), eventType, options);
  }

  // ── Composite / video members ──────────────────────────────────────────

  composite(parentCacheKey: string): CompositeEntry {
    const entry = this._cache.composite(parentCacheKey);
    const members = entry.members();
    return {
      parentCacheKey,
      async write(memberId, data, ttlSec) {
        // `-1` is the cross-binding "inherit" sentinel, like omitting it.
        await members.write(memberId, toArrayBuffer(data), ttlSec != null && ttlSec >= 0 ? { ttl: ttlSec } : undefined);
      },
      read: (memberId) => members.read(memberId),
      has: (memberId) => members.has(memberId),
      async list(): Promise<CompositeMemberInfo[]> {
        // The core lists `{ id, size, present }`; its offsets are an internal
        // RangeStore detail, so a member reads as starting at 0.
        return (await members.list()).map((m) => ({ id: m.id, offset: 0, length: m.size, present: m.present }));
      },
      evict: (memberId) => members.evict(memberId),
      writeChunk: (offset, data) => entry.writeChunk(offset, toArrayBuffer(data)),
      readChunk: (offset, length) => entry.readChunk(offset, length),
      ranges: () => entry.ranges(),
      evictChunk: (offset, length) => entry.evictChunk(offset, length),
    };
  }

  async createVideoMemberStore(config: VideoMemberStoreConfig = {}): Promise<VideoMemberStore> {
    const store = new CoreVideoMemberStore({
      cache: this._cache,
      format: config.format === 'hls' || config.format === 'dash' ? config.format : undefined,
      // Parent-entry request defaults ride along: the core applies them to the
      // parent composite entry the first time a member lands.
      options: {
        strategy: config.strategy,
        headers: config.headers,
        includeQueryString: config.includeQueryString,
        cacheKey: config.cacheKey,
        manifestTtl: config.manifestTtl,
        segmentTtl: config.segmentTtl,
        keyTtl: config.keyTtl,
        videoEvictionMode: config.videoEvictionMode,
        chunkSizeBytes: config.chunkSizeBytes,
        ttl: config.ttl,
        tags: config.tags,
        pinned: config.pinned,
        priority: config.priority,
        credentials: config.credentials,
        version: config.version,
        ignoreServerHeaders: config.ignoreServerHeaders,
        retry: config.retry,
      } as ConstructorParameters<typeof CoreVideoMemberStore>[0]['options'],
    });
    return {
      note: async (url, isManifest = false) => store.note(url, isManifest),
      getParentCacheKey: async () => store.parentCacheKey ?? '',
      memberId: async (url, range) => store.memberId(url, range),
      read: (url, range) => store.read(url, range),
      write: async (url, data, kind = 'segment', range) => {
        await store.write(url, toArrayBuffer(data), kind, range);
      },
      fetchThrough: (url, kind = 'segment', range) => store.fetchThrough(url, kind, { range }),
      signUrl: (url, forceRefresh = false) => store.signUrl(url, forceRefresh),
      invalidateSignedUrl: async (url) => store.invalidateSignedUrl(url),
      // Nothing native to release: the store is collected once dropped.
      close: async () => {},
    };
  }

  // ── Streaming ──────────────────────────────────────────────────────────

  prefetchStream(url: string, options: StreamingSessionOptions = {}): Promise<void> {
    return this._cache.prefetchStream(url, toCoreStream(options));
  }

  async warmVideoSection(url: string, options: WarmVideoSectionOptions = {}): Promise<WarmVideoSectionResult> {
    const hasWindow =
      typeof options.fromSeconds === 'number' &&
      typeof options.toSeconds === 'number' &&
      options.toSeconds > options.fromSeconds;
    const res = await this._cache.warmVideoSection(url, {
      bitrate: options.bitrate ?? 'highest',
      format: options.format,
      ...(hasWindow ? { fromSeconds: options.fromSeconds, toSeconds: options.toSeconds } : {}),
    });
    return { membersWarmed: res.membersWarmed, membersFailed: res.membersFailed };
  }

  // ── Player ─────────────────────────────────────────────────────────────

  /**
   * The element's route to an HTML `<video>` inside it. It streams where
   * {@link stream} exists and otherwise downloads then plays, saying so once in
   * the log. The native overlay's `player-position` has nothing to position
   * here - the `<video>` is laid out and clipped by CSS like any other content.
   *
   * @internal
   */
  async _openPlayer(container: HTMLElement, request: PlayerRequest): Promise<PlayerSession> {
    const playerId = `js-player-${++playerCounter}`;
    const video = document.createElement('video');
    // `height: auto` lets it collapse to its intrinsic aspect ratio inside any
    // container.
    video.style.width = '100%';
    video.style.height = 'auto';
    video.style.maxHeight = '100%';
    video.style.display = 'block';
    video.style.objectFit = 'contain';
    video.style.backgroundColor = '#000';
    // Without it iOS takes the video fullscreen on play.
    video.setAttribute('playsinline', '');
    video.controls = true;
    // Before any play(), so `muted` is in place for autoplay policies.
    if (request.muted != null) video.muted = request.muted;
    if (request.loop != null) video.loop = request.loop;
    if (request.volume != null) video.volume = Math.max(0, Math.min(1, request.volume));
    if (request.rate != null) video.playbackRate = request.rate;

    const wantsStream = request.playbackMode === 'stream';
    if (wantsStream && !this.stream) {
      // A manifest downloaded whole is a playlist of URLs, not a video.
      const format = request.options.format ?? (await adaptiveFormatOf(request.url));
      if (format) {
        throw new Error(
          `${format.toUpperCase()} needs MediaSource, which this WebView lacks - play it on the native engine`,
        );
      }
      this._log.info(LogEvent.configOptionDowngraded, {
        field: 'playback-mode',
        reason: 'no-media-source',
        message: 'This WebView has no MediaSource, so the JS engine downloads the video, then plays it.',
      });
    }
    const handle = wantsStream && this.stream ? await this._openStream(request) : undefined;

    let cacheKey: string;
    if (handle) {
      cacheKey = handle.cacheKey;
      const onPlayback = (evt: { currentTime?: number; duration?: number; isPlaying?: boolean }) =>
        request.onPlayback({
          playerId,
          currentTime: evt.currentTime,
          duration: evt.duration,
          isPlaying: evt.isPlaying,
          cacheKey,
        });
      handle.on('timeupdate', onPlayback);
      handle.on('playing', onPlayback);
      handle.on('pause', onPlayback);
      handle.on('ended', onPlayback);
      handle.on('error', (evt) =>
        request.onPlayback({ playerId, error: evt.error?.message ?? 'Unknown error', cacheKey }),
      );
      handle.on('cacheProgress', (evt) =>
        request.onCacheProgress({
          playerId,
          cachedBytes: evt.cachedBytes,
          totalSize: evt.totalSize ?? 0,
          percent: evt.percent ?? 0,
          ranges: evt.ranges,
          cacheKey,
        }),
      );
      container.appendChild(video);
      // Binds the feed: MSE, or `<video src>` under a service worker.
      await handle.attach(video);
    } else {
      const media = await this.get(request.url, downloadGetOptions(request));
      if (!media?.src) throw new Error('Download produced no local file');
      cacheKey = media.cacheKey;
      const emit = () =>
        request.onPlayback({
          playerId,
          currentTime: video.currentTime || 0,
          duration: Number.isFinite(video.duration) ? video.duration : 0,
          isPlaying: !video.paused && !video.ended,
          cacheKey,
        });
      for (const type of ['loadedmetadata', 'timeupdate', 'play', 'pause', 'ended']) {
        video.addEventListener(type, emit);
      }
      video.addEventListener('error', () =>
        request.onPlayback({ playerId, error: 'Video playback error', cacheKey }),
      );
      video.src = media.src;
      container.appendChild(video);
    }

    return {
      playerId,
      get cacheKey() {
        return cacheKey;
      },
      play: async () => {
        if (handle) await handle.play();
        else await video.play();
      },
      pause: async () => {
        if (handle) handle.pause();
        else video.pause();
      },
      seek: async (positionMs) => {
        if (handle) handle.seek(positionMs);
        else video.currentTime = positionMs / 1000;
      },
      setFullscreen: async (fullscreen) => {
        if (fullscreen) await video.requestFullscreen?.().catch(() => {});
        else await document.exitFullscreen?.().catch(() => {});
      },
      setMuted: async (muted) => {
        video.muted = muted;
      },
      setVolume: async (volume) => {
        video.volume = Math.max(0, Math.min(1, volume));
      },
      setRate: async (rate) => {
        video.playbackRate = rate > 0 ? rate : 1;
      },
      setLoop: async (loop) => {
        video.loop = loop;
      },
      destroy: async () => {
        if (handle) {
          handle.cancel();
        } else {
          video.pause();
          video.removeAttribute('src');
          video.load();
        }
        video.remove();
      },
    };
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private async _openStream(request: PlayerRequest): Promise<AwaitableStreamHandle> {
    const explicitCacheKey = request.options.cacheKey;
    const format = request.options.format ?? (await adaptiveFormatOf(request.url));
    // An adaptive source is a composite whose parent the member store derives
    // from the manifest URL unless a key is named; progressive video keys on
    // the URL when nothing is named.
    const cacheKey = format ? explicitCacheKey : explicitCacheKey || request.url;
    const libs = getAdaptiveLibs();
    return this._cache.stream(request.url, {
      ...toCoreStream(request.options),
      ...(request.strategy && !request.options.strategy ? { strategy: request.strategy } : {}),
      cacheKey,
      mimeType: request.mimeType,
      ...(format ? { format } : {}),
      // Ignored on the progressive path, so they cost nothing there.
      ...(libs.hls ? { hlsLib: libs.hls } : {}),
      ...(libs.dash ? { dashLib: libs.dash } : {}),
    } as CoreStreamOptions);
  }

  private _toCachedMedia(core: CoreHandle, result: CoreCachedMedia): CachedMedia {
    // Without a service worker the core mints a `blob:` URL on the handle while
    // the entry's own `src` is whatever storage could name it. Prefer the
    // handle's, unstamped, and remember it for `release()`.
    const handleSrc = core.src;
    const blobSrc = typeof handleSrc === 'string' && handleSrc.startsWith('blob:') ? handleSrc.split('#')[0] : null;
    const cacheKey = result.metadata?.cacheKey ?? core.cacheKey;
    if (blobSrc) {
      let urls = this._blobSrcs.get(cacheKey);
      if (!urls) this._blobSrcs.set(cacheKey, (urls = new Set()));
      urls.add(blobSrc);
    }
    return {
      src: blobSrc ?? result.src ?? '',
      fromCache: result.fromCache ?? false,
      sizeBytes: entryCachedBytes(result.metadata),
      cacheKey,
      data: () => result.data(),
      text: () => result.text(),
      json: <T = unknown>() => result.json<T>(),
    };
  }

  /**
   * Push a subscriber's `everyMs` onto the core's download producer, so it
   * emits that often rather than merely being filtered to it.
   */
  private _registerCadence(eventType: EventType, cacheKey: string | null, everyMs: number | undefined): () => void {
    if (eventType !== 'downloadProgress' || !(everyMs && everyMs > 0)) return () => {};
    const emitter = (this._cache as CadenceEngine)._emitter;
    if (typeof emitter?.registerProgressCadence !== 'function') return () => {};
    try {
      return emitter.registerProgressCadence(eventType, cacheKey, everyMs);
    } catch (error) {
      this._log.debug(LogEvent.configOptionDowngraded, { field: 'everyMs', error: asError(error) });
      return () => {};
    }
  }
}

function revoke(url: string): void {
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* best effort */
  }
}
