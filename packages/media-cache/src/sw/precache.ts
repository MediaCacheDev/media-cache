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
 * **Low-level escape hatch** — most apps should use `cache.prefetch()` on
 * the main thread instead, which gives you full control over strategies,
 * TTL, eviction, and storage adapters.
 *
 * Returns an `install` event listener that precaches URLs using the raw
 * Cache API (`cache.addAll()`). Entries are stored outside of media-cache's
 * management — no TTL, no eviction, no strategies. Use this only when you
 * need assets cached at SW install time before any main-thread code runs
 * (rare in practice — on first visit the browser loads from network anyway).
 *
 * @example
 * ```ts
 * self.addEventListener("install", precacheOnInstall([
 *   "/", "/index.html",
 * ], { cacheName: "app-shell" }));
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
