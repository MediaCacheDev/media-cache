/// <reference lib="webworker" />
/**
 * Service Worker entry for the demo's SW-backed video page (`/video-sw`).
 *
 * Serves `<video>` Range requests for `/api/media/*` straight from a worker-side
 * `RangeStore` (serve-and-fill), but ONLY for keys the page registered with
 * `cache.stream()`. A bare `<video src>` that was never streamed falls through
 * to the network.
 *
 * Multi-adapter: one SW instance per SW-compatible storage adapter (OPFS /
 * IndexedDB / Cache API). The page routes a request to a given adapter by
 * tagging the video URL with `?__mc={adapterId}`; the SW strips the tag and
 * serves from the matching backing store. See `storage-adapters.ts`.
 *
 * In dev this file is registered as a module SW from `/src/...` (Vite transforms
 * it on the fly); a production build emits a root-scoped `/media-cache-sw.js`.
 */
import { createMediaCacheSWHandler } from "media-cache/sw";
import type { SWInstanceConfig } from "media-cache/sw";
import {
  SW_ADAPTERS,
  VIDEO_URL_PATTERN,
  resolveVideoKey,
} from "./storage-adapters.ts";

const sw = self as unknown as ServiceWorkerGlobalScope;

const instances: Record<string, SWInstanceConfig> = {};
for (const a of SW_ADAPTERS) {
  instances[a.id] = {
    cacheName: `demo-sw-${a.id}`,
    rangeStorage: {
      adapter: () => a.make("sw"),
      urlPatterns: [VIDEO_URL_PATTERN],
      resolveKey: resolveVideoKey,
    },
  };
}

const handler = createMediaCacheSWHandler({
  cacheName: "demo-sw-default",
  instances,
});

sw.addEventListener("fetch", handler);
sw.addEventListener("install", () => sw.skipWaiting());
sw.addEventListener("activate", (event) =>
  event.waitUntil(sw.clients.claim()),
);
