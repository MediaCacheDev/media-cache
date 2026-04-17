import { defineConfig, type Plugin } from "vite";
import solidPlugin from "vite-plugin-solid";
import path from "path";

/**
 * Vite plugin that simulates a CDN origin for e2e tests.
 *
 * - Tracks requests to /cdn/* and exposes a JSON log at /__test-request-log
 *   (GET to read, DELETE to reset).
 * - Response headers can be controlled per-request via URL search params:
 *     /cdn/image.bin?cc=max-age%3D3600     → Cache-Control: max-age=3600
 *     /cdn/image.bin?cc=no-store            → Cache-Control: no-store
 *     /cdn/image.bin?etag=abc123            → ETag: "abc123"
 *   Default: Cache-Control: max-age=3600
 */
const VALID_BEARER_TOKEN = "test-token-abc123";
const VALID_SESSION_COOKIE = "sid=e2e-session-xyz";

function requestCounterPlugin(): Plugin {
  // Monotonic-counter namespaced logs: each test namespace records a "start"
  // sequence number when reset (DELETE). On read (GET), only entries with a
  // sequence number > start are returned. This gives parallel Playwright
  // workers their own isolated view of the shared server-side request log.
  let seq = 0;
  interface LogEntry { url: string; headers: Record<string, string>; s: number }
  const allLog: LogEntry[] = [];
  const nsStart = new Map<string, number>();

  return {
    name: "e2e-request-counter",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith("/__test-request-log")) {
          const parsed = new URL(req.url, "http://localhost");
          const ns = parsed.searchParams.get("ns") ?? "default";

          if (req.method === "DELETE") {
            nsStart.set(ns, seq);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end("[]");
            return;
          }
          const start = nsStart.get(ns) ?? 0;
          const entries = allLog
            .filter((e) => e.s > start)
            .map(({ url, headers }) => ({ url, headers }));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(entries));
          return;
        }

        if (req.url?.startsWith("/cdn/")) {
          allLog.push({
            url: req.url,
            headers: req.headers as Record<string, string>,
            s: ++seq,
          });

          const parsed = new URL(req.url, "http://localhost");

          // ── Auth: Bearer token routes (/cdn/auth/*) ──
          if (parsed.pathname.startsWith("/cdn/auth/")) {
            const authHeader = req.headers.authorization;
            if (authHeader !== `Bearer ${VALID_BEARER_TOKEN}`) {
              const body = JSON.stringify({ error: "unauthorized" });
              res.writeHead(401, {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
                "WWW-Authenticate": 'Bearer realm="e2e"',
              });
              res.end(body);
              return;
            }
            const body = "auth-ok-response";
            const authCc = parsed.searchParams.get("cc") ?? "max-age=3600";
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(Buffer.byteLength(body)),
              "Cache-Control": authCc,
            });
            res.end(body);
            return;
          }

          // ── Auth: Cookie-gated routes (/cdn/cookie/*) ──
          if (parsed.pathname.startsWith("/cdn/cookie/")) {
            const cookieHeader = req.headers.cookie ?? "";
            if (!cookieHeader.includes("sid=e2e-session-xyz")) {
              const body = JSON.stringify({ error: "forbidden" });
              res.writeHead(403, {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
              });
              res.end(body);
              return;
            }
            const body = "cookie-ok-response";
            const cookieCc = parsed.searchParams.get("cc") ?? "max-age=3600";
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(Buffer.byteLength(body)),
              "Cache-Control": cookieCc,
            });
            res.end(body);
            return;
          }

          // ── Signed URL simulation (/cdn/signed/*?token=X) ──
          // Returns 403 for token=expired, 200 with body for any other token.
          // Used to test resolveSignedUrl 403→re-resolve→retry flow.
          if (parsed.pathname.startsWith("/cdn/signed/")) {
            const token = parsed.searchParams.get("token");
            if (!token || token === "expired") {
              const body = JSON.stringify({ error: "token expired" });
              res.writeHead(403, {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
              });
              res.end(body);
              return;
            }
            const body = `signed-content-${parsed.pathname.split("/").pop()}`;
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(Buffer.byteLength(body)),
              "Cache-Control": "max-age=3600",
            });
            res.end(body);
            return;
          }

          const cc = parsed.searchParams.get("cc") ?? "max-age=3600";
          const etag = parsed.searchParams.get("etag");

          // Conditional request: If-None-Match matches the etag → 304
          if (etag && req.headers["if-none-match"] === `"${etag}"`) {
            const notModifiedHeaders: Record<string, string> = {
              "Cache-Control": cc,
              "ETag": `"${etag}"`,
            };
            res.writeHead(304, notModifiedHeaders);
            res.end();
            return;
          }

          // ── JSON: returns JSON body with application/json Content-Type ──
          // /cdn/json/config.json → {"version":1,"feature":"test"}
          // /cdn/json/users.json  → [{"id":1,"name":"Alice"}]
          // Arbitrary key after /cdn/json/ determines the cache key uniqueness.
          if (parsed.pathname.startsWith("/cdn/json/")) {
            const payload = parsed.searchParams.get("body") ?? '{"version":1,"feature":"test"}';
            const ct = parsed.searchParams.get("ct") ?? "application/json";
            res.writeHead(200, {
              "Content-Type": ct,
              "Content-Length": String(Buffer.byteLength(payload)),
              "Cache-Control": cc,
            });
            res.end(payload);
            return;
          }

          // ── Text: returns plain text with text/plain Content-Type ──
          if (parsed.pathname.startsWith("/cdn/text/")) {
            const payload = parsed.searchParams.get("body") ?? "hello from CDN";
            const ct = parsed.searchParams.get("ct") ?? "text/plain; charset=utf-8";
            res.writeHead(200, {
              "Content-Type": ct,
              "Content-Length": String(Buffer.byteLength(payload)),
              "Cache-Control": cc,
            });
            res.end(payload);
            return;
          }

          // ── Bench: configurable-size payload (/cdn/bench/*?size=N) ──
          if (parsed.pathname.startsWith("/cdn/bench/")) {
            const sizeParam = parseInt(parsed.searchParams.get("size") ?? "4096", 10);
            const size = Math.min(sizeParam, 4 * 1024 * 1024);
            const body = Buffer.alloc(size, 0x42);
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(size),
              "Cache-Control": "max-age=3600",
            });
            res.end(body);
            return;
          }

          // ── Video: range-aware route (/cdn/video/*?size=N) ──
          // Supports Range requests → 206, full requests → 200.
          // Each byte is deterministic: (index & 0xff) so tests can verify content.
          if (parsed.pathname.startsWith("/cdn/video/")) {
            const totalSize = Math.min(
              parseInt(parsed.searchParams.get("size") ?? "131072", 10),
              4 * 1024 * 1024,
            );
            const ct = parsed.searchParams.get("ct") ?? "video/mp4";
            const rangeHeader = req.headers.range;

            if (rangeHeader) {
              const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
              if (m) {
                let start = m[1] !== "" ? parseInt(m[1], 10) : 0;
                let end = m[2] !== "" ? parseInt(m[2], 10) : totalSize - 1;
                start = Math.max(0, Math.min(start, totalSize - 1));
                end = Math.max(start, Math.min(end, totalSize - 1));
                const len = end - start + 1;
                const chunk = Buffer.alloc(len);
                for (let i = 0; i < len; i++) chunk[i] = (start + i) & 0xff;
                res.writeHead(206, {
                  "Content-Type": ct,
                  "Content-Length": String(len),
                  "Content-Range": `bytes ${start}-${end}/${totalSize}`,
                  "Accept-Ranges": "bytes",
                });
                res.end(chunk);
                return;
              }
            }

            const body = Buffer.alloc(totalSize);
            for (let i = 0; i < totalSize; i++) body[i] = i & 0xff;
            res.writeHead(200, {
              "Content-Type": ct,
              "Content-Length": String(totalSize),
              "Accept-Ranges": "bytes",
            });
            res.end(body);
            return;
          }

          const responseHeaders: Record<string, string> = {
            "Content-Type": "application/octet-stream",
            "Content-Length": "15",
            "Cache-Control": cc,
          };
          if (etag) responseHeaders["ETag"] = `"${etag}"`;

          res.writeHead(200, responseHeaders);
          res.end("origin-response");
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [
    solidPlugin({ ssr: false }),
    requestCounterPlugin(),
  ],
  resolve: {
    alias: {
      "media-cache/core": path.resolve(__dirname, "../src/media-cache.ts"),
      "media-cache/memory": path.resolve(
        __dirname,
        "../src/storage/memory-storage.ts",
      ),
      "media-cache/web": path.resolve(__dirname, "../src/web/index.ts"),
      "media-cache/sw": path.resolve(__dirname, "../src/sw/index.ts"),
      "media-cache/sw-register": path.resolve(
        __dirname,
        "../src/sw-register.ts",
      ),
      "media-cache/solid": path.resolve(__dirname, "../src/solid/index.ts"),
      "media-cache/state-store": path.resolve(__dirname, "../src/state-store.ts"),
    },
  },
});
