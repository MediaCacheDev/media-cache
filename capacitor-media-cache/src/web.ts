import { WebPlugin } from '@capacitor/core';

import type {
  MediaCachePlugin,
  CacheConfig,
  GetOptions,
  CacheResult,
  CacheStats,
  CacheMetrics,
  CacheEntry,
  SyncResult,
  StreamingSessionResult,
  ByteRange,
  DownloadPriority,
  VideoPrefetchStrategy,
} from './definitions';

/**
 * Web implementation of MediaCachePlugin.
 *
 * On the web this delegates to the `media-cache` npm package which provides
 * IndexedDB-backed caching, MSE video streaming, and full strategy support.
 * Ionic apps running in a browser or Android WebView get this implementation
 * automatically. iOS WKWebView has limited MSE support so native video
 * playback is handled by the iOS plugin instead.
 *
 * The implementation is intentionally kept as a thin pass-through layer so
 * that all caching logic lives in the shared `media-cache` package and stays
 * in sync with the standalone web version.
 */
export class MediaCacheWeb extends WebPlugin implements MediaCachePlugin {
  private caches = new Map<string, any>();
  private sessions = new Map<string, any>();
  private players = new Map<string, HTMLVideoElement>();
  private nextId = 1;

  private genId(prefix: string): string {
    return `${prefix}-${this.nextId++}`;
  }

  async create(options: { config: CacheConfig }): Promise<{ cacheId: string }> {
    // Dynamically import media-cache so it's not a hard dependency
    const { createMediaCache } = await import('media-cache');
    const { IndexedDBStorageAdapter } = await import('media-cache/web');

    const cfg = options.config;
    const cache = createMediaCache({
      storage: new IndexedDBStorageAdapter({
        dbName: cfg.name || 'mediacache',
      }),
      maxCacheSize: cfg.maxSizeBytes ?? 500 * 1024 * 1024,
      defaultStrategy: mapStrategy(cfg.defaultStrategy),
      defaultTTL: cfg.defaultTTL,
      concurrency: {
        maxConcurrent: cfg.maxConcurrentDownloads ?? 6,
      },
    });

    const cacheId = this.genId('cache');
    this.caches.set(cacheId, cache);
    return { cacheId };
  }

