import type {
  CacheRequestOptions,
  Fetcher,
} from "../types.js";
import {
  parseHlsManifest,
} from "./manifest-parser.js";
import type {
  HlsMediaPlaylist,
  HlsMasterPlaylist,
  HlsSegment,
  HlsVariant,
  HlsStreamType,
} from "./manifest-parser.js";
import type { MediaCache } from "../media-cache.js";

export interface HlsSessionConfig {
  /** Number of segments to prefetch ahead of current playback. */
  segmentPrefetch?: number;
}

export interface HlsSession {
  /** The master playlist (if available). */
  masterPlaylist: HlsMasterPlaylist | null;
  /** The active media playlist. */
  mediaPlaylist: HlsMediaPlaylist | null;
  /** Available quality variants. */
  variants: HlsVariant[];
  /** Get segments for a given quality variant. */
  getSegments(variantUri?: string): Promise<HlsSegment[]>;
  /** Prefetch the next N segments from a given position. */
  prefetchSegments(
    cache: MediaCache,
    fromIndex: number,
    count?: number,
    options?: CacheRequestOptions
  ): Promise<void>;
  /** Refresh the media playlist (for live streams). */
  refresh(fetcher: Fetcher): Promise<void>;
  /** The stream type. */
  streamType: HlsStreamType;
}

/**
 * Create an HLS session for a manifest URL.
 * Fetches and parses the manifest, resolves variant streams,
 * and provides segment-level caching operations.
 */
export async function createHlsSession(
  manifestUrl: string,
  fetcher: Fetcher,
  config: HlsSessionConfig = {}
): Promise<HlsSession> {
  const {
    segmentPrefetch = 3,
  } = config;

  let masterPlaylist: HlsMasterPlaylist | null = null;
  let mediaPlaylist: HlsMediaPlaylist | null = null;
  let variants: HlsVariant[] = [];
  let activeVariantUrl: string = manifestUrl;

  // Fetch and parse the manifest
  const response = await fetcher(manifestUrl);
  const content = await response.text();
  const playlist = parseHlsManifest(content, manifestUrl);

  if (playlist.type === "master") {
    masterPlaylist = playlist;
    variants = playlist.variants;

    // Auto-select the first variant
    if (variants.length > 0) {
      activeVariantUrl = variants[0].uri;
      const variantResponse = await fetcher(activeVariantUrl);
      const variantContent = await variantResponse.text();
      const variantPlaylist = parseHlsManifest(variantContent, activeVariantUrl);

      if (variantPlaylist.type === "media") {
        mediaPlaylist = variantPlaylist;
      }
    }
  } else {
    mediaPlaylist = playlist;
  }

  async function getSegments(variantUri?: string): Promise<HlsSegment[]> {
    if (variantUri && variantUri !== activeVariantUrl) {
      // Fetch a different variant's segments
      const resp = await fetcher(variantUri);
      const text = await resp.text();
      const pl = parseHlsManifest(text, variantUri);
      if (pl.type === "media") return pl.segments;
      return [];
    }
    return mediaPlaylist?.segments ?? [];
  }

  async function prefetchSegments(
    cache: MediaCache,
    fromIndex: number,
    count?: number,
    options?: CacheRequestOptions
  ): Promise<void> {
    const segments = mediaPlaylist?.segments ?? [];
    const n = count ?? segmentPrefetch;
    const toFetch = segments.slice(fromIndex, fromIndex + n);

    await Promise.allSettled(
      toFetch.map((seg) =>
        cache.get(seg.uri, {
          priority: "low",
          tags: ["hls-segment"],
          ...options,
        })
      )
    );
  }

  async function refresh(newFetcher: Fetcher): Promise<void> {
    const resp = await newFetcher(activeVariantUrl);
    const text = await resp.text();
    const pl = parseHlsManifest(text, activeVariantUrl);
    if (pl.type === "media") {
      mediaPlaylist = pl;
    }
  }

  return {
    masterPlaylist,
    mediaPlaylist,
    variants,
    getSegments,
    prefetchSegments,
    refresh,
    get streamType() {
      return mediaPlaylist?.streamType ?? "vod";
    },
  };
}
