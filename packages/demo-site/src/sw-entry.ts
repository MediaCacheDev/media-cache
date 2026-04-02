/// <reference lib="webworker" />
import { createSimulator } from "media-cache-server-simulator";
import type { SimulatorConfig } from "media-cache-server-simulator";
import { keyToUrl } from "media-cache/sw";

declare const self: ServiceWorkerGlobalScope;

const MEDIA_CACHE_BUCKET = "demo-site-cache";

const DEFAULT_ASSETS = [
  { path: "/api/media/video-small.mp4", size: 50_000, contentType: "video/mp4" },
  { path: "/api/media/video-large.mp4", size: 500_000, contentType: "video/mp4" },
  { path: "/api/media/manta.webm", size: 10_485_760, contentType: "video/webm" },
  { path: "/api/media/image-1.jpg", size: 20_000, contentType: "image/jpeg" },
  { path: "/api/media/image-2.jpg", size: 35_000, contentType: "image/jpeg" },
  { path: "/api/media/image-3.jpg", size: 15_000, contentType: "image/jpeg" },
  { path: "/api/media/audio.mp3", size: 80_000, contentType: "audio/mpeg" },
  { path: "/api/media/document.pdf", size: 120_000, contentType: "application/pdf" },
  { path: "/api/media/large-file.bin", size: 2_000_000, contentType: "application/octet-stream" },
  { path: "/api/media/stream-5mb.bin", size: 5_242_880, contentType: "application/octet-stream" },
  ...Array.from({ length: 10 }, (_, i) => ({
    path: `/api/media/nietzsche${i + 1}.jpg`,
    size: 80_000 + Math.floor(i * 12_000),
    contentType: "image/jpeg",
  })),
];

let simConfig: SimulatorConfig = {
  assets: DEFAULT_ASSETS,
  headers: {
    cacheControl: "public, max-age=3600",
    etag: true,
    acceptRanges: true,
  },
};

let simulator = createSimulator(simConfig);

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (data?.type === "UPDATE_CONFIG") {
    simConfig = { ...simConfig, ...data.config };
    simulator = createSimulator(simConfig);
  }
  if (data?.type === "ADD_ASSET") {
    simulator.addAsset(data.asset);
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;

  // media-cache: serve cached images directly (no blob URLs needed)
  if (url.pathname.startsWith("/api/media/") && !url.pathname.includes("video") && !url.pathname.includes("stream")) {
    event.respondWith(serveCachedOrSimulate(event.request));
    return;
  }

  // Simulator: handle all /api/ requests
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(handleApiRequest(event.request));
    return;
  }
});

/**
 * Try the media-cache Cache API bucket first (same bucket CacheApiStorageAdapter
 * writes to). On miss, fall through to the simulator to generate the response.
 */
async function serveCachedOrSimulate(request: Request): Promise<Response> {
  try {
    const cacheKey = new URL(request.url).pathname;
    const bucket = await caches.open(MEDIA_CACHE_BUCKET);
    const cached = await bucket.match(keyToUrl(cacheKey));
    if (cached) return cached;
  } catch {
    // Cache lookup failed — fall through to simulator
  }
  return handleApiRequest(request);
}

async function handleApiRequest(request: Request): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const [k, v] of request.headers.entries()) {
    headers[k] = v;
  }

  const result = await simulator.handleRequest({
    url: request.url,
    method: request.method,
    headers,
  });

  if (result.body instanceof ReadableStream) {
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    });
  }

  return new Response(result.body as ArrayBuffer | null, {
    status: result.status,
    headers: result.headers,
  });
}
