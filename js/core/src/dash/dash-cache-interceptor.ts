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

import type {
  MediaCache,
  CacheStrategy,
  CacheRequestOptions,
} from "../types.js";
import { VideoMemberStore } from "../video/video-member-store.js";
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
  /**
   * Extra options forwarded to `cache.composite` (headers, credentials, tags,
   * version, priority, pinned, retry, storageMode, …). The interceptor's own
   * knobs (strategy / TTLs / includeQuery) override matching fields.
   */
  cacheOptions?: CacheRequestOptions;
}

// ─── Main ─────────────────────────────────────────────────────

const MANIFEST_EXTENSIONS = /\.(mpd|m3u8)(\?|$)/i;

function defaultClassifyRequest(url: string): "manifest" | "segment" {
  return MANIFEST_EXTENSIONS.test(url) ? "manifest" : "segment";
}

/**
 * Attach cache interceptors to a dash.js `MediaPlayer` instance.
 * Returns a detach function that removes both interceptors.
 *
 * Every request for one stream is stored as a **member** under a single
 * composite entry keyed by the MPD URL (shared with the warm path), instead of
 * a separate cache entry per segment.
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

  const store = new VideoMemberStore({
    cache,
    format: "dash",
    options: {
      ...config.cacheOptions,
      strategy: config.strategy ?? config.cacheOptions?.strategy,
      includeQueryString: config.cacheOptions?.includeQueryString ?? includeQuery,
      manifestTtl,
      segmentTtl,
    },
  });

  const blobUrlMap = new Map<string, string>();
  // signed fetch URL → stable (unsigned) URL, so a signed miss still caches
  // under the stable member id once the response comes back.
  const signedUrlMap = new Map<string, string>();

  async function requestInterceptor(request: DashRequest): Promise<DashRequest> {
    store.note(request.url, classifyRequest(request.url) === "manifest");

    if (store.shouldReadCache) {
      try {
        const data = await store.read(request.url);
        if (data) {
          const blob = new Blob([data]);
          const blobUrl = URL.createObjectURL(blob);
          blobUrlMap.set(blobUrl, request.url);
          request.url = blobUrl;
          log.debug("cache hit:", request.url);
          return request;
        }
      } catch {
        // Cache read failed — proceed with the original URL.
      }
    }

    // Cache miss → sign the outgoing fetch URL (resolver: item → cache config).
    const signed = await store.signUrl(request.url);
    if (signed !== request.url) {
      signedUrlMap.set(signed, request.url);
      request.url = signed;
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

    // Restore the stable URL for a signed request before caching under it.
    const signedOriginal = signedUrlMap.get(response.url);
    if (signedOriginal) {
      signedUrlMap.delete(response.url);
      response.url = signedOriginal;
    }

    // Auth failure on a signed fetch → drop the cached signature so the player's
    // retry re-resolves a fresh one (best-effort; the player owns the retry).
    if (response.status === 401 || response.status === 403) {
      store.invalidateSignedUrl(response.url);
      return response;
    }

    if (!store.shouldWriteCache) return response;
    if (shouldCache && !shouldCache(response.url, response)) return response;
    if (!response.data) return response;

    const kind = classifyRequest(response.url);
    store.note(response.url, kind === "manifest");
    try {
      const buf = typeof response.data === "string"
        ? new TextEncoder().encode(response.data).buffer as ArrayBuffer
        : response.data;

      await store.write(response.url, buf, kind);
      log.debug("cached:", response.url, `(${buf.byteLength} bytes)`);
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
    signedUrlMap.clear();
  };
}
