/**
 * Shaka Player cache filter - transparent caching for HLS and DASH streams.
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

import type {
  CacheStrategy,
  CacheRequestOptions,
} from "../types.js";
import { VideoMemberStore } from "../video/video-member-store.js";
import { asError } from "../errors.js";
import { logOf } from "../logging/index.js";
import type { MediaCache } from "../media-cache.js";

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
  /** Optional filter - return false to skip caching for a URL. */
  shouldCache?: (url: string) => boolean;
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
   * version, priority, pinned, retry, storageMode, …). The filter's own knobs
   * (strategy / TTLs / includeQuery) override matching fields.
   */
  cacheOptions?: CacheRequestOptions;
}

// ─── Main ─────────────────────────────────────────────────────

const MANIFEST_EXTENSIONS = /\.(mpd|m3u8)(\?|$)/i;

function defaultClassifyRequest(url: string): "manifest" | "segment" {
  return MANIFEST_EXTENSIONS.test(url) ? "manifest" : "segment";
}

/**
 * Attach cache filters to a Shaka Player instance.
 * Returns a detach function that unregisters both filters.
 *
 * Every request for one stream is stored as a **member** under a single
 * composite entry keyed by the manifest URL (shared with the warm path), instead
 * of a separate cache entry per segment. Shaka covers both HLS and DASH.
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

  const log = logOf(cache).child({ plugin: "shaka" });

  const store = new VideoMemberStore({
    cache,
    options: {
      ...config.cacheOptions,
      strategy: config.strategy ?? config.cacheOptions?.strategy,
      includeQueryString: config.cacheOptions?.includeQueryString ?? includeQuery,
      manifestTtl,
      segmentTtl,
    },
  });

  const engine = player.getNetworkingEngine();
  if (!engine) {
    throw new Error("[MediaCache/Shaka] Player has no NetworkingEngine - was it destroyed?");
  }

  const blobUrlMap = new Map<string, string>();
  // signed fetch URI → stable (unsigned) URI, so a signed miss still caches
  // under the stable member id once the response comes back.
  const signedUriMap = new Map<string, string>();

  async function requestFilter(_type: number, request: ShakaRequest): Promise<void> {
    if (!request.uris.length) return;
    const originalUri = request.uris[0];
    store.note(originalUri, classifyRequest(originalUri) === "manifest");

    const cacheable = !shouldCache || shouldCache(originalUri);
    if (cacheable && store.shouldReadCache) {
      try {
        const data = await store.read(originalUri);
        if (data) {
          const blob = new Blob([data]);
          const blobUrl = URL.createObjectURL(blob);
          blobUrlMap.set(blobUrl, originalUri);
          request.uris = [blobUrl];
          log.debug("video.segment_served", { url: originalUri, bytes: data.byteLength });
          return;
        }
      } catch (err) {
        log.warn("storage.read_failed", {
          reason: "integration-read",
          url: originalUri,
          error: asError(err),
        });
      }
    }

    // Cache miss → sign the outgoing fetch URI (resolver: item → cache config).
    const signed = await store.signUrl(originalUri);
    if (signed !== originalUri) {
      signedUriMap.set(signed, originalUri);
      request.uris = [signed, ...request.uris.slice(1)];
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

    // Restore the stable URI for a signed request before caching under it.
    const signedOriginal =
      signedUriMap.get(response.uri) ??
      (response.originalUri ? signedUriMap.get(response.originalUri) : undefined);
    if (signedOriginal) {
      signedUriMap.delete(response.uri);
      if (response.originalUri) signedUriMap.delete(response.originalUri);
      response.uri = signedOriginal;
      response.originalUri = signedOriginal;
    }

    // Auth failure on a signed fetch → drop the cached signature so the player's
    // retry re-resolves a fresh one (best-effort; the player owns the retry).
    if (response.status === 401 || response.status === 403) {
      log.warn("signed_url.expired", {
        reason: "player-fetch-rejected",
        url: response.originalUri || response.uri,
        httpStatus: response.status,
      });
      store.invalidateSignedUrl(response.originalUri || response.uri);
      return;
    }

    if (!store.shouldWriteCache) return;

    const uri = response.originalUri || response.uri;
    if (shouldCache && !shouldCache(uri)) return;
    if (!response.data || response.data.byteLength === 0) return;

    const kind = classifyRequest(uri);
    store.note(uri, kind === "manifest");
    try {
      await store.write(uri, response.data, kind);
    } catch (err) {
      log.warn("cache.store_skipped", { reason: "write-failed", url: uri, error: asError(err) });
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
    signedUriMap.clear();
  };
}
