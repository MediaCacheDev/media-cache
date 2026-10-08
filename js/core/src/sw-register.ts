import type { SWRegisterConfig } from "./sw/types.js";
import type { MediaCache } from "./media-cache.js";

/** Message type for the SW→page signed-URL refresh round-trip. */
const RESOLVE_SIGNED_URL_MSG = "media-cache:resolve-signed-url";

/**
 * Register a media-cache Service Worker and optionally wait until it controls
 * the current page (via `skipWaiting` + `clients.claim` in the SW).
 *
 * On first-ever visit this adds ~50-100ms before the SW is active.
 * On subsequent visits the SW is already installed and resolves instantly.
 *
 * ```ts
 * import { registerMediaCacheSW } from "media-cache/sw-register";
 * await registerMediaCacheSW("/media-cache-sw.js");
 * ```
 */
export async function registerMediaCacheSW(
  scriptUrl: string,
  config: SWRegisterConfig = {},
): Promise<ServiceWorkerRegistration> {
  const { scope = "/", waitForControl = true, type = "classic" } = config;

  if (!("serviceWorker" in navigator)) {
    throw new Error("[MediaCache] Service Workers are not supported in this browser");
  }

  const registration = await navigator.serviceWorker.register(scriptUrl, {
    scope,
    type,
  });

  if (waitForControl) {
    await waitUntilControlling(registration);
  }

  return registration;
}

/**
 * Returns `true` if a Service Worker is currently controlling this page,
 * meaning fetch events will be intercepted. Useful for hybrid rendering:
 *
 * ```ts
 * if (isServiceWorkerControlling()) {
 *   img.src = url;          // SW serves from Cache API
 * } else {
 *   img.src = blobUrl;      // fallback to blob URL
 * }
 * ```
 */
export function isServiceWorkerControlling(): boolean {
  return !!navigator.serviceWorker?.controller;
}

/**
 * Resolve the best `src` for an image element. When a SW is controlling the
 * page the original URL is returned (the SW will serve it from Cache API).
 * Otherwise, reads the data from storage and returns a blob URL.
 *
 * The caller is responsible for revoking the blob URL when done
 * (`URL.revokeObjectURL(src)` when `isBlob` is true).
 *
 * Note: This logic is now built into the `Handle` returned by
 * `cache.get()`. In SW mode, `handle.src` is the original URL; without SW,
 * `handle.src` becomes a blob URL after resolution - and the handle owns its
 * lifecycle: call `handle.release()` (the framework hooks do it on unmount)
 * instead of revoking manually. This function remains available for cases
 * where you need manual control outside the cache.
 */
export async function resolveImageSrc(
  url: string,
  storage: { read(cacheKey: string): Promise<ArrayBuffer | null> },
  contentType = "application/octet-stream",
): Promise<{ src: string; isBlob: boolean }> {
  if (isServiceWorkerControlling()) {
    return { src: url, isBlob: false };
  }

  const data = await storage.read(url);
  if (!data) {
    return { src: url, isBlob: false };
  }

  const blob = new Blob([data], { type: contentType });
  return { src: URL.createObjectURL(blob), isBlob: true };
}

/**
 * Request persistent storage to reduce the risk of the browser silently
 * evicting cached data under storage pressure.
 * Returns `true` if persistence was granted, `false` otherwise.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (navigator.storage?.persist) {
    return navigator.storage.persist();
  }
  return false;
}

/**
 * Get the current storage quota estimate. Returns `null` if the
 * StorageManager API is not available.
 */
export async function getStorageEstimate(): Promise<StorageEstimate | null> {
  if (navigator.storage?.estimate) {
    return navigator.storage.estimate();
  }
  return null;
}

/**
 * Wire the page side of the SW→page signed-URL **client round-trip** (the
 * opt-in last-resort refresh tier; enable `clientResolveFallback` on the SW's
 * `rangeStorage`). A controlling Service Worker doing serve-and-fill calls this
 * to refresh a signed URL it cannot mint itself - e.g. an item-scoped resolver
 * passed to `cache.stream({ resolveSignedUrl })`, or the cache-level
 * `resolveSignedUrl` you'd rather define only on the page.
 *
 * On each request the SW posts `{ cacheKey, scope }` over a `MessageChannel`; this
 * handler runs `cache._resolveSignedUrlForCacheKey(cacheKey, scope)` and replies with the
 * fresh `{ url, expiresAt }` (the SW then persists it to the manifest and
 * fetches). Returns an unsubscribe function.
 *
 * Call once per controlling page (typically right after `registerMediaCacheSW`)
 * for each cache whose signed videos may be served by the SW. No-op when
 * Service Workers are unavailable.
 *
 * ```ts
 * const cache = new MediaCache({ name: "mc", resolveSignedUrl });
 * await registerMediaCacheSW("/media-cache-sw.js");
 * connectSignedUrlBridge(cache);
 * ```
 */
export function connectSignedUrlBridge(cache: MediaCache): () => void {
  if (typeof navigator === "undefined" || !navigator.serviceWorker) {
    return () => {};
  }

  const handler = (event: MessageEvent): void => {
    const data = event.data as
      | { type?: string; cacheKey?: string; scope?: "item" | "cache" }
      | undefined;
    if (!data || data.type !== RESOLVE_SIGNED_URL_MSG || !data.cacheKey) return;

    const port = event.ports?.[0];
    if (!port) return;

    const { cacheKey, scope } = data;
    void (async () => {
      try {
        const result = await cache._resolveSignedUrlForCacheKey(cacheKey, scope);
        port.postMessage(
          result
            ? { url: result.url, expiresAt: result.expiresAt }
            : { error: "no-resolver" },
        );
      } catch (err) {
        port.postMessage({ error: String(err) });
      }
    })();
  };

  navigator.serviceWorker.addEventListener("message", handler);
  return () => navigator.serviceWorker.removeEventListener("message", handler);
}

export type { SWRegisterConfig } from "./sw/types.js";

// ── internal ────────────────────────────────────────────────────────────

function waitUntilControlling(
  registration: ServiceWorkerRegistration,
): Promise<void> {
  if (navigator.serviceWorker.controller) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(fallback);
      resolve();
    }

    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => done(),
      { once: true },
    );

    const worker =
      registration.installing ?? registration.waiting ?? registration.active;
    if (worker && worker.state !== "activated") {
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated" && navigator.serviceWorker.controller) {
          done();
        }
      });
    }

    // Hard refresh (Cmd+Shift+R) bypasses the SW and sets controller=null.
    // The SW is already active so clients.claim() won't re-fire.
    // If the worker IS active, post a message asking it to re-claim,
    // and use a timeout as a last-resort fallback.
    if (worker?.state === "activated") {
      try { worker.postMessage({ type: "media-cache:claim" }); } catch { /* */ }
    }

    // Fallback: resolve after 2s even if controllerchange never fires.
    // The SW is registered - it will intercept future navigations.
    const fallback = setTimeout(done, 2000);
  });
}
