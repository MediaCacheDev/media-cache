/**
 * TTL, in seconds. Three states, the same three every SDK and the C++ core
 * expose:
 *
 *   `undefined` / `null`  not specified - fall through to the cache's
 *                         `defaultTTL`, then to `Cache-Control` / `Expires`,
 *                         then to no expiry at all.
 *   `0`                   expire immediately. The entry is still written and
 *                         can still be served (stale-while-revalidate,
 *                         stale-if-error); it just starts out stale, so every
 *                         read revalidates. This is not a way to avoid
 *                         caching - use the `network-only` strategy for that.
 *   `> 0`                 an explicit lifetime. Server headers are ignored.
 *
 * Native bindings have no `undefined`, so they spell "not specified" as -1.
 */

/**
 * Does this TTL name a lifetime? Only `0` and positives do. Every negative
 * means "not specified", the same as absent: -1 is the sentinel the native
 * bindings send, and a caller who arrives at a negative lifetime by subtracting
 * two clocks means "don't know" rather than "expire N seconds ago".
 *
 * Use this instead of a `!= null` check, so that one stray negative cannot mean
 * "inherit the default" in one code path and "already expired" in another.
 */
export function ttlIsSet(ttl: number | null | undefined): ttl is number {
  return ttl !== undefined && ttl !== null && ttl >= 0;
}
