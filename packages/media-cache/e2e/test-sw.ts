/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";
import { OPFSStorageAdapter } from "media-cache/web";

declare const self: ServiceWorkerGlobalScope;

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-sw-test",
  resolveKey: (url: string) => new URL(url).pathname,
  rangeStorage: {
    adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-range-test" }),
    urlPatterns: [/\/range-video\//],
    resolveKey: (url: string) => new URL(url).pathname,
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
