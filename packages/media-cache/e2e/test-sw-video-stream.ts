/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";

declare const self: ServiceWorkerGlobalScope;

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-video-stream-test",
  resolveKey: (url: string) => new URL(url).pathname,
  rangeStorage: {
    directoryName: "e2e-video-stream",
    urlPatterns: [/\/cdn\/video\//],
    resolveKey: (url: string) => new URL(url).pathname,
    enableStreamCache: true,
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
