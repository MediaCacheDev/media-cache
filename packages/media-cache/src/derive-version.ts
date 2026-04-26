import type { CacheEntryMetadata } from "./types.js";

/**
 * Append a `#v=<version>` cache-busting fragment to `src`.
 *
 * Used by web hooks to force browser-level in-memory caches (e.g. `<img>`
 * `RCTImageLoader`-equivalent decode caches, the HTTP image cache) to
 * re-decode after SWR revalidation lands fresh bytes on the same URL.
 *
 * Behaviour:
 *
 *   - `src == null` or `version == null` → returns `src` unchanged. We never
 *     emit a `#v=` fragment without a real stamp; doing so would defeat the
 *     bust on the first revalidation when a stamp finally appears.
 *   - `src` already contains a fragment → existing fragment is replaced. Our
 *     stamp is authoritative because it represents what the cache knows,
 *     which a stale upstream stamp can't.
 *   - `version` is `encodeURIComponent`'d so etags with quotes (`W/"abc"`)
 *     and other URL-unsafe chars round-trip cleanly.
 *
 * Servers MUST NOT see the fragment because HTTP fragments are stripped
 * client-side before the request goes out — and the service worker handler
 * normalises the fragment off the request URL before cache lookup. So
 * stamping is safe even with `<video>` Range requests, `<img>` HTTP cache
 * lookups, and SW interception.
 *
 * Mirrors the `stampUri()` helper in `react-native/use-cached-media.ts`.
 */
export function stampSrc(
  src: string | null,
  version: string | null,
): string | null {
  if (!src || !version) return src;
  const hashIdx = src.indexOf("#");
  const base = hashIdx >= 0 ? src.slice(0, hashIdx) : src;
  return `${base}#v=${encodeURIComponent(version)}`;
}

/**
 * Derive a stable, change-detecting version stamp from cache entry metadata.
 *
 * Priority:
 *
 *   1. `etag` — server-provided fingerprint, the canonical "did the bytes
 *      change?" signal.
 *   2. `version` — plugin-stamped value (e.g. for content-addressed assets).
 *   3. `size:lastAccessedAt` — fallback that flips on every meaningful state
 *      mutation: a 200 byte swap changes `size`; a 304 TTL refresh bumps
 *      `lastAccessedAt`. Together they cover the SWR revalidation cases that
 *      `etag`/`version` may miss when the origin doesn't ship those headers.
 *
 * Returns `null` when no fields are populated (e.g. before the first
 * resolution completes) so consumers can defer rendering until a real stamp
 * is available — preventing premature `#v=` fragments on placeholder URIs.
 *
 * Mirrors the React Native `deriveVersion` helper in
 * `react-native/use-cached-media.ts` so every framework binding produces the
 * same stamp for the same cache entry.
 */
export function deriveVersion(
  metadata: CacheEntryMetadata | null | undefined,
): string | null {
  if (!metadata) return null;
  if (metadata.etag) return metadata.etag;
  if (metadata.version) return metadata.version;
  if (metadata.size > 0 || metadata.lastAccessedAt > 0) {
    return `${metadata.size}:${metadata.lastAccessedAt}`;
  }
  return null;
}
