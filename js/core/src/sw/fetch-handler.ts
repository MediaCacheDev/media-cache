/// <reference lib="webworker" />

import { cacheKeyToUrl } from "./key-to-url.js";
import { DEFAULT_CACHE_NAME } from "../namespaced-storage.js";

declare const self: ServiceWorkerGlobalScope;

export interface NavigationFallbackConfig {
  /**
   * Cache key for the fallback document (e.g. the URL you passed to
   * `cache.prefetch()` for your index page). When a navigation request
   * fails offline, this entry is served from the media-cache bucket.
   */
  url: string;
  /**
   * Cache API bucket containing the fallback document. Must match the
   * `cacheName` of the `CacheApiStorageAdapter` used by the media-cache
   * instance that cached the document via `cache.prefetch()`.
   * Default: `"mediacache"`, the adapter's own default.
   */
  cacheName?: string;
  /**
   * Transform the fallback URL into the cache key. Must match the
   * `resolveKey` on the SW handler config if one is set.
   * Default: identity.
   */
  resolveKey?: (url: string) => string;
  /**
   * Strategy for navigation requests.
   * - "network-first": try network, fall back to cache (default - keeps
   *   HTML fresh when online, works offline)
   * - "cache-first": serve cached HTML immediately
   */
  strategy?: "network-first" | "cache-first";
}

export interface FetchHandlerConfig {
  /**
   * Handle navigation requests (`request.mode === "navigate"`) with an
   * offline fallback. For SPAs, set `url` to the cache key for your
   * index page. The fallback is served from the media-cache bucket.
   *
   * The `cacheName` must match the `CacheApiStorageAdapter` bucket that
   * holds the document (typically the same instance you called
   * `cache.prefetch(["/index.html", ...])` on).
   */
  navigationFallback?: NavigationFallbackConfig;

  /**
   * The media-cache SW handler. Created via `createMediaCacheSWHandler()`.
   * Handles all non-navigation GET requests - same-origin static assets,
   * cross-origin CDN resources, OPFS Range video, etc.
   *
   * All assets cached via `cache.prefetch()` or `cache.get()` on the main
   * thread are served by this handler automatically.
   */
  media?: (event: FetchEvent) => void;
}

/**
 * Creates a composable SW fetch handler that chains:
 *
 * 1. **Navigation** - network-first (or cache-first) with offline fallback
 *    from the media-cache bucket
 * 2. **Media handler** - serves all other requests from media-cache
 *    (same-origin assets, cross-origin CDN, OPFS Range video)
 * 3. **Pass-through** - anything unmatched goes to the network normally
 *
 * All cached content is managed by media-cache on the main thread via
 * `cache.prefetch()` / `cache.get()` - giving you full control over
 * strategies, TTL, eviction, and storage adapters. No separate precache
 * system needed.
 *
 * @example
 * ```ts
 * self.addEventListener("fetch", createFetchHandler({
 *   navigationFallback: {
 *     url: "https://myapp.com/index.html",
 *     cacheName: "app-shell",
 *   },
 *   media: createMediaCacheSWHandler({
 *     cacheName: "app-shell",
 *     instances: {
 *       shell: { cacheName: "app-shell" },
 *       mediacache: { cacheName: "mediacache" },
 *     },
 *   }),
 * }));
 * ```
 */
export function createFetchHandler(config: FetchHandlerConfig) {
  const navConfig = config.navigationFallback;
  const navStrategy = navConfig?.strategy ?? "network-first";
  const navResolveKey = navConfig?.resolveKey ?? ((u: string) => u);
  const navCacheName = navConfig?.cacheName ?? DEFAULT_CACHE_NAME;

  return (event: FetchEvent) => {
    if (event.request.method !== "GET") return;

    // ── 1. Navigation requests (HTML documents) ────────────────────────
    if (navConfig && event.request.mode === "navigate") {
      if (navStrategy === "cache-first") {
        event.respondWith(
          lookupInMediaCache(navConfig.url, navCacheName, navResolveKey).then(
            (cached) =>
              cached ??
              fetchNavigationWithFallback(
                event.request,
                navConfig.url,
                navCacheName,
                navResolveKey,
              ),
          ),
        );
      } else {
        event.respondWith(
          fetchNavigationWithFallback(
            event.request,
            navConfig.url,
            navCacheName,
            navResolveKey,
          ),
        );
      }
      return;
    }

    // ── 2. All other requests → media handler ──────────────────────────
    if (config.media) {
      config.media(event);
    }
  };
}

/**
 * Look up a URL in the media-cache Cache API bucket using the same
 * synthetic key scheme that `CacheApiStorageAdapter` writes.
 */
async function lookupInMediaCache(
  url: string,
  cacheName: string,
  resolveKey: (url: string) => string,
): Promise<Response | undefined> {
  const cacheKey = resolveKey(url);
  const cache = await caches.open(cacheName);
  return cache.match(cacheKeyToUrl(cacheKey));
}

async function fetchNavigationWithFallback(
  request: Request,
  fallbackUrl: string,
  cacheName: string,
  resolveKey: (url: string) => string,
): Promise<Response> {
  try {
    const response = await fetch(request);
    if (response.ok) return response;
    return (
      (await lookupInMediaCache(fallbackUrl, cacheName, resolveKey)) ??
      response
    );
  } catch {
    const cached = await lookupInMediaCache(fallbackUrl, cacheName, resolveKey);
    return (
      cached ??
      new Response("Offline", {
        status: 503,
        headers: { "Content-Type": "text/html" },
      })
    );
  }
}
