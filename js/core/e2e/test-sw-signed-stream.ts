/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";
import { OPFSStorageAdapter } from "media-cache/web";

declare const self: ServiceWorkerGlobalScope;

/**
 * SW harness for the signed-URL resolver tiers on the streaming (RangeStore)
 * serve-and-fill path. One routed instance per tier (`?__mc=<id>`), each with
 * its own OPFS directory the page seeds a manifest into:
 *
 *  - `bykey`   - Tier 1: SW per-key static map (`resolveSignedUrlByCacheKey`).
 *  - `swcfg`   - Tier 3a: SW cache-level `resolveSignedUrl` (dynamic key).
 *  - `pm`      - Tiers 2 / 3b: client round-trip (`clientResolveFallback`),
 *                no SW-side resolver - the page answers via the message bridge.
 *  - `persist` - no SW resolver: serves a signed URL-less stream purely from
 *                the page-persisted manifest URL.
 *
 * Each resolver mints a `/cdn/svideo/<name>.mp4?token=<tier-token>` URL whose
 * token identifies the tier, so the request log proves which resolver fired.
 */
const VIDEO_SIZE = 131072;
const ORIGIN = self.location.origin;
const VIDEO_PATTERNS = [/\/cdn\/svideo\//, /\/cdn\/video\//];
const resolveKey = (url: string) => new URL(url).pathname;

/** Build a signed video URL; `name` derives from the cache key (`vid:<name>`). */
function svideo(name: string, token: string): string {
  return `${ORIGIN}/cdn/svideo/${name}.mp4?size=${VIDEO_SIZE}&token=${token}`;
}
const nameFromKey = (cacheKey: string) => cacheKey.split(":").pop() ?? cacheKey;
const inOneHour = () => Date.now() + 3_600_000;

const handler = createMediaCacheSWHandler({
  cacheName: "e2e-signed-stream",
  resolveKey,
  instances: {
    // Tier 1 - SW per-key static map. Wins regardless of manifest scope.
    bykey: {
      cacheName: "e2e-ss-bykey",
      rangeStorage: {
        adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-ss-bykey" }),
        urlPatterns: VIDEO_PATTERNS,
        resolveKey,
        resolveSignedUrlByCacheKey: {
          "vid:bykey": async () => ({
            url: svideo("bykey", "valid-bykey"),
            expiresAt: inOneHour(),
          }),
        },
      },
    },
    // Tier 3a - SW cache-level resolver, keyed dynamically off the cache key.
    swcfg: {
      cacheName: "e2e-ss-swcfg",
      rangeStorage: {
        adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-ss-swcfg" }),
        urlPatterns: VIDEO_PATTERNS,
        resolveKey,
        resolveSignedUrl: async (cacheKey) => ({
          url: svideo(nameFromKey(cacheKey), "valid-swcfg"),
          expiresAt: inOneHour(),
        }),
      },
    },
    // Tiers 2 / 3b - client round-trip. No SW resolver: the page answers.
    pm: {
      cacheName: "e2e-ss-pm",
      rangeStorage: {
        adapter: () => new OPFSStorageAdapter({ directoryName: "e2e-ss-pm" }),
        urlPatterns: VIDEO_PATTERNS,
        resolveKey,
        clientResolveFallback: true,
      },
    },
    // No SW resolver - serves a URL-less signed stream from the page-persisted
    // manifest URL alone.
    persist: {
      cacheName: "e2e-ss-persist",
      rangeStorage: {
        adapter: () =>
          new OPFSStorageAdapter({ directoryName: "e2e-ss-persist" }),
        urlPatterns: VIDEO_PATTERNS,
        resolveKey,
      },
    },
  },
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
