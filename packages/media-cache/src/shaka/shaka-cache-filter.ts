/**
 * Shaka Player cache filter — transparent caching for HLS and DASH streams.
 *
 * Uses Shaka's per-player `NetworkingEngine` request and response filters.
 *
 * - Request filter: checks cache for the URI; on a hit, rewrites the URI list
 *   to a blob URL backed by cached data (instant, no network round-trip).
 * - Response filter: caches every successful network response and revokes
 *   any blob URLs created by the request filter.
 *
 * Shaka Player handles both HLS and DASH, so this single adapter covers all
 * streaming formats that Shaka supports.
 *
 * Usage:
 *   import shaka from "shaka-player";
 *   import { attachShakaCacheFilter } from "media-cache/shaka";
 *
 *   const player = new shaka.Player(videoElement);
 *   const detach = attachShakaCacheFilter(player, cache);
 *   await player.load(manifestUrl);
 *
 *   // Later:
 *   detach();
 */

import type { MediaCache, StorageAdapter, CacheStrategy } from "../types.js";
import { normalizeUrl } from "../cache-key.js";
import { createNamespacedLogger } from "../log.js";

const log = createNamespacedLogger("shaka-cache-filter");

// ─── Shaka types (inlined to avoid hard dependency) ───────────

export interface ShakaRequest {
  uris: string[];
  method: string;
  headers: Record<string, string>;
  body: ArrayBuffer | null;
  allowCrossSiteCredentials?: boolean;
}

export interface ShakaResponse {
  uri: string;
  originalUri: string;
  data: ArrayBuffer;
  headers: Record<string, string>;
  status?: number;
  timeMs?: number;
  fromCache?: boolean;
}

export interface ShakaNetworkingEngine {
  registerRequestFilter(filter: (type: number, request: ShakaRequest) => Promise<void> | void): void;
  registerResponseFilter(filter: (type: number, response: ShakaResponse) => Promise<void> | void): void;
  unregisterRequestFilter(filter: (type: number, request: ShakaRequest) => Promise<void> | void): void;
  unregisterResponseFilter(filter: (type: number, response: ShakaResponse) => Promise<void> | void): void;
}

export interface ShakaPlayer {
  getNetworkingEngine(): ShakaNetworkingEngine | null;
}

// ─── Config ───────────────────────────────────────────────────

export interface ShakaCacheFilterConfig {
  /** Include query string in cache keys (default: true). */
  includeQuery?: boolean;
  /** Optional filter — return false to skip caching for a URL. */
  shouldCache?: (url: string) => boolean;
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
  return `shaka:${normalizeUrl(url, includeQuery)}`;
}

// ─── Main ─────────────────────────────────────────────────────

const MANIFEST_EXTENSIONS = /\.(mpd|m3u8)(\?|$)/i;

function defaultClassifyRequest(url: string): "manifest" | "segment" {
  return MANIFEST_EXTENSIONS.test(url) ? "manifest" : "segment";
}

/**
 * Attach cache filters to a Shaka Player instance.
 * Returns a detach function that unregisters both filters.
 */
export function attachShakaCacheFilter(
  player: ShakaPlayer,
  cache: MediaCache,
  config: ShakaCacheFilterConfig = {},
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

  const engine = player.getNetworkingEngine();
  if (!engine) {
    throw new Error("[MediaCache/Shaka] Player has no NetworkingEngine — was it destroyed?");
  }

  const blobUrlMap = new Map<string, string>();

  async function requestFilter(_type: number, request: ShakaRequest): Promise<void> {
    if (!shouldReadCache) return;
    if (!request.uris.length) return;

    const originalUri = request.uris[0];
    if (shouldCache && !shouldCache(originalUri)) return;

    const key = cacheKey(originalUri, includeQuery);

    try {
      const data = await storage.read(key);
      if (data) {
        const blob = new Blob([data]);
        const blobUrl = URL.createObjectURL(blob);
        blobUrlMap.set(blobUrl, originalUri);
        request.uris = [blobUrl];
        log.debug("cache hit:", key);
      }
    } catch {
      // Cache read failed — proceed with the original URI.
    }
  }

  async function responseFilter(_type: number, response: ShakaResponse): Promise<void> {
    const mapped = blobUrlMap.get(response.uri);
    if (mapped) {
      URL.revokeObjectURL(response.uri);
      blobUrlMap.delete(response.uri);
      response.uri = mapped;
      response.fromCache = true;
      return;
    }

    if (!shouldWriteCache) return;

    const uri = response.originalUri || response.uri;
    if (shouldCache && !shouldCache(uri)) return;
    if (!response.data || response.data.byteLength === 0) return;

    const key = cacheKey(uri, includeQuery);
    try {
      const kind = classifyRequest(uri);
      const ttl = kind === "manifest" ? manifestTtl : segmentTtl;
      const tags = kind === "manifest" ? ["shaka-manifest"] : ["shaka-segment"];

      await cache.put(uri, response.data, { cacheKey: key, ttl, tags });
      log.debug("cached:", key, `(${response.data.byteLength} bytes)`);
    } catch {
      // Cache write failed — non-critical.
    }
  }

  engine.registerRequestFilter(requestFilter);
  engine.registerResponseFilter(responseFilter);

  return () => {
    engine.unregisterRequestFilter(requestFilter);
    engine.unregisterResponseFilter(responseFilter);
    for (const blobUrl of blobUrlMap.keys()) {
      URL.revokeObjectURL(blobUrl);
    }
    blobUrlMap.clear();
  };
}
