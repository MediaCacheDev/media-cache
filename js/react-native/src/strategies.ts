/**
 * The built-in strategies as descriptor classes, so a strategy reads the same
 * here as on the JS engine (`new NetworkFirst({ fallbackAfterMs: 3000 })`).
 * They carry a type and options only: the strategy itself runs in the C++
 * core, or in `JsMediaCache` on web.
 */
import type { StrategyConfig } from './types';

/** Serve a fresh cached copy; otherwise fetch, falling back to a stale copy if that fails. */
export class CacheFirst implements StrategyConfig {
  readonly type = 'cache-first';
}

export interface NetworkFirstOptions {
  /**
   * Answer from the cache if the network has not answered after this many
   * milliseconds. The download keeps going and refreshes the cache. With
   * nothing cached to fall back to, the request waits for the download.
   */
  fallbackAfterMs?: number;
}

/** Fetch; fall back to the cache when the network fails or is slower than `fallbackAfterMs`. */
export class NetworkFirst implements StrategyConfig {
  readonly type = 'network-first';
  readonly fallbackAfterMs?: number;

  constructor(options: NetworkFirstOptions = {}) {
    if (options.fallbackAfterMs !== undefined) this.fallbackAfterMs = options.fallbackAfterMs;
  }
}

/**
 * Serve a fresh or stale copy, revalidating a stale one in the background;
 * fetch when nothing usable is cached.
 */
export class StaleWhileRevalidate implements StrategyConfig {
  readonly type = 'stale-while-revalidate';
}

/** Serve from the cache or fail; never touch the network. */
export class CacheOnly implements StrategyConfig {
  readonly type = 'cache-only';
}

/** Fetch every time; never read or write the cache. */
export class NetworkOnly implements StrategyConfig {
  readonly type = 'network-only';
}
