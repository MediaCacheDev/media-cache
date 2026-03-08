import type {
  MediaCachePlugin,
  PluginContext,
  MediaCache,
  CacheRequestOptions,
  Fetcher,
} from "../types.js";
import { parseDashMpd } from "./mpd-parser.js";
import type {
  DashMpd,
  DashRepresentation,
  DashSegment,
} from "./mpd-parser.js";

export interface DashPluginConfig {
  segmentPrefetch?: number;
  segmentTtl?: number;
  manifestTtl?: number;
}

export interface DashSession {
  mpd: DashMpd;
  /** All representations across all periods and adaptation sets. */
  representations: DashRepresentation[];
  /** Get segments for a specific representation by ID. */
  getSegments(representationId: string): DashSegment[];
  /** Get video representations sorted by bandwidth. */
  getVideoRepresentations(): DashRepresentation[];
  /** Get audio representations sorted by bandwidth. */
  getAudioRepresentations(): DashRepresentation[];
  /** Prefetch the next N segments of a representation. */
  prefetchSegments(
    cache: MediaCache,
    representationId: string,
    fromIndex: number,
    count?: number,
    options?: CacheRequestOptions
  ): Promise<void>;
  /** Refresh the MPD manifest. */
  refresh(fetcher: Fetcher): Promise<void>;
}

/**
 * Create a DASH plugin for MediaCache.
 */
export function dashPlugin(config: DashPluginConfig = {}): MediaCachePlugin {
  return {
    name: "media-cache-dash",

    async cacheKeyWillResolve(_context: PluginContext, key: string) {
      return key;
    },
  };
}

/**
 * Create a DASH session for an MPD manifest URL.
 */
export async function createDashSession(
  manifestUrl: string,
  fetcher: Fetcher,
  config: DashPluginConfig = {}
): Promise<DashSession> {
  const { segmentPrefetch = 3 } = config;

  let mpd: DashMpd;

  const response = await fetcher(manifestUrl);
  const content = await response.text();
  mpd = parseDashMpd(content, manifestUrl);

  const representations: DashRepresentation[] = [];
  for (const period of mpd.periods) {
    for (const as of period.adaptationSets) {
      for (const rep of as.representations) {
        representations.push(rep);
      }
    }
  }

  function getSegments(representationId: string): DashSegment[] {
    const rep = representations.find((r) => r.id === representationId);
    return rep?.segments ?? [];
  }

  function getVideoRepresentations(): DashRepresentation[] {
    const result: DashRepresentation[] = [];
    for (const period of mpd.periods) {
      for (const as of period.adaptationSets) {
        const isVideo =
          as.mimeType?.startsWith("video/") ||
          as.contentType === "video";
        if (isVideo) {
          result.push(...as.representations);
        }
      }
    }
    return result.sort((a, b) => a.bandwidth - b.bandwidth);
  }

  function getAudioRepresentations(): DashRepresentation[] {
    const result: DashRepresentation[] = [];
    for (const period of mpd.periods) {
      for (const as of period.adaptationSets) {
        const isAudio =
          as.mimeType?.startsWith("audio/") ||
          as.contentType === "audio";
        if (isAudio) {
          result.push(...as.representations);
        }
      }
    }
    return result.sort((a, b) => a.bandwidth - b.bandwidth);
  }

  async function prefetchSegments(
    cache: MediaCache,
    representationId: string,
    fromIndex: number,
    count?: number,
    options?: CacheRequestOptions
  ): Promise<void> {
    const segments = getSegments(representationId);
    const n = count ?? segmentPrefetch;
    const toFetch = segments.slice(fromIndex, fromIndex + n);

    await Promise.allSettled(
      toFetch.map((seg) =>
        cache.get(seg.uri, {
          priority: "low",
          tags: ["dash-segment"],
          ...options,
        })
      )
    );
  }

  async function refresh(newFetcher: Fetcher): Promise<void> {
    const resp = await newFetcher(manifestUrl);
    const text = await resp.text();
    mpd = parseDashMpd(text, manifestUrl);
  }

  return {
    mpd,
    representations,
    getSegments,
    getVideoRepresentations,
    getAudioRepresentations,
    prefetchSegments,
    refresh,
  };
}
