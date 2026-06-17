/// <reference lib="webworker" />
import { keyToUrl } from "./key-to-url.js";
import { parseRangeHeader, buildRangeResponse } from "./range-utils.js";
import { RangeStore } from "../range-store.js";
import type { SWHandlerConfig, SWInstanceConfig, SWRangeStorageConfig } from "./types.js";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

function matchesPatterns(
  url: string,
  patterns?: (string | RegExp)[],
): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((p) =>
    typeof p === "string" ? url.startsWith(p) : p.test(url),
  );
}

// ── Multi-instance routing ──────────────────────────────────────────────

const MC_QS_PARAM = "__mc";

/**
 * Extract the `__mc` instance tag from a URL and return the clean URL
 * (with `__mc` stripped) plus the instance name.
 */
export function parseInstanceTag(url: string): {
  instanceName: string | null;
  cleanUrl: string;
} {
  const qIdx = url.indexOf("?");
  if (qIdx < 0) return { instanceName: null, cleanUrl: url };

  const hashIdx = url.indexOf("#", qIdx);
  const fragment = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const queryStr = hashIdx >= 0 ? url.slice(qIdx + 1, hashIdx) : url.slice(qIdx + 1);
  const base = url.slice(0, qIdx);

  const params = queryStr.split("&");
  let instanceName: string | null = null;
  const kept: string[] = [];

  for (const p of params) {
    const eqIdx = p.indexOf("=");
    const key = eqIdx >= 0 ? p.slice(0, eqIdx) : p;
    if (key === MC_QS_PARAM) {
      instanceName = eqIdx >= 0 ? decodeURIComponent(p.slice(eqIdx + 1)) : "";
    } else {
      kept.push(p);
    }
  }

  const cleanQuery = kept.length > 0 ? `?${kept.join("&")}` : "";
  return { instanceName, cleanUrl: `${base}${cleanQuery}${fragment}` };
}

/**
 * Resolved config for a single request — either from `instances[name]` or
 * the top-level config fields.
 */
interface ResolvedInstanceConfig {
  cacheName: string;
  storage?: { read(key: string): Promise<ArrayBuffer | null>; readContentType?(key: string): Promise<string | null> };
  resolveKey: (url: string) => string;
  rangeStorage?: SWRangeStorageConfig;
}

// ── RangeStore-backed range serving (serve-and-fill) ────────────────────

// One RangeStore per rangeStorage config (the adapter factory runs once).
const rangeStoreCache = new WeakMap<SWRangeStorageConfig, RangeStore>();

function getRangeStore(config: SWRangeStorageConfig): RangeStore {
  let store = rangeStoreCache.get(config);
  if (!store) {
    store = new RangeStore(config.adapter());
    rangeStoreCache.set(config, store);
  }
  return store;
}

/**
 * Manifest-driven range serving over a `RangeStore`.
 *
 * Returns a `206`/`200` response when the key has a streaming manifest
 * (registered by the main thread's `cache.stream()`), serving cached bytes and
 * **filling** any missing ranges from the network as the player seeks.
 *
 * Returns `null` when no manifest exists for the key, so the caller can fall
 * through to the generic/cache/network paths — a bare `<video src>` that was
 * never streamed is never implicitly cached.
 */
