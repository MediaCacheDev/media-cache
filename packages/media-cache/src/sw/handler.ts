/// <reference lib="webworker" />
import { keyToUrl } from "./key-to-url.js";
import type { SWHandlerConfig } from "./types.js";

function matchesPatterns(
  url: string,
  patterns?: (string | RegExp)[],
): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((p) =>
    typeof p === "string" ? url.startsWith(p) : p.test(url),
  );
}

/**
 * Create a `fetch` event handler for a Service Worker that serves responses
 * from the same Cache API bucket that `CacheApiStorageAdapter` writes to.
 *
 * The handler applies the identical `keyToUrl()` transform so both the main
 * thread and the SW reference the same synthetic-URL keys — one copy of data,
 * zero mirroring.
 *
 * Usage in your SW entry file:
 * ```ts
 * import { createMediaCacheSWHandler } from "media-cache/sw";
 *
 * const handler = createMediaCacheSWHandler({
 *   cacheName: "media-cache",
 *   urlPatterns: [/^https:\/\/cdn\.example\.com/],
 * });
 *
 * self.addEventListener("fetch", handler);
 * self.addEventListener("install", () => (self as any).skipWaiting());
 * self.addEventListener("activate", (e) =>
 *   (e as any).waitUntil((self as any).clients.claim()),
 * );
 * ```
 */
export function createMediaCacheSWHandler(
  config: SWHandlerConfig,
): (event: FetchEvent) => void {
  const {
    cacheName,
    urlPatterns,
    resolveKey = (url: string) => url,
  } = config;

  return (event: FetchEvent) => {
    if (event.request.method !== "GET") return;
    if (!matchesPatterns(event.request.url, urlPatterns)) return;

    event.respondWith(
      caches.open(cacheName).then(async (cacheStore) => {
        const cacheKey = resolveKey(event.request.url);
        const cached = await cacheStore.match(keyToUrl(cacheKey));
        if (cached) return cached;
        return fetch(event.request);
      }),
    );
  };
}
