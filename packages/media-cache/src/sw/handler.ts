/// <reference lib="webworker" />
import { keyToUrl } from "./key-to-url.js";
import { keyToFilename } from "./opfs-filename.js";
import { parseRangeHeader, buildRangeResponse } from "./range-utils.js";
import type { SWHandlerConfig, SWRangeStorageConfig } from "./types.js";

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
    // No Range header — serve the full file only if fully downloaded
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
    // Incomplete file, no Range header — fall through to network
    return null;
  }

  const range = parseRangeHeader(rangeHeader, totalSize);
  if (!range) return null;

  // Can we serve this range from what's been cached so far?
  if (range.start < file.size) {
    const actualEnd = Math.min(range.end, file.size - 1);
    const slice = file.slice(range.start, actualEnd + 1);
    return buildRangeResponse(slice, range.start, actualEnd, totalSize, contentType);
  }

  // Requested range is beyond what we have — fall through to network
  return null;
}

// ── Main handler factory ────────────────────────────────────────────────

/**
 * Create a `fetch` event handler for a Service Worker that serves responses
 * from the same Cache API bucket that `CacheApiStorageAdapter` writes to,
 * and optionally serves video Range requests from OPFS via `File.slice()`.
 *
 * Usage in your SW entry file:
 * ```ts
 * import { createMediaCacheSWHandler } from "media-cache/sw";
 *
 * const handler = createMediaCacheSWHandler({
 *   cacheName: "media-cache",
 *   urlPatterns: [/^https:\/\/cdn\.example\.com/],
 *   rangeStorage: {
 *     directoryName: "media-cache",
 *     urlPatterns: [/\.mp4$/, /\.webm$/],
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
    urlPatterns,
    resolveKey = (url: string) => url,
    rangeStorage,
  } = config;

  // Listen for re-claim requests from the main thread.
  // After a hard refresh (Cmd+Shift+R), the controller is cleared and
  // clients.claim() won't re-fire because the SW is already active.
  // The sw-register module posts this message to prompt a re-claim.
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

    // Path 2: Cache API direct serving (images, small files)
    if (!matchesPatterns(event.request.url, urlPatterns)) return;

    event.respondWith(
      caches.open(cacheName).then(async (cacheStore) => {
        const cacheKey = resolveKey(event.request.url);
        const cached = await cacheStore.match(keyToUrl(cacheKey));
        if (cached) return cached;
        return fetch(event.request);
      }),
    );
  };
}
