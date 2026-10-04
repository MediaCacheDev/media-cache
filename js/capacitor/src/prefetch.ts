import type { GetOptions, PrefetchItem } from './definitions';
import type { Log } from './logging';
import { LogEvent } from './log-vocabulary';

/**
 * Merge a prefetch batch's `shared` options with one item's `options`: shallow,
 * item-wins per field - except `tags`, which are UNIONED (deduped) so a shared
 * batch tag survives alongside per-item tags. `priority` defaults to `'low'`
 * when neither layer set it. Mirrors the JS-core / C++ / Swift / Kotlin / RN /
 * Flutter merge so every platform warms with identical semantics.
 */
export function mergePrefetchOptions(shared: GetOptions, item: GetOptions = {}): GetOptions {
  const merged: GetOptions = { ...shared, ...item };
  if (shared.tags || item.tags) {
    merged.tags = Array.from(new Set([...(shared.tags ?? []), ...(item.tags ?? [])]));
  }
  if (shared.timeouts || item.timeouts) {
    merged.timeouts = { ...shared.timeouts, ...item.timeouts };
  }
  merged.priority = merged.priority ?? 'low';
  return merged;
}

/**
 * The three `prefetch` call forms as one list of `(url, merged options)`.
 *
 *  - `string` - a single URL; `sharedOptions` are that URL's own, so a
 *    `cacheKey` is allowed.
 *  - `string[]` - many URLs sharing one option set.
 *  - `PrefetchItem[]` - per-URL options; item wins over shared (tags union).
 *
 * A shared `cacheKey` on a batch would collide every URL onto one key, so it is
 * dropped with a warning.
 */
export function prefetchRequests(
  input: string | string[] | PrefetchItem[],
  sharedOptions: GetOptions,
  log: Log,
): Array<{ url: string; options: GetOptions }> {
  if (typeof input === 'string') {
    return [{ url: input, options: mergePrefetchOptions({}, sharedOptions) }];
  }
  if (input.length === 0) return [];
  const items: PrefetchItem[] =
    typeof input[0] === 'string'
      ? (input as string[]).map((url) => ({ url }))
      : (input as PrefetchItem[]);

  let shared = sharedOptions;
  if (shared.cacheKey !== undefined) {
    log.warn(LogEvent.apiMisuse, {
      method: 'prefetch',
      field: 'cacheKey',
      reason:
        "'cacheKey' on shared prefetch options would collide across URLs; ignored. " +
        'Set a per-item cacheKey via prefetch([{ url, options: { cacheKey } }]).',
    });
    const { cacheKey: _ignored, ...rest } = shared;
    shared = rest;
  }
  return items.map((item) => ({ url: item.url, options: mergePrefetchOptions(shared, item.options) }));
}
