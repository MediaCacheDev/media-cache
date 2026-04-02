/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";

declare const self: ServiceWorkerGlobalScope;

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-sw-test",
  resolveKey: (url: string) => new URL(url).pathname,
  rangeStorage: {
    directoryName: "e2e-range-test",
    urlPatterns: [/\/range-video\//],
    resolveKey: (url: string) => new URL(url).pathname,
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
