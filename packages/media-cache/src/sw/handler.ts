/// <reference lib="webworker" />
import { keyToUrl } from "./key-to-url.js";
import { resolvePhysicalPath } from "../cache-key.js";
import { parseRangeHeader, buildRangeResponse } from "./range-utils.js";
import type { StorageLayout } from "../types.js";
import type { SWHandlerConfig, SWInstanceConfig, SWRangeStorageConfig } from "./types.js";

const DEFAULT_OPFS_DIR = "media-cache";
const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const DEFAULT_LAYOUT: StorageLayout = "mirror";

interface VideoMeta {
  totalSize: number;
  contentType: string;
  ranges?: [number, number][];
}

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

// ── OPFS Range serving helpers ──────────────────────────────────────────

let cachedDirHandle: FileSystemDirectoryHandle | null = null;
let cachedDirName: string | null = null;

async function getOPFSDir(
  dirName: string,
  create = false,
): Promise<FileSystemDirectoryHandle> {
  if (cachedDirHandle && cachedDirName === dirName) return cachedDirHandle;
  const root = await navigator.storage.getDirectory();
  cachedDirHandle = await root.getDirectoryHandle(dirName, { create });
  cachedDirName = dirName;
  return cachedDirHandle;
}

/**
 * Resolve a cache key to a `(parent, filename)` pair using the configured
 * storage layout. Mirrors `OPFSStorageAdapter.resolveHandle()` so the SW's
 * write/read paths line up byte-for-byte with what the main thread uses.
 *
 * - `"mirror"`: walks subdirectories matching the URL pathname so e.g.
 *   `/cdn/video/clip.mp4` becomes `<root>/cdn/video/clip.mp4` — readable
 *   from the OPFSStorageAdapter and inspectable in DevTools.
 * - `"flat"` / `"hashed"`: defer to `resolvePhysicalPath()` from
 *   `cache-key.ts`, which returns the same string the adapter uses.
 *
 * Returns `null` (instead of throwing) when `createDirs` is false and an
 * intermediate folder is missing — convenient for read-only paths.
 */
async function resolveOPFSHandle(
  dir: FileSystemDirectoryHandle,
  cacheKey: string,
  layout: StorageLayout,
  createDirs: boolean,
): Promise<{ parent: FileSystemDirectoryHandle; filename: string } | null> {
  const stripped = cacheKey.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
  const urlSegments = stripped.split("/").filter(Boolean);
  const basename = urlSegments.length > 0
    ? urlSegments[urlSegments.length - 1]
    : "data.bin";

  const physicalPath = resolvePhysicalPath(layout, cacheKey, basename);
  const segments = physicalPath.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  const filename = segments[segments.length - 1];
  let parent = dir;
  for (let i = 0; i < segments.length - 1; i++) {
    try {
      parent = await parent.getDirectoryHandle(segments[i], { create: createDirs });
    } catch (err: any) {
      if (!createDirs && err?.name === "NotFoundError") return null;
      throw err;
    }
  }
  return { parent, filename };
}

async function readMetaFromDir(
  dir: FileSystemDirectoryHandle,
  filename: string,
): Promise<VideoMeta | null> {
  try {
    const metaHandle = await dir.getFileHandle(filename + ".meta");
    const metaFile = await metaHandle.getFile();
    const text = await metaFile.text();
    return JSON.parse(text) as VideoMeta;
  } catch {
    return null;
  }
}

/**
 * Check whether [start, end] is fully contained within one of the cached
 * ranges recorded in the `.meta` sidecar. Falls back to the contiguous
 * heuristic (0..file.size) when no ranges are recorded.
 */
function isRangeFullyCached(
  start: number,
  end: number,
  meta: VideoMeta | null,
  fileSize: number,
): boolean {
  const ranges = meta?.ranges;
  if (!ranges || ranges.length === 0) {
    return start < fileSize && end < fileSize;
  }
  return ranges.some(([cs, ce]) => start >= cs && end <= ce);
}

/**
 * Merge overlapping/adjacent byte ranges into a minimal sorted set.
 */
