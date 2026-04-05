/// <reference lib="webworker" />
import { keyToUrl } from "./key-to-url.js";
import { keyToFilename } from "./opfs-filename.js";
import { parseRangeHeader, buildRangeResponse } from "./range-utils.js";
import type { SWHandlerConfig, SWRangeStorageConfig, SWStorageAdapter } from "./types.js";

const DEFAULT_OPFS_DIR = "media-cache";
const DEFAULT_CONTENT_TYPE = "application/octet-stream";

interface VideoMeta {
  totalSize: number;
  contentType: string;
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

// ── OPFS Range serving helpers ──────────────────────────────────────────

let cachedDirHandle: FileSystemDirectoryHandle | null = null;
let cachedDirName: string | null = null;

async function getOPFSDir(
  dirName: string,
): Promise<FileSystemDirectoryHandle> {
  if (cachedDirHandle && cachedDirName === dirName) return cachedDirHandle;
  const root = await navigator.storage.getDirectory();
  cachedDirHandle = await root.getDirectoryHandle(dirName, { create: false });
  cachedDirName = dirName;
  return cachedDirHandle;
}

async function readMeta(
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

async function handleRangeRequest(
  event: FetchEvent,
  rangeConfig: SWRangeStorageConfig,
): Promise<Response | null> {
  const { directoryName = DEFAULT_OPFS_DIR, resolveKey = (u: string) => u } =
    rangeConfig;

  const cacheKey = resolveKey(event.request.url);
  const filename = keyToFilename(cacheKey);

  let dir: FileSystemDirectoryHandle;
  try {
    dir = await getOPFSDir(directoryName);
  } catch {
    return null;
  }

  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await dir.getFileHandle(filename);
  } catch {
    return null;
  }

  const file = await fileHandle.getFile();
  if (file.size === 0) return null;

  const meta = await readMeta(dir, filename);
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

  if (range.start < file.size) {
    const actualEnd = Math.min(range.end, file.size - 1);
    const slice = file.slice(range.start, actualEnd + 1);
    return buildRangeResponse(slice, range.start, actualEnd, totalSize, contentType);
  }

  return null;
}

// ── Generic storage serving ─────────────────────────────────────────────

async function serveFromGenericStorage(
  storage: SWStorageAdapter,
  cacheKey: string,
): Promise<Response | null> {
  const data = await storage.read(cacheKey);
  if (!data) return null;
  return new Response(data, {
    status: 200,
    headers: {
      "Content-Type": DEFAULT_CONTENT_TYPE,
      "Content-Length": String(data.byteLength),
    },
  });
}

// ── Write-through helpers ───────────────────────────────────────────────

async function writeThroughCacheApi(
  cacheName: string,
  cacheKey: string,
  response: Response,
): Promise<Response> {
  const clone = response.clone();
  try {
    const store = await caches.open(cacheName);
    const data = await clone.arrayBuffer();
    const syntheticResponse = new Response(data, {
      headers: {
        "Content-Length": String(data.byteLength),
        "Content-Type": response.headers.get("Content-Type") ?? DEFAULT_CONTENT_TYPE,
        "X-MediaCache-Key": cacheKey,
      },
    });
    await store.put(keyToUrl(cacheKey), syntheticResponse);
  } catch { /* best-effort */ }
  return response;
}

async function writeThroughStorage(
  storage: SWStorageAdapter & { write?(key: string, data: ArrayBuffer): Promise<void> },
  cacheKey: string,
  response: Response,
): Promise<Response> {
  if (!storage.write) return response;
  const clone = response.clone();
  try {
    const data = await clone.arrayBuffer();
    await storage.write(cacheKey, data);
  } catch { /* best-effort */ }
  return response;
}

// ── Main handler factory ────────────────────────────────────────────────

/**
 * Create a `fetch` event handler for a Service Worker that serves responses
 * from the cache. Supports multiple storage backends:
 *
 * - **Cache API** (default): Uses native `caches.match()` for zero-copy serving.
 * - **Generic storage**: Any `SWStorageAdapter` — reads via `.read()`, wraps in Response.
 * - **OPFS Range**: Serves video byte ranges via `File.slice()`.
 *
 * Optionally enables **write-through**: on cache miss, the SW fetches from
 * network AND writes the response to storage for next time.
 *
 * ```ts
 * import { createMediaCacheSWHandler } from "media-cache/sw";
 *
 * const handler = createMediaCacheSWHandler({
 *   cacheName: "media-cache",
 *   urlPatterns: [/^https:\/\/cdn\.example\.com/],
 *   writeThrough: true,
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
    resolveKey = (url: string) => url,
    writeThrough = false,
    rangeStorage,
  } = config;

  const sw = self as unknown as ServiceWorkerGlobalScope;
  sw.addEventListener("message", ((evt: ExtendableMessageEvent) => {
    if (evt.data?.type === "media-cache:claim") {
      sw.clients.claim();
    }
  }) as EventListener);

  return (event: FetchEvent) => {
    if (event.request.method !== "GET") return;

    // MSE sessions manage their own caching — let them through to the network
    if (event.request.headers.get("X-MediaCache-MSE")) return;

    // Path 1: OPFS Range serving for video
    if (
      rangeStorage &&
      matchesPatterns(event.request.url, rangeStorage.urlPatterns)
    ) {
      event.respondWith(
        handleRangeRequest(event, rangeStorage).then((response) => {
          if (response) return response;
          return fetch(event.request);
        }),
      );
      return;
    }

    // Path 2: Generic storage or Cache API serving (images, small files)
    if (!matchesPatterns(event.request.url, urlPatterns)) return;

    const cacheKey = resolveKey(event.request.url);

    if (storage) {
      // Generic storage path: read via adapter
      event.respondWith(
        serveFromGenericStorage(storage, cacheKey).then(async (response) => {
          if (response) return response;
          const networkResponse = await fetch(event.request);
          if (writeThrough && networkResponse.ok) {
            return writeThroughStorage(storage, cacheKey, networkResponse);
          }
          return networkResponse;
        }),
      );
    } else {
      // Cache API fast path: native caches.match() — zero-copy
      event.respondWith(
        caches.open(cacheName).then(async (cacheStore) => {
          const cached = await cacheStore.match(keyToUrl(cacheKey));
          if (cached) return cached;
          const networkResponse = await fetch(event.request);
          if (writeThrough && networkResponse.ok) {
            return writeThroughCacheApi(cacheName, cacheKey, networkResponse);
          }
          return networkResponse;
        }),
      );
    }
  };
}