  async destroy(options: { cacheId: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    if (cache.destroy) cache.destroy();
    this.caches.delete(options.cacheId);
  }

  async get(options: {
    cacheId: string;
    url: string;
    options?: GetOptions;
  }): Promise<CacheResult> {
    const cache = this.getCache(options.cacheId);
    const opts = options.options || {};
    const result = await cache.get(options.url, {
      strategy: mapStrategy(opts.strategy),
      ttl: opts.ttl,
      cacheKey: opts.cacheKey,
      ignoreServerHeaders: opts.ignoreServerHeaders,
      integrity: opts.integrity,
      tags: opts.tags,
      headers: opts.headers,
    });
    return {
      uri: result.uri ?? '',
      fromCache: result.fromCache ?? false,
      sizeBytes: result.sizeBytes ?? 0,
      key: result.key ?? '',
    };
  }

  async has(options: { cacheId: string; key: string }): Promise<{ value: boolean }> {
    const cache = this.getCache(options.cacheId);
    const value = await cache.has(options.key);
    return { value };
  }

  async invalidate(options: { cacheId: string; key: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.invalidate(options.key);
  }

  async invalidateByTag(options: {
    cacheId: string;
    tag: string;
  }): Promise<{ count: number }> {
    const cache = this.getCache(options.cacheId);
    const count = await cache.invalidateByTag(options.tag);
    return { count: count ?? 0 };
  }

  async clear(options: { cacheId: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.clear();
  }

  async getStats(options: { cacheId: string }): Promise<CacheStats> {
    const cache = this.getCache(options.cacheId);
    const s = await cache.stats();
    return {
      totalSize: s.totalSize ?? 0,
      maxSize: s.maxSize ?? 0,
      entryCount: s.entryCount ?? 0,
      usagePercent: s.usagePercent ?? 0,
      activeDownloads: s.activeDownloads ?? 0,
      queuedDownloads: s.queuedDownloads ?? 0,
    };
  }

  async getMetrics(options: { cacheId: string }): Promise<CacheMetrics> {
    const cache = this.getCache(options.cacheId);
    const m = await cache.metrics();
    return {
      totalRequests: m.totalRequests ?? 0,
      cacheHits: m.cacheHits ?? 0,
      cacheMisses: m.cacheMisses ?? 0,
      hitRate: m.hitRate ?? 0,
      totalBytesDownloaded: m.totalBytesDownloaded ?? 0,
      totalBytesServedFromCache: m.totalBytesServedFromCache ?? 0,
      bandwidthSaved: m.bandwidthSaved ?? 0,
      bandwidthSavedPercent: m.bandwidthSavedPercent ?? 0,
      avgCacheLatencyMs: m.avgCacheLatencyMs ?? 0,
      avgNetworkLatencyMs: m.avgNetworkLatencyMs ?? 0,
      totalErrors: m.totalErrors ?? 0,
      failedDownloads: m.failedDownloads ?? 0,
      activeDownloads: m.activeDownloads ?? 0,
      completedDownloads: m.completedDownloads ?? 0,
    };
  }

  async resetMetrics(options: { cacheId: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    if (cache.resetMetrics) cache.resetMetrics();
  }

  async listAll(options: { cacheId: string }): Promise<{ entries: CacheEntry[] }> {
    const cache = this.getCache(options.cacheId);
    const list = await cache.list();
    const entries: CacheEntry[] = (list ?? []).map((e: any) => ({
      key: e.key ?? '',
      url: e.url ?? '',
      totalSize: e.totalSize ?? 0,
      cachedBytes: e.cachedBytes ?? 0,
      complete: e.complete ?? false,
      createdAt: e.createdAt ?? 0,
      lastAccessedAt: e.lastAccessedAt ?? 0,
      expiresAt: e.expiresAt ?? 0,
    }));
    return { entries };
  }

  async sync(options: {
    cacheId: string;
    removeOrphans?: boolean;
  }): Promise<SyncResult> {
    const cache = this.getCache(options.cacheId);
    if (cache.sync) {
      const r = await cache.sync({ removeOrphans: options.removeOrphans ?? true });
      return {
        orphanedEntries: r.orphanedEntries ?? 0,
        orphanedFiles: r.orphanedFiles ?? 0,
        removedFiles: r.removedFiles ?? 0,
      };
    }
    return { orphanedEntries: 0, orphanedFiles: 0, removedFiles: 0 };
  }

  async enqueueDownload(options: {
    cacheId: string;
    key: string;
    url: string;
    rangeStart?: number;
    rangeEnd?: number;
    priority?: DownloadPriority;
  }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.enqueueDownload(options.key, options.url, {
      rangeStart: options.rangeStart,
      rangeEnd: options.rangeEnd,
      priority: options.priority,
    });
  }

  async cancelDownload(options: { cacheId: string; key: string }): Promise<void> {
    const cache = this.getCache(options.cacheId);
    await cache.cancelDownload(options.key);
  }

  async createStreamingSession(options: {
    cacheId: string;
    key: string;
    url: string;
    prefetchStrategy?: VideoPrefetchStrategy;
  }): Promise<StreamingSessionResult> {
    const cache = this.getCache(options.cacheId);
    const session = await cache.createStreamingSession?.(
      options.key,
      options.url,
      options.prefetchStrategy ?? 'progressive',
    );
    const sessionId = this.genId('session');
    this.sessions.set(sessionId, session);
    return { sessionId };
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
    start: number;
    end: number;
  }): Promise<void> {
    const session = this.sessions.get(options.sessionId);
    if (session?.requestRange) session.requestRange(options.start, options.end);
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
    const cache = this.getCache(options.cacheId);
    if (cache.getBufferedRanges) {
      const ranges = await cache.getBufferedRanges(options.key);
      return { ranges: ranges ?? [] };
    }
    return { ranges: [] };
  }

  // Web video playback uses a standard <video> element
  async playVideo(options: {
    cacheId: string;
    url: string;
    prefetchStrategy?: VideoPrefetchStrategy;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }): Promise<{ playerId: string }> {
    const video = document.createElement('video');
    video.src = options.url;
    video.style.position = 'fixed';
    video.style.left = `${options.x ?? 0}px`;
    video.style.top = `${options.y ?? 0}px`;
    video.style.width = `${options.width ?? 320}px`;
    video.style.height = `${options.height ?? 180}px`;
    video.style.zIndex = '10000';
    video.style.backgroundColor = '#000';
    video.setAttribute('playsinline', '');
    video.controls = true;
    document.body.appendChild(video);
    video.play().catch(() => {});

    const playerId = this.genId('player');
    this.players.set(playerId, video);
    return { playerId };
  }

  async pauseVideo(options: { playerId: string }): Promise<void> {
    this.players.get(options.playerId)?.pause();
  }

  async resumeVideo(options: { playerId: string }): Promise<void> {
    this.players.get(options.playerId)?.play();
  }

  async seekVideo(options: { playerId: string; positionMs: number }): Promise<void> {
    const video = this.players.get(options.playerId);
    if (video) video.currentTime = options.positionMs / 1000;
  }

  async destroyVideo(options: { playerId: string }): Promise<void> {
    const video = this.players.get(options.playerId);
    if (video) {
      video.pause();
      video.remove();
      this.players.delete(options.playerId);
    }
  }

  private getCache(cacheId: string): any {
    const cache = this.caches.get(cacheId);
    if (!cache) throw new Error(`Cache ${cacheId} not found. Call create() first.`);
    return cache;
  }
}

function mapStrategy(
  s?: string,
): string | undefined {
  if (!s) return undefined;
  const map: Record<string, string> = {
    'cache-first': 'cache-first',
    'network-first': 'network-first',
    'stale-while-revalidate': 'stale-while-revalidate',
    'cache-only': 'cache-only',
    'network-only': 'network-only',
  };
  return map[s] ?? s;
}
