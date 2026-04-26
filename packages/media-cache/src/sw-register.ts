import type { SWRegisterConfig } from "./sw/types.js";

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
 * The caller is responsible for revoking the blob URL when done.
 *
 * Note: This logic is now built into the `DownloadHandle` returned by
 * `cache.get()`. In SW mode, `handle.src` is the original URL; without SW,
 * `handle.src` becomes a blob URL after resolution. This function remains
 * available for cases where you need manual control outside the cache.
 */
export async function resolveImageSrc(
  url: string,
  storage: { read(key: string): Promise<ArrayBuffer | null> },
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
    // The SW is registered — it will intercept future navigations.
    const fallback = setTimeout(done, 2000);
  });
}