async function serveRangeIfManifest(
  event: FetchEvent,
  config: SWRangeStorageConfig,
  url: string,
): Promise<Response | null> {
  const resolveKey = config.resolveKey ?? ((u: string) => u);
  const key = resolveKey(url);
  const store = getRangeStore(config);

  let manifest;
  try {
    manifest = await store.getManifest(key);
  } catch {
    return null;
  }

  const hasManifest =
    manifest.totalSize != null ||
    manifest.ranges.length > 0 ||
    manifest.fragments.length > 0 ||
    (manifest.segments?.length ?? 0) > 0;
  if (!hasManifest) return null;

  const contentType = manifest.contentType ?? DEFAULT_CONTENT_TYPE;
  let totalSize = manifest.totalSize ?? null;
  const rangeHeader = event.request.headers.get("Range");

  // No Range header → serve the whole file when we know its size.
  if (!rangeHeader) {
    if (totalSize == null) return null;
    const data = await fillAndRead(store, key, url, 0, totalSize, totalSize);
    if (!data) return null;
    return new Response(data, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  }

  // A concrete totalSize is needed to resolve suffix/open ranges and to build
  // the Content-Range header. Discover it once if the manifest didn't carry it.
  if (totalSize == null) {
    totalSize = await discoverTotalSize(url);
    if (totalSize == null) return null;
    await store.setMeta(key, { totalSize });
  }

  const range = parseRangeHeader(rangeHeader, totalSize);
  if (!range) return null;

  const data = await fillAndRead(store, key, url, range.start, range.end + 1, totalSize);
  if (!data) return null;
  return buildRangeResponse(
    new Blob([data], { type: contentType }),
    range.start,
    range.end,
    totalSize,
    contentType,
  );
}

/**
 * Read [start, end) from the store, fetching and persisting any missing gaps
 * from the network first (serve-and-fill). Returns null on a network failure.
 */
async function fillAndRead(
  store: RangeStore,
  key: string,
  url: string,
  start: number,
  end: number,
  totalSize: number,
): Promise<ArrayBuffer | null> {
  const clampedEnd = Math.min(end, totalSize);
  if (clampedEnd <= start) return new ArrayBuffer(0);

  const missing = await store.getMissing(key, start, clampedEnd);
  for (const gap of missing) {
    const ok = await fetchAndStoreRange(store, key, url, gap.start, gap.end);
    if (!ok) return null;
  }
  return store.readRange(key, start, clampedEnd);
}

/**
 * Fetch bytes [start, end) from the network and write them into the store.
 *
 * The SW's own `fetch()` does not re-enter the fetch handler, so there is no
 * recursion. A single `bytes=` range is CORS-safelisted; reading the body
 * still requires the origin to be CORS-enabled (same constraint as before).
 */
async function fetchAndStoreRange(
  store: RangeStore,
  key: string,
  url: string,
  start: number,
  end: number,
): Promise<boolean> {
  let resp: Response;
  try {
    resp = await fetch(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
  } catch {
    return false;
  }
  if (!resp.ok && resp.status !== 206) return false;

  const buf = await resp.arrayBuffer();
  if (buf.byteLength === 0) return false;

  const ct = resp.headers.get("Content-Type");

  if (resp.status === 200) {
    // Server ignored the Range — body is the whole file from offset 0.
    await store.writeRange(key, 0, buf);
    await store.setMeta(key, {
      totalSize: buf.byteLength,
      contentType: ct ?? undefined,
    });
    return true;
  }

  let writeStart = start;
  const contentRange = resp.headers.get("Content-Range");
  const m = contentRange?.match(/bytes (\d+)-(\d+)\/(\d+|\*)/);
  if (m) {
    writeStart = parseInt(m[1], 10);
    if (m[3] !== "*") await store.setMeta(key, { totalSize: parseInt(m[3], 10) });
  }
  await store.writeRange(key, writeStart, buf);
  if (ct) await store.setMeta(key, { contentType: ct });
  return true;
}

/** Discover the resource's total size via a `bytes=0-0` probe. */
async function discoverTotalSize(url: string): Promise<number | null> {
  let resp: Response;
  try {
    resp = await fetch(url, { headers: { Range: "bytes=0-0" } });
  } catch {
    return null;
  }
  const contentRange = resp.headers.get("Content-Range");
  const m = contentRange?.match(/\/(\d+)\s*$/);
  if (m) return parseInt(m[1], 10);
  if (resp.status === 200) {
    const cl = resp.headers.get("Content-Length");
    if (cl) return parseInt(cl, 10);
  }
  return null;
}

// ── Generic storage serving ─────────────────────────────────────────────

async function serveFromGenericStorage(
  storage: { read(key: string): Promise<ArrayBuffer | null>; readContentType?(key: string): Promise<string | null> },
  cacheKey: string,
): Promise<Response | null> {
  const data = await storage.read(cacheKey);
  if (!data) return null;
  const contentType = (storage.readContentType
    ? await storage.readContentType(cacheKey)
    : null) ?? DEFAULT_CONTENT_TYPE;
  return new Response(data, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(data.byteLength),
    },
  });
}

// ── Main handler factory ────────────────────────────────────────────────

/**
 * Create a `fetch` event handler for a Service Worker that serves responses
 * from the cache.
 *
 * Two serving paths, in priority order:
 *
 * - **Range serving** (`rangeStorage`): manifest-driven `206 Partial Content`
 *   over a `RangeStore` on any worker-visible adapter (OPFS, IndexedDB, Cache
 *   API, custom). Serves cached bytes and **fills** missing ranges from the
 *   network as the player seeks (serve-and-fill). Only keys registered by the
 *   main thread's `cache.stream()` are served; a bare `<video src>` that was
 *   never streamed passes through to the network uncached.
 * - **Blob serving** (`storage` / `cacheName`): images and small files served
 *   read-only via the generic adapter (`.read()`) or the native Cache API
 *   (`caches.match()`); writes/strategy stay on the main-thread `MediaCache`.
 *
 * On a miss the handler falls through to the network.
 *
 * ```ts
 * import { createMediaCacheSWHandler } from "media-cache/sw";
 * import { OPFSStorageAdapter } from "media-cache/web";
 *
 * const handler = createMediaCacheSWHandler({
 *   cacheName: "media-cache",
 *   rangeStorage: {
 *     adapter: () => new OPFSStorageAdapter({ directoryName: "mc-video" }),
 *     resolveKey: (url) => new URL(url).pathname,
 *   },
 * });
 *
 * self.addEventListener("fetch", handler);
 * self.addEventListener("install", () => (self as any).skipWaiting());
 * self.addEventListener("activate", (e) =>
 *   (e as any).waitUntil((self as any).clients.claim()),
 * );
 * ```
 */
