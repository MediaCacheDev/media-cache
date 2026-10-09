import { MediaCacheError } from "./errors.js";
import type {
  CacheEntry,
  CacheRequestOptions,
  RevalidateResult,
  RevalidateUnsupportedReason,
} from "./types.js";

/**
 * Why `entry` can't be revalidated, or `null` when it can. Mirrors
 * `revalidateUnsupportedReason` in the C++ core, check for check.
 *
 * A plain file that was filled by ranges and has since completed is
 * supported: by then nothing tells it apart from a whole-file download.
 */
export function revalidateUnsupportedReason(entry: CacheEntry): RevalidateUnsupportedReason | null {
  if (entry.parentCacheKey || (entry.chunkIndex !== undefined && entry.chunkIndex >= 0)) {
    return "member";
  }
  if (entry.chunkType === "progressive" || entry.videoStorageMode || entry.videoEvictionMode) {
    return "video";
  }
  const t = entry.chunkType;
  if (t === "hls" || t === "dash" || t === "composite") return "composite";
  if (entry.chunks && Object.keys(entry.chunks).length > 0) return "composite";
  if (!entry.complete) return "partial";
  return null;
}

/**
 * The request that stored `entry`, as far as the entry remembers it.
 *
 * A 200 replaces the row with one built from these options, so everything the
 * entry carries beyond its validators has to ride in on them. The TTL stays
 * out: the response's cache headers decide the new lifetime, else the cache
 * default - the same rule as a background SWR refresh.
 */
export function replayedRequest(entry: CacheEntry, signal?: AbortSignal): CacheRequestOptions {
  return {
    strategy: entry.strategy,
    tags: entry.tags,
    version: entry.version ?? undefined,
    filename: entry.filename,
    pinned: entry.pinned,
    priority: entry.priority,
    credentials: entry.credentials,
    retry: entry.retry,
    ignoreServerHeaders: entry.ignoreServerHeaders,
    includeQueryString: entry.includeQueryString,
    naming: entry.naming,
    signal,
  };
}

export function revalidateFailure(cacheKey: string, error: Error): RevalidateResult {
  if (error instanceof MediaCacheError) {
    return { status: "failed", cacheKey, error, errorCode: error.code };
  }
  return { status: "failed", cacheKey, error };
}
