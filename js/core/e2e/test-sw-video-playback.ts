/// <reference lib="webworker" />
/**
 * Service worker for the real-media playback suite (video-playback.spec.ts).
 *
 * Range-serves the ffmpeg fixtures under /cdn/media/* from an OPFS-backed
 * RangeStore (serve-and-fill), so a plain `<video src>` plays through the
 * cache. Store name must match the spec's page-side adapter
 * (`e2e-vp-sw`). The adapter × SW matrix lives in sw-video-stream.spec.ts;
 * this SW is single-instance on purpose.
 */
import { createMediaCacheSWHandler } from "media-cache/sw";
import { OPFSStorageAdapter } from "media-cache/web";

declare const self: ServiceWorkerGlobalScope;

const MEDIA_PATTERN = /\/cdn\/media\//;
const resolveKey = (url: string) => new URL(url).pathname;

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-video-playback-test",
  resolveKey,
  rangeStorage: {
    adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-vp-sw" }),
    urlPatterns: [MEDIA_PATTERN],
    resolveKey,
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
