/**
 * hls.js CacheLoader — routes all HLS segment and manifest fetches through MediaCache.
 *
 * Implements the hls.js Loader interface so it can be passed as `config.loader`.
 * Every request hits the cache first; on a miss the cache fetches from the network,
 * stores the response, and returns it to hls.js in a single round-trip.  No
 * double-caching: hls.js never touches the network directly.
 *
 * Usage:
 *   import Hls from "hls.js";
 *   import { createHlsCacheLoader } from "media-cache/hls";
 *
 *   const hls = new Hls({ loader: createHlsCacheLoader({ cache }) });
 *   hls.loadSource(manifestUrl);
 *   hls.attachMedia(videoElement);
 */

import type { MediaCache, StorageAdapter, Fetcher, CacheRequestOptions, CacheStrategy } from "../types.js";
import { normalizeUrl } from "../cache-key.js";
import { createNamespacedLogger } from "../log.js";

const log = createNamespacedLogger("hls-cache-loader");

// ─── Public config ────────────────────────────────────────────

export interface HlsCacheLoaderConfig {
  /** MediaCache instance whose storage and fetcher will be used. */
  cache: MediaCache;
  /** TTL in seconds for manifest / playlist responses (default: 10). */
  manifestTtl?: number;
  /** TTL in seconds for media segments (default: 3600). */
  segmentTtl?: number;
  /** TTL in seconds for encryption key responses (default: 86400). */
  keyTtl?: number;
  /** Strip query-string from the cache key (default: false — keep it). */
  stripQuery?: boolean;
  /** Cache strategy for this video. Merged into cacheOptions.strategy. */
  strategy?: CacheStrategy;
  /** Extra options forwarded to every `cache.get()` call. */
  cacheOptions?: CacheRequestOptions;
}

// ─── hls.js Loader types (inlined to avoid a hard dependency) ─

export interface HlsLoaderContext {
  url: string;
  responseType: string;
  rangeStart?: number;
  rangeEnd?: number;
  progressData?: boolean;
  type?: string;
}

export interface HlsLoaderStats {
  aborted: boolean;
  loaded: number;
  retry: number;
  total: number;
  chunkCount: number;
  bwEstimate: number;
  loading: { start: number; first: number; end: number };
  parsing: { start: number; end: number };
  buffering: { start: number; first: number; end: number };
}

export interface HlsLoaderResponse {
  url: string;
  data: ArrayBuffer | string;
}

export interface HlsLoaderCallbacks {
  onSuccess(response: HlsLoaderResponse, stats: HlsLoaderStats, context: HlsLoaderContext, networkDetails: unknown): void;
  onError(error: { code: number; text: string }, context: HlsLoaderContext, networkDetails: unknown, stats: HlsLoaderStats): void;
  onProgress?(stats: HlsLoaderStats, context: HlsLoaderContext, data: ArrayBuffer | string, networkDetails: unknown): void;
  onTimeout?(stats: HlsLoaderStats, context: HlsLoaderContext, networkDetails: unknown): void;
  onAbort?(): void;
}

export interface HlsLoaderConfig {
  maxRetry: number;
  retryDelay: number;
  maxRetryDelay: number;
  timeout: number;
  highWaterMark?: number;
}

// ─── Helpers ──────────────────────────────────────────────────

function freshStats(): HlsLoaderStats {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

const MANIFEST_TYPES = new Set(["manifest", "level", "audioTrack", "subtitle"]);

function classifyRequest(type?: string): "manifest" | "key" | "segment" {
  if (MANIFEST_TYPES.has(type ?? "")) return "manifest";
  if (type === "key") return "key";
  return "segment";
}

// ─── Factory ──────────────────────────────────────────────────

/**
 * Create an hls.js-compatible Loader constructor that routes every request
 * through a `MediaCache` instance.
 *
 * Returns a *class* (not an instance) — pass it to `new Hls({ loader: … })`.
 */
export function createHlsCacheLoader(config: HlsCacheLoaderConfig) {
  const {
    cache,
    manifestTtl = 10,
    segmentTtl = 3600,
    keyTtl = 86400,
    stripQuery = false,
    strategy,
  } = config;

  const cacheOptions: CacheRequestOptions | undefined = strategy
    ? { ...config.cacheOptions, strategy }
    : config.cacheOptions;

  const storage: StorageAdapter = cache._storage;
  const fetcher: Fetcher = cache._fetcher;

  return class CacheLoader {
    context: HlsLoaderContext | null = null;
    stats: HlsLoaderStats = freshStats();

    /** @internal */
    _abortController: AbortController | null = null;
    /** @internal */
    _destroyed = false;

    load(
      context: HlsLoaderContext,
      _loaderConfig: HlsLoaderConfig,
      callbacks: HlsLoaderCallbacks,
    ): void {
      this.context = context;
      this.stats = freshStats();
      this.stats.loading.start = performance.now();
      this._abortController = new AbortController();

      const kind = classifyRequest(context.type);
      const tag = `hls-${kind}`;
      const ttl =
        kind === "manifest" ? manifestTtl :
        kind === "key" ? keyTtl :
        segmentTtl;

      const headers: Record<string, string> = {};
      if (context.rangeStart !== undefined) {
        const end = context.rangeEnd !== undefined ? String(context.rangeEnd) : "";
        headers["Range"] = `bytes=${context.rangeStart}-${end}`;
      }

      const handle = cache.get(context.url, {
        ttl,
        tags: [tag],
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        signal: this._abortController.signal,
        ...cacheOptions,
      });

      handle
        .then(async (result) => {
          if (this._destroyed || this.stats.aborted) return;

          const data = await storage.read(result.metadata.key);
          if (!data) {
            callbacks.onError(
              { code: 0, text: "Cache storage returned null after successful get" },
              context, null, this.stats,
            );
            return;
          }

          const now = performance.now();
          this.stats.loading.first ||= now;
          this.stats.loading.end = now;
          this.stats.loaded = data.byteLength;
          this.stats.total = data.byteLength;
          this.stats.chunkCount = 1;

          const response: HlsLoaderResponse = {
            url: context.url,
            data: context.responseType === "arraybuffer"
              ? data
              : new TextDecoder().decode(data),
          };

          callbacks.onSuccess(response, this.stats, context, null);
        })
        .catch((err) => {
          if (this._destroyed || this.stats.aborted) return;
          this.stats.loading.end = performance.now();

          callbacks.onError(
            { code: 0, text: err instanceof Error ? err.message : String(err) },
            context, null, this.stats,
          );
        });
    }

    abort(): void {
      this.stats.aborted = true;
      this._abortController?.abort();
    }

    destroy(): void {
      this._destroyed = true;
      this.abort();
      this.context = null;
    }

    getCacheAge(): number | null {
      return null;
    }

    getResponseHeader(_name: string): string | null {
      return null;
    }
  };
}
