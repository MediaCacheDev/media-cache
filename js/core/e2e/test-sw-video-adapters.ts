/// <reference lib="webworker" />
/**
 * Service worker for the V8 adapter-matrix suite (video-adapter-matrix.spec.ts).
 *
 * Range-serves the real ffmpeg fixtures under /cdn/media/* from a per-adapter
 * store, routed by the `?__mc=<id>` instance tag the spec appends to the
 * <video src>. Store names MUST match the page-side adapters (`e2e-v8-<id>`):
 * `cache.stream()` registers the range manifest through the raw adapter, and
 * this worker reads the same physical store with raw keys.
 *
 * The top-level (no `__mc`) config deliberately gets a store no test writes
 * to — an untagged request finds no manifest and falls through to the
 * network, which is exactly what the memory-adapter fall-through case (V8.4)
 * asserts.
 */
import { createMediaCacheSWHandler } from "media-cache/sw";
import {
  OPFSStorageAdapter,
  IndexedDBStorageAdapter,
  CacheApiStorageAdapter,
} from "media-cache/web";
import type { StorageAdapter } from "media-cache/core";

declare const self: ServiceWorkerGlobalScope;

const MEDIA_PATTERN = /\/cdn\/media\//;
const resolveKey = (url: string) => new URL(url).pathname;

function swAdapter(id: string): StorageAdapter {
  switch (id) {
    case "idb":
      return new IndexedDBStorageAdapter({ dbName: "e2e-v8-idb", storeName: "media" });
    case "cacheapi":
      return new CacheApiStorageAdapter({ cacheName: "e2e-v8-cacheapi" });
    case "opfs":
    default:
      return new OPFSStorageAdapter({ directoryName: "e2e-v8-opfs" });
  }
}

const instance = (id: string) => ({
  cacheName: `e2e-v8-${id}`,
  rangeStorage: {
    adapter: () => swAdapter(id),
    urlPatterns: [MEDIA_PATTERN],
    resolveKey,
  },
});

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-v8-matrix-test",
  resolveKey,
  rangeStorage: {
    adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-v8-toplevel" }),
    urlPatterns: [MEDIA_PATTERN],
    resolveKey,
  },
  instances: {
    opfs: instance("opfs"),
    idb: instance("idb"),
    cacheapi: instance("cacheapi"),
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
