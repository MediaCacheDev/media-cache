/**
 * Shared tags for routing streamed `<video src>` requests through a controlling
 * Service Worker when the cache key is decoupled from the (volatile) URL.
 *
 * Two pieces, used on BOTH the page (`cache.stream()` → `handle.src`) and the
 * Service Worker (request interception):
 *
 * - `MCK_QS_PARAM` (`__mck`) - carries the custom cache key in the `<video src>`
 *   query string so the SW can look up the manifest by key regardless of what
 *   the URL looks like (signed URLs rotate; URL-less streams have no real URL).
 *   Mirrors the existing `__mc` instance tag and is stripped the same way.
 * - `STREAM_SENTINEL_PATH` (`/__mc-stream`) - the synthetic, same-origin base
 *   path used for URL-less streams (no real network URL exists). The SW resolves
 *   the real fetch URL via a signed-URL resolver / the manifest-persisted URL.
 *
 * Both are plain string/URL helpers (no DOM, no SW globals) so this module is
 * safe to import from core (`stream.ts`) and from the SW handler alike.
 */

/** Query-string tag carrying the custom cache key on `handle.src`. */
export const MCK_QS_PARAM = "__mck";

/** Synthetic same-origin path for URL-less streams (no real network URL). */
export const STREAM_SENTINEL_PATH = "/__mc-stream";

/**
 * Query-string tag marking `handle.src` as a `network-only` stream, so a
 * controlling SW passes it to the network instead of serving or filling the
 * cache. Its value is the signed-URL resolver scope (`item` / `cache`), or `1`
 * when there is none.
 */
export const NETWORK_ONLY_QS_PARAM = "__mcno";

/**
 * Tag `src` as a `network-only` stream for a controlling SW (see
 * {@link NETWORK_ONLY_QS_PARAM}). Only for a page a SW controls: without one the
 * tag would reach the origin.
 */
export function tagNetworkOnly(src: string, resolverScope?: "item" | "cache"): string {
  const sep = src.includes("?") ? "&" : "?";
  return `${src}${sep}${NETWORK_ONLY_QS_PARAM}=${resolverScope ?? "1"}`;
}

/**
 * Build the `handle.src` to bind to a plain `<video src>` on the SW pull path.
 *
 * - `base` is the real (logical) stream URL when one was supplied, or `null`
 *   for a URL-less (signed) stream - in which case the synthetic
 *   {@link STREAM_SENTINEL_PATH} is used so the element still has a fetchable,
 *   same-origin `src` the SW can intercept.
 * - `cacheKey` is appended as `?__mck=<encoded>` only when `tagKey` is true (the key
 *   was explicitly customised, or there is no base URL). Regular streams whose
 *   key derives from the URL get an untouched `src`.
 */
export function buildStreamSrc(
  base: string | null,
  cacheKey: string,
  tagKey: boolean,
): string {
  if (!base) {
    return `${STREAM_SENTINEL_PATH}?${MCK_QS_PARAM}=${encodeURIComponent(cacheKey)}`;
  }
  if (!tagKey) return base;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${MCK_QS_PARAM}=${encodeURIComponent(cacheKey)}`;
}

/**
 * Whether `url` is a synthetic URL-less stream src (no real origin to fetch).
 * The SW must resolve a real URL via a signed-URL resolver / persisted manifest
 * URL before it can fill missing ranges from the network.
 */
export function isSyntheticStreamUrl(url: string): boolean {
  const qIdx = url.indexOf("?");
  const path = qIdx >= 0 ? url.slice(0, qIdx) : url;
  return path === STREAM_SENTINEL_PATH || path.endsWith(STREAM_SENTINEL_PATH);
}