function mergeRanges(ranges: [number, number][]): [number, number][] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    if (sorted[i][0] <= last[1] + 1) {
      last[1] = Math.max(last[1], sorted[i][1]);
    } else {
      merged.push(sorted[i]);
    }
  }
  return merged;
}

async function handleRangeRequest(
  event: FetchEvent,
  rangeConfig: SWRangeStorageConfig,
  url?: string,
): Promise<Response | null> {
  const {
    directoryName = DEFAULT_OPFS_DIR,
    resolveKey = (u: string) => u,
    layout = DEFAULT_LAYOUT,
  } = rangeConfig;

  const cacheKey = resolveKey(url ?? event.request.url);

  let rootDir: FileSystemDirectoryHandle;
  try {
    rootDir = await getOPFSDir(directoryName);
  } catch {
    return null;
  }

  // Read paths must NOT create intermediate directories — bail to "no
  // cached entry" if any segment is missing instead of polluting OPFS
  // with empty folders for every uncached video URL.
  const loc = await resolveOPFSHandle(rootDir, cacheKey, layout, false);
  if (!loc) return null;
  const { parent: dir, filename } = loc;

  let file: File | null = null;
  try {
    const fileHandle = await dir.getFileHandle(filename);
    file = await fileHandle.getFile();
    if (file.size === 0) file = null;
  } catch {
    file = null;
  }

  if (!file) return null;

  const meta = await readMetaFromDir(dir, filename);
  const totalSize = meta?.totalSize ?? file.size;
  const contentType = meta?.contentType ?? DEFAULT_CONTENT_TYPE;

  const rangeHeader = event.request.headers.get("Range");
  if (!rangeHeader) {
    if (file.size >= totalSize) {
      return new Response(file, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(file.size),
          "Accept-Ranges": "bytes",
        },
      });
    }
    return null;
  }

  const range = parseRangeHeader(rangeHeader, totalSize);
  if (!range) return null;

  if (isRangeFullyCached(range.start, range.end, meta, file.size)) {
    const actualEnd = Math.min(range.end, file.size - 1);
    const slice = file.slice(range.start, actualEnd + 1);
    return buildRangeResponse(slice, range.start, actualEnd, totalSize, contentType);
  }

  return null;
}

// ── Stream-while-cache: fetch from network and write to OPFS ────────────

