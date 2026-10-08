import type { StorageLayout } from "../types.js";
import { mirrorPath, hashedPath } from "../cache-key.js";

const SYNTHETIC_ORIGIN = "https://media-cache.internal";

/**
 * Convert a cache key to the synthetic URL used as the Cache API request key.
 * Shared between CacheApiStorageAdapter (main thread) and the SW fetch handler
 * so both sides produce identical lookups against the same Cache API bucket.
 *
 * The optional `layout` (default `"mirror"`) decides how the key is mapped
 * onto the URL's path. Mirror preserves URL hierarchy as real path segments
 * so the Cache API can use the per-segment matcher and so adjacent entries
 * cluster naturally when inspected via DevTools. Flat collapses to a single
 * basename. Hashed turns the key into an opaque `<fnv1a64-hex>/<basename>`.
 */
export function cacheKeyToUrl(cacheKey: string, layout: StorageLayout = "mirror"): string {
  switch (layout) {
    case "flat":
      return `${SYNTHETIC_ORIGIN}/${encodeURIComponent(basename(cacheKey))}`;
    case "hashed":
      // hashedPath returns `<hex>/<basename>` - split + percent-encode each
      // segment so URL parsing is well-formed.
      return `${SYNTHETIC_ORIGIN}/${encodePath(hashedPath(cacheKey, basename(cacheKey)))}`;
    case "mirror":
    default:
      return `${SYNTHETIC_ORIGIN}/${encodePath(mirrorPath(cacheKey, basename(cacheKey)))}`;
  }
}

/**
 * Reverse a synthetic URL back to the original cache key.
 *
 * For Mirror this decodes each segment back into a `/`-joined path. The
 * original key shape (e.g. URL with scheme) is approximate: this is a
 * convenience for listing / debugging, not a round-trip oracle.
 */
export function urlToCacheKey(syntheticUrl: string): string {
  const url = new URL(syntheticUrl);
  const pathname = url.pathname.slice(1);
  if (!pathname.includes("/")) {
    return decodeURIComponent(pathname);
  }
  return pathname.split("/").map(decodeURIComponent).join("/");
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function basename(cacheKey: string): string {
  const stripped = cacheKey.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
  const segments = stripped.split("/").filter(Boolean);
  const last = segments.length > 0 ? segments[segments.length - 1] : "";
  return last || "data.bin";
}
