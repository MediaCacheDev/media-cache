/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";
import {
  OPFSStorageAdapter,
  IndexedDBStorageAdapter,
  CacheApiStorageAdapter,
} from "media-cache/web";
import type { StorageAdapter } from "media-cache/core";

declare const self: ServiceWorkerGlobalScope;

const VIDEO_PATTERN = /\/cdn\/video\//;
const resolveKey = (url: string) => new URL(url).pathname;

/**
 * Worker-side adapter factories, keyed by id. MUST match what the page
 * constructs for scope "vs" (see the spec's `makeAdapter`). Memory is omitted —
 * page and worker have separate heaps, so it can't be shared across the SW
 * boundary.
 */
function swAdapter(id: string): StorageAdapter {
  switch (id) {
    case "idb":
      return new IndexedDBStorageAdapter({ dbName: "e2e-vs-idb", storeName: "media" });
    case "cacheapi":
      return new CacheApiStorageAdapter({ cacheName: "e2e-vs-cacheapi" });
    case "opfs":
    default:
      return new OPFSStorageAdapter({ directoryName: "e2e-vs-opfs" });
  }
}

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-video-stream-test",
  resolveKey,
  // Top-level (no __mc) range serving — used by the default/auto-select tests.
  rangeStorage: {
    adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-video-stream" }),
    urlPatterns: [VIDEO_PATTERN],
    resolveKey,
  },
  // Per-adapter instances, routed via ?__mc=<id>.
  instances: {
    opfs: {
      cacheName: "e2e-vs-opfs",
      rangeStorage: { adapter: () => swAdapter("opfs"), urlPatterns: [VIDEO_PATTERN], resolveKey },
    },
    idb: {
      cacheName: "e2e-vs-idb",
      rangeStorage: { adapter: () => swAdapter("idb"), urlPatterns: [VIDEO_PATTERN], resolveKey },
    },
    cacheapi: {
      cacheName: "e2e-vs-cacheapi",
      rangeStorage: { adapter: () => swAdapter("cacheapi"), urlPatterns: [VIDEO_PATTERN], resolveKey },
    },
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