async function writeRangeToOPFS(
  response: Response,
  requestUrl: string,
  config: SWRangeStorageConfig,
): Promise<void> {
  const {
    directoryName = DEFAULT_OPFS_DIR,
    resolveKey = (u: string) => u,
    layout = DEFAULT_LAYOUT,
  } = config;
  const cacheKey = resolveKey(requestUrl);

  const data = await response.arrayBuffer();
  if (data.byteLength === 0) return;

  const rootDir = await getOPFSDir(directoryName, true);
  const loc = await resolveOPFSHandle(rootDir, cacheKey, layout, true);
  if (!loc) return;
  const { parent: dir, filename } = loc;

  let rangeStart = 0;
  let rangeEnd = data.byteLength - 1;
  let totalSize = 0;

  const contentRange = response.headers.get("Content-Range");
  if (contentRange) {
    const m = contentRange.match(/bytes (\d+)-(\d+)\/(\d+|\*)/);
    if (m) {
      rangeStart = parseInt(m[1], 10);
      rangeEnd = parseInt(m[2], 10);
      if (m[3] !== "*") totalSize = parseInt(m[3], 10);
    }
  }

  if (totalSize === 0 && response.status === 200) {
    totalSize = data.byteLength;
  }

  const handle = await dir.getFileHandle(filename, { create: true });
  const writable = await handle.createWritable({ keepExistingData: true });
  if (rangeStart > 0) await writable.seek(rangeStart);
  await writable.write(data);
  await writable.close();

  const existingMeta = await readMetaFromDir(dir, filename);
  const existingRanges: [number, number][] = existingMeta?.ranges ?? [];
  existingRanges.push([rangeStart, rangeEnd]);
  const merged = mergeRanges(existingRanges);

  const ct =
    response.headers.get("Content-Type") ??
    existingMeta?.contentType ??
    DEFAULT_CONTENT_TYPE;
  const ts = Math.max(totalSize, existingMeta?.totalSize ?? 0);

  const metaHandle = await dir.getFileHandle(filename + ".meta", {
    create: true,
  });
  const metaWritable = await metaHandle.createWritable();
  await metaWritable.write(
    JSON.stringify({ totalSize: ts, contentType: ct, ranges: merged }),
  );
  await metaWritable.close();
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
 * from the cache. The SW is a **read-only serving layer** — all write/strategy
 * decisions are made by the main-thread `MediaCache` instance.
 *
 * Supports multiple storage backends:
 *
 * - **Cache API** (default): Uses native `caches.match()` for zero-copy serving.
 * - **Generic storage**: Any `SWStorageAdapter` — reads via `.read()`, wraps in Response.
 * - **OPFS Range**: Serves video byte ranges via `File.slice()`.
 *
 * On cache miss the handler falls through to the network. The main thread's
 * strategy engine (`cache.get()`, `cache.prefetch()`) handles writing to
 * storage with full metadata, TTL, eviction, and plugin support.
 *
 * ```ts
 * import { createMediaCacheSWHandler } from "media-cache/sw";
 *
 * const handler = createMediaCacheSWHandler({
 *   cacheName: "media-cache",
 *   urlPatterns: [/^https:\/\/cdn\.example\.com/],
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
    // and resolve the per-instance config. Requests without __mc use the
    // top-level config (single-instance / backwards compatible).
    const { instanceName, cleanUrl } = parseInstanceTag(event.request.url);
    const inst = resolveInstance(instanceName);

    // Build a clean request (without __mc QS) for network fallback
    const cleanRequest = cleanUrl !== event.request.url
      ? new Request(cleanUrl, event.request)
      : event.request;

    // Deny-list: if the URL matches an exclude pattern, let it through to the network
    if (excludePatterns && excludePatterns.length > 0 && matchesPatterns(cleanUrl, excludePatterns)) return;

    // Path 1: OPFS Range serving for video (with optional stream-while-cache)
    if (
      inst.rangeStorage &&
      matchesPatterns(cleanUrl, inst.rangeStorage.urlPatterns)
    ) {
      if (inst.rangeStorage.enableStreamCache) {
        const currentRangeStorage = inst.rangeStorage;
        let bgResolve!: () => void;
        const bgDone = new Promise<void>((r) => (bgResolve = r));

        event.respondWith(
          handleRangeRequest(event, currentRangeStorage, cleanUrl).then(async (cached) => {
            if (cached) {
              bgResolve();
              return cached;
            }
            const networkResp = await fetch(cleanRequest);
            if (networkResp.ok || networkResp.status === 206) {
              writeRangeToOPFS(
                networkResp.clone(),
                cleanUrl,
                currentRangeStorage,
              )
                .catch(() => {})
                .finally(bgResolve);
            } else {
              bgResolve();
            }
            return networkResp;
          }),
        );
        event.waitUntil(bgDone);
      } else {
        event.respondWith(
          handleRangeRequest(event, inst.rangeStorage, cleanUrl).then((response) => {
            if (response) return response;
            return fetch(cleanRequest);
          }),
        );
      }
      return;
    }

    // Path 2: Generic storage or Cache API serving (images, small files)
    // When __mc was present we already resolved the instance — skip urlPatterns.
    // When __mc is absent, apply urlPatterns as the routing filter.
    if (!instanceName && !matchesPatterns(cleanUrl, urlPatterns)) return;

    const cacheKey = inst.resolveKey(cleanUrl);

    if (inst.storage) {
      event.respondWith(
        serveFromGenericStorage(inst.storage, cacheKey).then(
          (response) => response ?? fetch(cleanRequest),
        ),
      );
    } else {
      event.respondWith(
        caches.open(inst.cacheName).then(async (cacheStore) => {
          const cached = await cacheStore.match(keyToUrl(cacheKey));
          return cached ?? fetch(cleanRequest);
        }),
      );
    }
  };
}
