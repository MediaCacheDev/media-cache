/**
 * The one place a JS-core {@link CacheEntry} is translated into the entry shape
 * the SDK facades expose.
 *
 * It lives in the core because it is the core's own storage layout being
 * translated. It used to live in the bindings - `metadataToEntry` in
 * `react-native/js-media-cache.ts` and `serializeJsEntry` in the Capacitor web
 * shim - which meant two hand-written mappings that were supposed to agree and
 * did not. The RN one filled 9 of the 15 fields RN's public `CacheEntry`
 * declares, so `requestDefaults`, `filename`, `chunkIndex`, `chunkCount`,
 * `cachedChunkCount` and `videoEvictionMode` were absent on web and nothing
 * said so. See `docs/js-facade-entry-mapping.md`.
 *
 * The field names differ from the core's own because the facades follow the
 * native cores' vocabulary (`cachedBytes`, `totalSize`) rather than the JS
 * core's (`bytesReceived`, `totalBytes`). Translating in one direction, once,
 * is the point of this module.
 */
import type { CacheEntry, RequestDefaults, RetryConfig, VideoShape } from "./types.js";

/**
 * The entry shape the facades return from `getEntry()` / `listAll()`.
 *
 * Structurally compatible with the `CacheEntry` declared by
 * `media-cache-react-native` and `media-cache-capacitor`; neither is imported
 * here because the core does not depend on its own bindings.
 */
export interface FacadeCacheEntry {
  cacheKey: string;
  url: string;
  totalSize: number;
  cachedBytes: number;
  complete: boolean;
  createdAt: number;
  lastAccessedAt: number;
  /** 0 rather than null when the entry never expires, matching the bridges. */
  expiresAt: number;
  pinned: boolean;
  /**
   * A property of the entry, not a request default - an item carries tags
   * regardless of what request shape created it. Top-level here because that
   * is where both cores keep it, and where Kotlin's facade already exposes it.
   */
  tags: string[];
  chunkIndex?: number;
  /**
   * Expected chunk total. Always undefined from this mapper - the JS core
   * tracks only the chunks it has, not how many to expect. Declared because
   * the facades promise it and the native cores fill it.
   */
  chunkCount?: number;
  cachedChunkCount?: number;
  videoEvictionMode?: VideoShape;
  filename?: string;
  requestDefaults: RequestDefaults;
}

/**
 * Bytes actually cached, as the native `cachedBytes` reports it.
 *
 * `bytesReceived` is the progress counter, so it is the right answer whenever
 * one was kept. An entry stored in a single write never counted progress and
 * carries only `size`; reporting 0 for one of those makes a fully cached entry
 * look empty.
 */
export function entryCachedBytes(
  // Deliberately partial: callers reach this from a bridge boundary where the
  // entry may be a wire object with either field missing, which is the case
  // the fallback chain exists for.
  e: { bytesReceived?: number | null; size?: number | null } | null | undefined,
): number {
  return e?.bytesReceived ?? e?.size ?? 0;
}

/** Regroup an entry's persisted request options into the facade envelope. */
export function toRequestDefaults(e: CacheEntry): RequestDefaults {
  // `refetchable` is derived, not stored: an entry with no URL cannot be
  // refetched, which is the case a URL-less `put()` creates.
  const rd: RequestDefaults = { refetchable: !!e.url };
  if (e.strategy) rd.strategy = e.strategy;
  if (e.priority) rd.priority = e.priority;
  if (typeof e.ignoreServerHeaders === "boolean") {
    rd.ignoreServerHeaders = e.ignoreServerHeaders;
  }
  if (typeof e.includeQueryString === "boolean") {
    rd.includeQueryString = e.includeQueryString;
  }
  if (e.credentials) rd.credentials = e.credentials;
  if (e.naming) rd.naming = e.naming;
  if (e.version) rd.version = e.version;
  if (e.headers && Object.keys(e.headers).length > 0) rd.headers = { ...e.headers };
  // A spread would leave the `transport` / `http` lanes aliased to the live
  // entry, so a caller adjusting one would reach into the cache's own metadata.
  // Round-tripped rather than hand-copied because the lanes nest further
  // (`http.perStatusCode`), and because JSON is already this field's wire form
  // on every native bridge (`retry_config_json`).
  if (e.retry) rd.retry = JSON.parse(JSON.stringify(e.retry)) as RetryConfig;
  return rd;
}

/** Translate a core entry into the shape the facades hand to callers. */
export function toFacadeEntry(e: CacheEntry): FacadeCacheEntry {
  return {
    cacheKey: e.cacheKey ?? "",
    url: e.url ?? "",
    totalSize: e.totalBytes ?? e.size ?? 0,
    cachedBytes: entryCachedBytes(e),
    complete: e.complete ?? false,
    createdAt: e.createdAt ?? 0,
    lastAccessedAt: e.lastAccessedAt ?? 0,
    expiresAt: e.expiresAt ?? 0,
    pinned: e.pinned ?? false,
    tags: e.tags ? [...e.tags] : [],
    chunkIndex: e.chunkIndex,
    // The packed chunk table is authoritative for what is cached (design §6),
    // so this is a count of it rather than a stored counter. `chunkCount` - the
    // *expected* total the native cores carry - has no JS-core equivalent: the
    // table only knows what arrived. Left undefined rather than guessed at;
    // both fields read `undefined` before this mapper existed, the difference
    // is that now only one of them does, and on purpose.
    cachedChunkCount: e.chunks ? Object.keys(e.chunks).length : undefined,
    videoEvictionMode: e.videoEvictionMode,
    filename: e.filename,
    requestDefaults: toRequestDefaults(e),
  };
}
