/**
 * hls.js CacheLoader - routes all HLS segment and manifest fetches through MediaCache.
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

import type { CacheRequestOptions, StrategyOption } from "../types.js";
import {
  VideoMemberStore,
  type VideoMemberStoreConfig,
} from "../video/video-member-store.js";
import type { MediaCache } from "../media-cache.js";
import { utf8Decode } from "../utf8.js";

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
  /** Strip query-string from the cache key (default: false - keep it). */
  stripQuery?: boolean;
  /** Cache strategy for this video. Merged into cacheOptions.strategy. */
  strategy?: StrategyOption;
  /** Extra options forwarded to every `cache.get()` call. */
  cacheOptions?: CacheRequestOptions;
  /**
   * Notified after each cached member lands. Forwarded verbatim to the
   * member store - see `VideoMemberStoreConfig.onMemberWritten`. This is how
   * `createAdaptiveStream` produces `cacheProgress` for a stream whose buffers
   * hls.js owns.
   */
  onMemberWritten?: VideoMemberStoreConfig["onMemberWritten"];
}

// ─── hls.js Loader types (inlined to avoid a hard dependency) ─

export interface HlsLoaderContext {
  url: string;
  responseType: string;
  fromBytes?: number;
  toBytes?: number;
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

/** An instance of the loader class {@link createHlsCacheLoader} returns: hls.js's Loader contract. */
export interface HlsCacheLoader {
  context: HlsLoaderContext | null;
  stats: HlsLoaderStats;
  load(context: HlsLoaderContext, loaderConfig: HlsLoaderConfig, callbacks: HlsLoaderCallbacks): void;
  abort(): void;
  destroy(): void;
  getCacheAge(): number | null;
  getResponseHeader(name: string): string | null;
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
 * Returns a *class* (not an instance) - pass it to `new Hls({ loader: … })`.
 */
export function createHlsCacheLoader(config: HlsCacheLoaderConfig): new () => HlsCacheLoader {
  const {
    cache,
    manifestTtl = 10,
    segmentTtl = 3600,
    keyTtl = 86400,
    stripQuery = false,
    strategy,
  } = config;

  // One composite entry per video - every manifest/playlist/segment/key request
  // is a member under the master-manifest parent key (shared with the warm path).
  // The full `cacheOptions` set is forwarded to `cache.composite`; the loader's
  // own knobs (strategy / TTLs / stripQuery) override matching fields.
  const store = new VideoMemberStore({
    cache,
    format: "hls",
    options: {
      ...config.cacheOptions,
      strategy: strategy ?? config.cacheOptions?.strategy,
      includeQueryString: config.cacheOptions?.includeQueryString ?? !stripQuery,
      manifestTtl,
      segmentTtl,
      keyTtl,
    },
    onMemberWritten: config.onMemberWritten,
  });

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
      // The master manifest defines the video's parent key; media playlists,
      // segments and keys become members under it. A lone playlist/segment/key
      // load (no master) still establishes a single-entry parent of its own.
      store.note(context.url, context.type === "manifest");

      // hls.js sets fromBytes=toBytes=0 on non-BYTERANGE fragments - only a
      // non-empty span is a real byte-range request.
      const range =
        context.fromBytes !== undefined &&
        context.toBytes !== undefined &&
        context.toBytes > context.fromBytes
          ? { fromBytes: context.fromBytes, toBytes: context.toBytes }
          : undefined;

      store
        .fetchThrough(context.url, kind, {
          signal: this._abortController.signal,
          range,
        })
        .then((data) => {
          if (this._destroyed || this.stats.aborted) return;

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
              : utf8Decode(data),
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
