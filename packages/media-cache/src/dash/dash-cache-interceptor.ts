/**
 * dash.js cache interceptor — transparent caching for DASH streams.
 *
 * Uses dash.js v5's `addRequestInterceptor` / `addResponseInterceptor` APIs.
 *
 * - Request interceptor: checks cache for the URL; on a hit, rewrites the
 *   request URL to a blob URL backed by cached data (instant, no network).
 * - Response interceptor: caches every successful network response and revokes
 *   blob URLs created by the request interceptor.
 *
 * Usage:
 *   import dashjs from "dashjs";
 *   import { attachDashCacheInterceptor } from "media-cache/dash";
 *
 *   const player = dashjs.MediaPlayer().create();
 *   const detach = attachDashCacheInterceptor(player, cache);
 *   player.initialize(videoElement, mpdUrl, false);
 *
 *   // Later:
 *   detach();
 */

import type { MediaCache, StorageAdapter, CacheStrategy } from "../types.js";
import { normalizeUrl } from "../cache-key.js";
import { createNamespacedLogger } from "../log.js";

const log = createNamespacedLogger("dash-cache-interceptor");

// ─── dash.js types (inlined to avoid hard dependency) ─────────

export interface DashRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  credentials?: string;
  [key: string]: unknown;
}

export interface DashResponse {
  url: string;
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  data?: ArrayBuffer | string;
  [key: string]: unknown;
}

export interface DashMediaPlayer {
  addRequestInterceptor(fn: (request: DashRequest) => Promise<DashRequest>): void;
  addResponseInterceptor(fn: (response: DashResponse) => Promise<DashResponse>): void;
  removeRequestInterceptor(fn: (request: DashRequest) => Promise<DashRequest>): void;
  removeResponseInterceptor(fn: (response: DashResponse) => Promise<DashResponse>): void;
}

// ─── Config ───────────────────────────────────────────────────

export interface DashCacheInterceptorConfig {
  /** Include query string in cache keys (default: true — DASH often uses query params for segments). */
  includeQuery?: boolean;
  /** Content types to cache. Default: all. Provide a filter to skip e.g. DRM licence requests. */
  shouldCache?: (url: string, response?: DashResponse) => boolean;
  /** TTL in seconds for manifest responses. Default: 60. */
  manifestTtl?: number;
  /** TTL in seconds for segment responses. Default: undefined (no expiry). */
  segmentTtl?: number;
  /** Classify a URL as "manifest" or "segment". Default: heuristic based on file extension. */
  classifyRequest?: (url: string) => "manifest" | "segment";
  /** Cache strategy for this video. Inherits from cache.defaultStrategy if omitted. */
  strategy?: CacheStrategy;
}

// ─── Helpers ──────────────────────────────────────────────────

function cacheKey(url: string, includeQuery: boolean): string {
  return `dash:${normalizeUrl(url, includeQuery)}`;
}

// ─── Main ─────────────────────────────────────────────────────

const MANIFEST_EXTENSIONS = /\.(mpd|m3u8)(\?|$)/i;

function defaultClassifyRequest(url: string): "manifest" | "segment" {
  return MANIFEST_EXTENSIONS.test(url) ? "manifest" : "segment";
}

/**
 * Attach cache interceptors to a dash.js `MediaPlayer` instance.
 * Returns a detach function that removes both interceptors.
 */
export function attachDashCacheInterceptor(
  player: DashMediaPlayer,
  cache: MediaCache,
  config: DashCacheInterceptorConfig = {},
): () => void {
  const {
    includeQuery = true,
    shouldCache,
    manifestTtl = 60,
    segmentTtl,
    classifyRequest = defaultClassifyRequest,
  } = config;
  const effectiveStrategy: CacheStrategy = config.strategy ?? cache.defaultStrategy ?? "cache-first";
  const shouldReadCache = effectiveStrategy !== "network-first" && effectiveStrategy !== "network-only";
  const shouldWriteCache = effectiveStrategy !== "cache-only";
  const storage: StorageAdapter = cache._storage;

  const blobUrlMap = new Map<string, string>();

  async function requestInterceptor(request: DashRequest): Promise<DashRequest> {
    if (!shouldReadCache) return request;

    const key = cacheKey(request.url, includeQuery);

    try {
      const data = await storage.read(key);
      if (data) {
        const blob = new Blob([data]);
        const blobUrl = URL.createObjectURL(blob);
        blobUrlMap.set(blobUrl, request.url);
        request.url = blobUrl;
        log.debug("cache hit:", key);
      }
    } catch {
      // Cache read failed — proceed with the original URL.
    }

    return request;
  }

  async function responseInterceptor(response: DashResponse): Promise<DashResponse> {
    const originalUrl = blobUrlMap.get(response.url);
    if (originalUrl) {
      URL.revokeObjectURL(response.url);
      blobUrlMap.delete(response.url);
      response.url = originalUrl;
      return response;
    }

    if (!shouldWriteCache) return response;
    if (shouldCache && !shouldCache(response.url, response)) return response;
    if (!response.data) return response;

    const key = cacheKey(response.url, includeQuery);
    try {
      const buf = typeof response.data === "string"
        ? new TextEncoder().encode(response.data).buffer as ArrayBuffer
        : response.data;

      const kind = classifyRequest(response.url);
      const ttl = kind === "manifest" ? manifestTtl : segmentTtl;
      const tags = kind === "manifest" ? ["dash-manifest"] : ["dash-segment"];

      await cache.put(response.url, buf, { cacheKey: key, ttl, tags });
      log.debug("cached:", key, `(${buf.byteLength} bytes)`);
    } catch {
      // Cache write failed — non-critical.
    }

    return response;
  }

  player.addRequestInterceptor(requestInterceptor);
  player.addResponseInterceptor(responseInterceptor);

  return () => {
    player.removeRequestInterceptor(requestInterceptor);
    player.removeResponseInterceptor(responseInterceptor);
    for (const blobUrl of blobUrlMap.keys()) {
      URL.revokeObjectURL(blobUrl);
    }
    blobUrlMap.clear();
  };
}
