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
 *
 * When registered via `plugins: [dashPlugin()]`, the plugin:
 * - Tags MPD manifest vs. segment entries for bulk invalidation
 * - Applies separate TTLs to manifests and segments
 */
export function dashPlugin(config: DashPluginConfig = {}): MediaCachePlugin {
  const {
    segmentTtl = 3600,
    manifestTtl = 60,
  } = config;

  function isManifest(url: string): boolean {
    const path = url.split("?")[0];
    return path.endsWith(".mpd");
  }

  return {
    name: "media-cache-dash",

    async cacheKeyWillResolve(_context: PluginContext, key: string) {
      return key;
    },

    async downloadWillStart(context: PluginContext) {
      if (isManifest(context.url)) {
        context.options.ttl ??= manifestTtl;
        context.options.tags = [...(context.options.tags ?? []), "dash-manifest"];
      } else if (context.url.includes(".m4s") || context.url.includes(".mp4") || context.url.includes("Segment")) {
        context.options.ttl ??= segmentTtl;
        context.options.tags = [...(context.options.tags ?? []), "dash-segment"];
      }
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
