import type { CacheRequestOptions, HttpMethod } from "./types.js";

/**
 * Resolves the cache key for a given URL and request options.
 *
 * Key resolution order:
 * 1. Explicit `cacheKey` option — highest priority
 * 2. URL stripped of query parameters (default for GET)
 * 3. For non-GET methods without explicit cacheKey, warn in dev mode
 */
export function resolveCacheKey(
  url: string,
  options?: CacheRequestOptions,
  debug?: boolean
): string {
  if (options?.cacheKey) {
    return options.cacheKey;
  }

  const method: HttpMethod = options?.method ?? "GET";

  if (method !== "GET" && method !== "HEAD" && debug) {
    console.warn(
      `[MediaCache] ${method} request to "${url}" without explicit cacheKey. ` +
        "Different request bodies will share the same cache entry. " +
        "Provide a cacheKey to differentiate."
    );
  }

  return normalizeUrl(url);
}

/**
 * Normalizes a URL for use as a cache key.
 * Strips query parameters and fragments to avoid leaking signed tokens.
 * Preserves the path for uniqueness.
 */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/**
 * Derives a filename from a URL and options.
 */
export function resolveFilename(
  url: string,
  options?: CacheRequestOptions
): string {
  if (options?.filename) {
    return options.filename;
  }

  if (options?.naming === "uuid") {
    return `${generateUuid()}${getExtension(url)}`;
  }

  return extractFilename(url);
}

function extractFilename(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/");
    const last = segments[segments.length - 1];
    return last || "unnamed";
  } catch {
    const segments = url.split("/");
    return segments[segments.length - 1] || "unnamed";
  }
}

function getExtension(url: string): string {
  const filename = extractFilename(url);
  const dot = filename.lastIndexOf(".");
  return dot >= 0 ? filename.slice(dot) : "";
}

function generateUuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
