/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";

declare const self: ServiceWorkerGlobalScope;

const handler = createMediaCacheSWHandler({
  cacheName: "mc-default",
  resolveKey: (url: string) => new URL(url).pathname,
  instances: {
    images: {
      cacheName: "mc-images",
      resolveKey: (url: string) => new URL(url).pathname,
    },
    video: {
      cacheName: "mc-video",
      resolveKey: (url: string) => new URL(url).pathname,
    },
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
