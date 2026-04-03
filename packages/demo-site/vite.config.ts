import { defineConfig, build as viteBuild, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import type { IncomingMessage, ServerResponse } from "http";
import { readFileSync } from "fs";
import { resolve } from "path";

interface SyntheticAsset { path: string; size: number; contentType: string; }
interface DiskAsset { path: string; diskPath: string; contentType: string; }

const SYNTHETIC_ASSETS: SyntheticAsset[] = [
  { path: "/api/media/video-small.mp4", size: 50_000, contentType: "video/mp4" },
  { path: "/api/media/video-large.mp4", size: 500_000, contentType: "video/mp4" },
  { path: "/api/media/image-1.jpg", size: 20_000, contentType: "image/jpeg" },
  { path: "/api/media/image-2.jpg", size: 35_000, contentType: "image/jpeg" },
  { path: "/api/media/image-3.jpg", size: 15_000, contentType: "image/jpeg" },
  { path: "/api/media/audio.mp3", size: 80_000, contentType: "audio/mpeg" },
  { path: "/api/media/document.pdf", size: 120_000, contentType: "application/pdf" },
  { path: "/api/media/large-file.bin", size: 2_000_000, contentType: "application/octet-stream" },
  { path: "/api/media/stream-5mb.bin", size: 5_242_880, contentType: "application/octet-stream" },
];

const MANTA_PATH = resolve(__dirname, "../../../alpha-video-test/src/assets/manta_1080p_yuva.webm");
const NIETZSCHE_DIR = resolve(__dirname, "src/assets/nietzsche");

const DISK_ASSETS: DiskAsset[] = [
  { path: "/api/media/manta.webm", diskPath: MANTA_PATH, contentType: "video/webm" },
  ...Array.from({ length: 10 }, (_, i) => ({
    path: `/api/media/nietzsche${i + 1}.jpg`,
    diskPath: resolve(NIETZSCHE_DIR, `nietzsche${i + 1}.jpg`),
    contentType: "image/jpeg",
  })),
];

const diskFileCache = new Map<string, Buffer>();

function loadDiskAsset(diskPath: string): Buffer | null {
  if (diskFileCache.has(diskPath)) return diskFileCache.get(diskPath)!;
  try {
    const buf = readFileSync(diskPath);
    diskFileCache.set(diskPath, buf);
    return buf;
  } catch {
    return null;
  }
}

function generateBody(size: number): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = i % 256;
  return buf;
}

function resolveAsset(pathname: string): { body: Buffer; contentType: string } | null {
  const synthetic = SYNTHETIC_ASSETS.find((a) => a.path === pathname);
  if (synthetic) return { body: generateBody(synthetic.size), contentType: synthetic.contentType };

  const disk = DISK_ASSETS.find((a) => a.path === pathname);
  if (disk) {
    const body = loadDiskAsset(disk.diskPath);
    if (body) return { body, contentType: disk.contentType };
  }
  return null;
}

function apiMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith("/api/")) return next();

  const asset = resolveAsset(url.pathname);
  if (!asset) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end(`Not Found: ${url.pathname}`);
    return;
  }

  const fullBody = asset.body;
  const contentType = asset.contentType;
  const etag = `"${url.pathname}-${fullBody.byteLength}"`;
  const cacheControl = "public, max-age=3600";

  // HEAD request — return headers only, no body
  if (req.method === "HEAD") {
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(fullBody.byteLength),
      "Accept-Ranges": "bytes",
      "ETag": etag,
      "Cache-Control": cacheControl,
    });
    res.end();
    return;
  }

  // Conditional request
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  // Range request
  const rangeHeader = req.headers["range"];
  if (rangeHeader) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (match) {
      const total = fullBody.byteLength;
      let start: number, end: number;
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
        const sliced = fullBody.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": contentType,
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Content-Length": String(sliced.byteLength),
          "Accept-Ranges": "bytes",
          "ETag": etag,
          "Cache-Control": cacheControl,
        });
        res.end(sliced);
        return;
      }
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
  }

  // Full response
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(fullBody.byteLength),
    "Accept-Ranges": "bytes",
    "ETag": etag,
    "Cache-Control": cacheControl,
  });
  res.end(fullBody);
}

const swEntry = resolve(__dirname, "src/sw-entry.ts");
const mediaCacheDist = resolve(__dirname, "../media-cache/dist");

const swAliases: Record<string, string> = {
  "media-cache/sw": resolve(mediaCacheDist, "sw.js"),
  "media-cache/sw-register": resolve(mediaCacheDist, "sw-register.js"),
  "media-cache": resolve(mediaCacheDist, "index.js"),
};

function serviceWorkerDevPlugin(): Plugin {
  let swBundle: string | null = null;

  return {
    name: "demo-sw-dev",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== "/sw-simulator.js") return next();

        if (!swBundle) {
          const result = await viteBuild({
            configFile: false,
            logLevel: "silent",
            build: {
              write: false,
              lib: { entry: swEntry, formats: ["iife"], name: "sw" },
              rollupOptions: { output: { inlineDynamicImports: true } },
            },
            resolve: { alias: swAliases },
          });
          const output = Array.isArray(result) ? result[0] : result;
          swBundle = (output as any).output[0].code;
        }

        res.setHeader("Content-Type", "application/javascript");
        res.end(swBundle);
      });

      server.watcher.on("change", (file) => {
        if (file === swEntry) swBundle = null;
      });
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    serviceWorkerDevPlugin(),
    {
      name: "media-cache-api-simulator",
      configureServer(server) {
        server.middlewares.use(apiMiddleware);
      },
    },
  ],
  build: {
    outDir: "dist",
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        "sw-simulator": swEntry,
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === "sw-simulator") return "sw-simulator.js";
          return "assets/[name]-[hash].js";
        },
      },
    },
  },
});
