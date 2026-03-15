// Service Worker for MediaCache Demo
// Intercepts fetch requests to /api/* and delegates to the server simulator

let simulator = null;

const ASSETS = [
  { path: "/api/media/video-small.mp4", size: 50_000, contentType: "video/mp4" },
  { path: "/api/media/video-large.mp4", size: 500_000, contentType: "video/mp4" },
  { path: "/api/media/image-1.jpg", size: 20_000, contentType: "image/jpeg" },
  { path: "/api/media/image-2.jpg", size: 35_000, contentType: "image/jpeg" },
  { path: "/api/media/image-3.jpg", size: 15_000, contentType: "image/jpeg" },
  { path: "/api/media/audio.mp3", size: 80_000, contentType: "audio/mpeg" },
  { path: "/api/media/document.pdf", size: 120_000, contentType: "application/pdf" },
  { path: "/api/media/large-file.bin", size: 2_000_000, contentType: "application/octet-stream" },
];

// Default simulator config — updatable via postMessage
let simConfig = {
  assets: ASSETS,
  headers: {
    cacheControl: "public, max-age=3600",
    etag: true,
    acceptRanges: true,
  },
};

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "UPDATE_CONFIG") {
    simConfig = { ...simConfig, ...event.data.config };
    simulator = null; // Force rebuild
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (!url.pathname.startsWith("/api/")) return;

  event.respondWith(handleApiRequest(event.request));
});

async function handleApiRequest(request) {
  if (!simulator) {
    // Dynamic import — the build bundles server-simulator into the SW
    // For development, we use a simple inline version
    simulator = createInlineSimulator(simConfig);
  }

  const headers = {};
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

  return new Response(result.body, {
    status: result.status,
    headers: result.headers,
  });
}

// Inline minimal simulator for the SW context (avoids module import complexity)
function createInlineSimulator(config) {
  const assetMap = new Map();
  for (const asset of config.assets || []) {
    assetMap.set(asset.path, asset);
  }

  function generateBody(size) {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i++) buf[i] = i % 256;
    return buf.buffer;
  }

  async function handleRequest(req) {
    // Latency simulation
    if (config.latency) {
      const ms = config.latency.fixedMs || (
        config.latency.minMs != null
          ? config.latency.minMs + Math.random() * ((config.latency.maxMs || 0) - config.latency.minMs)
          : 0
      );
      if (ms > 0) await new Promise(r => setTimeout(r, ms));
    }

    // Error simulation
    if (config.errors?.forceStatus) {
      return {
        status: config.errors.forceStatus,
        headers: { "Content-Type": "text/plain" },
        body: new TextEncoder().encode("Simulated error").buffer,
      };
    }
    if (config.errors?.rate503 && Math.random() < config.errors.rate503) {
      return {
        status: 503,
        headers: { "Content-Type": "text/plain", "Retry-After": "5" },
        body: new TextEncoder().encode("Service Unavailable").buffer,
      };
    }

    const url = new URL(req.url);
    const path = url.pathname;
    const asset = assetMap.get(path);

    if (!asset) {
      return {
        status: 404,
        headers: { "Content-Type": "text/plain" },
        body: new TextEncoder().encode("Not Found: " + path).buffer,
      };
    }

    const fullBody = generateBody(asset.size);
    const contentType = asset.contentType || "application/octet-stream";
    const etag = `"${path}-${asset.size}"`;

    // Conditional request
    const ifNoneMatch = req.headers?.["if-none-match"];
    if (ifNoneMatch === etag) {
      return { status: 304, headers: { "ETag": etag }, body: null };
    }

    // Range request
    const rangeHeader = req.headers?.["range"];
    if (rangeHeader) {
      const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
      if (match) {
        let start, end;
        const total = fullBody.byteLength;
        if (match[1] === "" && match[2] !== "") {
          const suffix = parseInt(match[2], 10);
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else if (match[1] !== "" && match[2] === "") {
          start = parseInt(match[1], 10);
          end = total - 1;
        } else {
          start = parseInt(match[1], 10);
          end = parseInt(match[2], 10);
        }
        if (start <= end && start < total) {
          end = Math.min(end, total - 1);
          const sliced = fullBody.slice(start, end + 1);
          return {
            status: 206,
            headers: {
              "Content-Type": contentType,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Content-Length": String(sliced.byteLength),
              "Accept-Ranges": "bytes",
              "ETag": etag,
            },
            body: sliced,
          };
        }
        return {
          status: 416,
          headers: { "Content-Range": `bytes */${total}` },
          body: new ArrayBuffer(0),
        };
      }
    }

    return {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(fullBody.byteLength),
        "Accept-Ranges": "bytes",
        "ETag": etag,
        ...(config.headers?.cacheControl ? { "Cache-Control": config.headers.cacheControl } : {}),
      },
      body: fullBody,
    };
  }

  return { handleRequest };
}
