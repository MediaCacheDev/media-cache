/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";

declare const self: ServiceWorkerGlobalScope;

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-sw-wt",
  resolveKey: (url: string) => new URL(url).pathname,
  writeThrough: true,
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
