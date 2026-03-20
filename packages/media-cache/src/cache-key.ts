import type { CacheKeyStrategy, CacheRequestOptions, HttpMethod, MediaCacheConfig } from "./types.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("cache-key");

/**
 * Resolves the cache key for a given URL and request options.
 *
 * Key resolution order:
 * 1. Explicit `cacheKey` option — highest priority
 * 2. Derived from URL using the cache key strategy (query string, headers)
 * 3. For non-GET methods without explicit cacheKey, warn
 */
export function resolveCacheKey(
  url: string,
  options?: CacheRequestOptions,
  debugOrConfig?: boolean | MediaCacheConfig
): string {
  if (options?.cacheKey) {
    return options.cacheKey;
  }

  const method: HttpMethod = options?.method ?? "GET";

  if (method !== "GET" && method !== "HEAD") {
    log.warn(
      `${method} request to "${url}" without explicit cacheKey.`,
      "Different request bodies will share the same cache entry.",
      "Provide a cacheKey to differentiate."
    );
  }

  const strategy = resolveKeyStrategy(options, debugOrConfig);
  let key = normalizeUrl(url, strategy.includeQueryString);

  if (strategy.includeHeaders?.length && options?.headers) {
    const headerParts: string[] = [];
    for (const name of strategy.includeHeaders) {
      const value = options.headers[name] ?? options.headers[name.toLowerCase()];
      if (value) {
        headerParts.push(`${name.toLowerCase()}=${value}`);
      }
    }
    if (headerParts.length > 0) {
      key += `|${headerParts.sort().join("|")}`;
    }
  }

  return key;
}

/**
 * Resolves the effective CacheKeyStrategy by merging per-request and global config.
 */
function resolveKeyStrategy(
  options?: CacheRequestOptions,
  debugOrConfig?: boolean | MediaCacheConfig
): CacheKeyStrategy {
  const globalStrategy = (typeof debugOrConfig === "object" ? debugOrConfig.cacheKeyStrategy : undefined) ?? {};
  const perRequest = options?.cacheKeyStrategy ?? {};

  return {
    includeQueryString: perRequest.includeQueryString ?? globalStrategy.includeQueryString ?? false,
    includeHeaders: perRequest.includeHeaders ?? globalStrategy.includeHeaders,
  };
}

/**
 * Normalizes a URL for use as a cache key.
 * By default strips query parameters and fragments to avoid leaking signed tokens.
 * When `includeQueryString` is true, preserves query params (sorted for stability).
 */
export function normalizeUrl(url: string, includeQueryString = false): string {
  try {
    const parsed = new URL(url);
    if (includeQueryString && parsed.search) {
      parsed.searchParams.sort();
      return `${parsed.origin}${parsed.pathname}?${parsed.searchParams.toString()}`;
    }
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
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