export function createMediaCacheSWHandler(
  config: SWHandlerConfig,
): (event: FetchEvent) => void {
  const {
    cacheName,
    storage,
    urlPatterns,
    excludePatterns,
    resolveKey = (url: string) => url,
    rangeStorage,
    instances,
  } = config;

  const defaultResolved: ResolvedInstanceConfig = {
    cacheName,
    storage,
    resolveKey,
    rangeStorage,
  };

  function resolveInstance(
    instanceName: string | null,
  ): ResolvedInstanceConfig {
    if (instanceName && instances?.[instanceName]) {
      const inst = instances[instanceName];
      return {
        cacheName: inst.cacheName,
        storage: inst.storage,
        resolveKey: inst.resolveKey ?? resolveKey,
        rangeStorage: inst.rangeStorage,
      };
    }
    return defaultResolved;
  }

  const sw = self as unknown as ServiceWorkerGlobalScope;
  sw.addEventListener("message", ((evt: ExtendableMessageEvent) => {
    if (evt.data?.type === "media-cache:claim") {
      sw.clients.claim();
    }
  }) as EventListener);

  return (event: FetchEvent) => {
    if (event.request.method !== "GET") return;

    // Internal MediaCache fetches (strategy revalidation, network-first, etc.)
    // must reach the origin — strip the marker header, skip the browser HTTP
    // cache (cache:'no-store'), and forward a clean request. The response
    // still carries the original Cache-Control/ETag headers so the library
    // can compute TTL from them.
    if (event.request.headers.get("X-MediaCache-Bypass")) {
      const headers = new Headers(event.request.headers);
      headers.delete("X-MediaCache-Bypass");
      event.respondWith(
        fetch(new Request(event.request, { headers, cache: "no-store" })),
      );
      return;
    }

    // MSE sessions manage their own caching — let them through to the network
    if (event.request.headers.get("X-MediaCache-MSE")) return;

    // Multi-instance routing: extract __mc tag, strip it from the URL,
    // and resolve the per-instance config. Requests without __mc fall
    // back to the top-level (single-instance) config.
    const { instanceName, cleanUrl } = parseInstanceTag(event.request.url);
    const inst = resolveInstance(instanceName);

    // Build a clean request (without __mc QS) for network fallback
    const cleanRequest = cleanUrl !== event.request.url
      ? new Request(cleanUrl, event.request)
      : event.request;

    // Deny-list: if the URL matches an exclude pattern, let it through to the network
    if (excludePatterns && excludePatterns.length > 0 && matchesPatterns(cleanUrl, excludePatterns)) return;

    const rangeEligible =
      !!inst.rangeStorage &&
      matchesPatterns(cleanUrl, inst.rangeStorage.urlPatterns);

    // Routing filter for the generic/Cache-API path. When __mc was present we
    // already resolved the instance — skip urlPatterns. When __mc is absent,
    // apply urlPatterns. Range-eligible requests are always handled (the range
    // serving falls back to this same generic/cache/network logic on a miss).
    const genericEligible =
      !!instanceName || matchesPatterns(cleanUrl, urlPatterns);

    if (!rangeEligible && !genericEligible) return;

    const cacheKey = inst.resolveKey(cleanUrl);
    const rangeStorage = inst.rangeStorage;

    event.respondWith(
      (async (): Promise<Response> => {
        // Path 1: manifest-driven Range serving (serve-and-fill). Returns null
        // when the key has no streaming manifest — fall through, never auto-cache.
        if (rangeEligible && rangeStorage) {
          const ranged = await serveRangeIfManifest(event, rangeStorage, cleanUrl);
          if (ranged) return ranged;
        }

        // Path 2: generic storage / Cache API serving (images, small files).
        if (inst.storage) {
          const response = await serveFromGenericStorage(inst.storage, cacheKey);
          return response ?? fetch(cleanRequest);
        }
        const cacheStore = await caches.open(inst.cacheName);
        const cached = await cacheStore.match(keyToUrl(cacheKey));
        return cached ?? fetch(cleanRequest);
      })(),
    );
  };
}
