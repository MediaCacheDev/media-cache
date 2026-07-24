/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope;

export interface PrecacheOptions {
  /**
   * Cache API bucket name.
   * Default: "app-shell"
   */
  cacheName?: string;
  /**
   * Call `self.skipWaiting()` so the new SW activates immediately.
   * Default: true
   */
  skipWaiting?: boolean;
}

/**
 * **App-shell precache helper — the textbook Service Worker recipe.**
 * Wraps `cache.addAll()` against the browser Cache API and runs from
 * your SW's `install` handler. Identical to what you'd write by hand
 * in any "offline-first PWA" tutorial — packaged here so you don't
 * have to copy-paste the same eight lines into every project.
 *
 * **For app-shell assets (`index.html`, `main.js`, `main.css`,
 * splash icons, …) the recommended approach is `cache.prefetch()`,
 * not this helper.** Calling `cache.prefetch(["/", "/index.html",
 * "/main.js", "/main.css"])` from your app entrypoint warms the same
 * URLs into the same browser Cache API bucket *and* registers them
 * with media-cache, so they participate in TTL / eviction / SWR /
 * metrics / pin-unpin / signed-URL resolution / strategy overrides
 * just like any other entry. After the first visit they're served
 * from the cache by media-cache's SW fetch handler the same way
 * `precacheOnInstall`-seeded entries would be — minus the lifecycle
 * blind spot.
 *
 * ```ts
 * // app/entrypoint.ts — recommended path for app-shell assets.
 * await cache.prefetch(
 *   ["/", "/index.html", "/main.js", "/main.css"],
 *   { strategy: "cache-first", priority: "low" },
 * );
 * ```
 *
 * **Reach for `precacheOnInstall` only when you genuinely need a
 * SW-install-time guarantee** — i.e. the asset must be available
 * before any main-thread code runs (cold-start offline, no JS
 * bundle yet to call `cache.prefetch()` from), or you're shipping
 * a SW-only deployment with no main-thread `MediaCache` instance at
 * all. Entries written here live in the browser Cache API under
 * `cacheName` (default `"app-shell"`) and are *not* tracked by
 * media-cache: no metadata index, no eviction, no strategies, no
 * `getStats()` count. They're served directly by your SW's fetch
 * handler (or fall through to media-cache's handler if you've
 * registered both).
 *
 * @example
 * ```ts
 * // sw.ts — install-time precache, raw Cache API path.
 * import { precacheOnInstall, activateAndClaim } from "media-cache/sw";
 *
 * self.addEventListener(
 *   "install",
 *   precacheOnInstall(["/", "/index.html", "/main.js", "/main.css"], {
 *     cacheName: "app-shell",
 *   }),
 * );
 * self.addEventListener("activate", activateAndClaim());
 * ```
 */
export function precacheOnInstall(
  urls: string[],
  options?: PrecacheOptions,
): (event: ExtendableEvent) => void {
  const cacheName = options?.cacheName ?? "app-shell";
  const skip = options?.skipWaiting ?? true;

  return (event: ExtendableEvent) => {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(cacheName);
        await cache.addAll(urls);
        if (skip) await self.skipWaiting();
      })(),
    );
  };
}

/**
 * Returns an `activate` event listener that claims all clients so the
 * SW starts controlling pages immediately (no reload required).
 *
 * Also registers a `message` listener for `media-cache:claim` — this
 * handles hard refresh (Cmd+Shift+R) where the browser nulls out
 * `navigator.serviceWorker.controller` even though the SW is already
 * active. The main-thread `registerMediaCacheSW()` sends this message
 * to trigger a re-claim without waiting for the 2s fallback timeout.
 *
 * @example
 * ```ts
 * self.addEventListener("activate", activateAndClaim());
 * ```
 */
export function activateAndClaim(): (event: ExtendableEvent) => void {
  self.addEventListener("message", (evt: ExtendableMessageEvent) => {
    if (evt.data?.type === "media-cache:claim") {
      evt.waitUntil(self.clients.claim());
    }
  });

  return (event: ExtendableEvent) => {
    event.waitUntil(self.clients.claim());
  };
}
