/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope;

export interface PrecacheServingConfig {
  /**
   * Cache API bucket where precached assets are stored.
   * Must match the `cacheName` used in `precacheOnInstall()`.
   * Default: "app-shell"
   */
  cacheName?: string;
}

export interface NavigationFallbackConfig {
  /**
   * URL to serve when a navigation request can't reach the network
   * (e.g. "/index.html" for SPAs). Must be in the precache list.
   */
  url: string;
  /**
   * Cache bucket containing the fallback document.
   * Default: "app-shell"
   */
  cacheName?: string;
  /**
   * Strategy for navigation requests.
   * - "network-first": try network, fall back to cache (default — keeps
   *   HTML fresh when online, works offline)
   * - "cache-first": serve cached HTML immediately
   */
  strategy?: "network-first" | "cache-first";
}

export interface FetchHandlerConfig {
  /**
   * Serve precached static assets (JS, CSS, HTML, fonts, images).
   * Uses cache-first with network fallback — safe for hashed filenames.
   *
   * When enabled, all same-origin GET requests are routed through the
   * precache bucket. Cache misses fall through to the network.
   * Cross-origin requests are handled by the `media` handler instead.
   */
  precache?: PrecacheServingConfig;

  /**
   * Handle navigation requests (`request.mode === "navigate"`) with an
   * offline fallback. For SPAs, set `url` to "/index.html" and the
   * client-side router handles the rest.
   */
  navigationFallback?: NavigationFallbackConfig;

  /**
   * The existing media-cache SW handler for images, video, and audio.
   * Created via `createMediaCacheSWHandler()`. Handles cross-origin
   * CDN requests, OPFS Range serving, and Cache API media lookups.
   */
  media?: (event: FetchEvent) => void;
}

/**
 * Creates a composable SW fetch handler that chains:
 *
 * 1. **Navigation** — network-first (or cache-first) with offline fallback
 * 2. **Precache** — cache-first for same-origin static assets
 * 3. **Media** — existing media-cache handler for CDN / cross-origin media
 * 4. **Pass-through** — anything unmatched goes to the network normally
 *
 * Each layer is optional — omit what you don't need.
 *
 * @example
 * ```ts
 * self.addEventListener("fetch", createFetchHandler({
 *   precache: { cacheName: "app-shell" },
 *   navigationFallback: { url: "/index.html", cacheName: "app-shell" },
 *   media: createMediaCacheSWHandler({ cacheName: "media-cache" }),
 * }));
 * ```
 */
export function createFetchHandler(config: FetchHandlerConfig) {
  const precacheName = config.precache?.cacheName ?? "app-shell";
  const navConfig = config.navigationFallback;
  const navCacheName = navConfig?.cacheName ?? "app-shell";
  const navStrategy = navConfig?.strategy ?? "network-first";

  return (event: FetchEvent) => {
    if (event.request.method !== "GET") return;

    // ── 1. Navigation requests (HTML documents) ────────────────────────
    if (navConfig && event.request.mode === "navigate") {
      if (navStrategy === "cache-first") {
        event.respondWith(
          caches.match(navConfig.url, { cacheName: navCacheName }).then(
            (cached) =>
              cached ??
              fetchNavigationWithFallback(
                event.request,
                navConfig.url,
                navCacheName,
              ),
          ),
        );
      } else {
        event.respondWith(
          fetchNavigationWithFallback(
            event.request,
            navConfig.url,
            navCacheName,
          ),
        );
      }
      return;
    }

    // ── 2. Precached static assets (same-origin, cache-first) ──────────
    if (config.precache) {
      const url = new URL(event.request.url);
      if (url.origin === self.location.origin) {
        event.respondWith(
          caches
            .match(event.request, { cacheName: precacheName })
            .then((cached) => cached ?? fetch(event.request)),
        );
        return;
      }
    }

    // ── 3. Media handler (cross-origin CDN, OPFS Range, etc.) ──────────
    if (config.media) {
      config.media(event);
    }
  };
}

async function fetchNavigationWithFallback(
  request: Request,
  fallbackUrl: string,
  cacheName: string,
): Promise<Response> {
  try {
    const response = await fetch(request);
    if (response.ok) return response;
    return (await caches.match(fallbackUrl, { cacheName })) ?? response;
  } catch {
    const cached = await caches.match(fallbackUrl, { cacheName });
    return (
      cached ??
      new Response("Offline", {
        status: 503,
        headers: { "Content-Type": "text/html" },
      })
    );
  }
}
