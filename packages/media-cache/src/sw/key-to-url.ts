const SYNTHETIC_ORIGIN = "https://media-cache.internal";

/**
 * Convert a cache key to the synthetic URL used as the Cache API request key.
 * Shared between CacheApiStorageAdapter (main thread) and the SW fetch handler
 * so both sides produce identical lookups against the same Cache API bucket.
 */
export function keyToUrl(key: string): string {
  return `${SYNTHETIC_ORIGIN}/${encodeURIComponent(key)}`;
}

/**
 * Reverse a synthetic URL back to the original cache key.
 */
export function urlToKey(syntheticUrl: string): string {
  const url = new URL(syntheticUrl);
  return decodeURIComponent(url.pathname.slice(1));
}
