import { defineConfig, type Plugin } from "vite";
import solidPlugin from "vite-plugin-solid";
import path from "path";
import { createRequire } from "module";

// Shared Range-aware fixture route (CJS, also used by test-server/index.js).
// Serves the real ffmpeg-generated media under /cdn/media/* — run
// `make fixtures` to generate test-server/media/.
const require = createRequire(import.meta.url);
const { serveMedia } = require("../../../test-server/media-route.js");
const MEDIA_DIR = path.resolve(__dirname, "../../../test-server/media");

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
  // Flaky endpoint: per-URL attempt counter. The map key is the full URL (with
  // query string) so tests can make each flow unique via `?t=<timestamp>`.
  const flakyAttempts = new Map<string, number>();
  // Signed-URL routes: tokens revoked at runtime via POST /__signed-revoke.
  // Lets a test seed a cache entry with a then-valid token and have the
  // server 403 that same token later — the "reused signed URL went stale"
  // scenario that earns the one free re-resolution.
  const revokedTokens = new Set<string>();
  // Live-style HLS playlists: per-URL poll counter (each refresh reveals one
  // more segment). DELETE /cdn/live/<tag>.m3u8 resets.
  const livePolls = new Map<string, number>();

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

        // ── Signed-token revocation (POST adds, DELETE clears all) ──
        if (req.url?.startsWith("/__signed-revoke")) {
          const parsed = new URL(req.url, "http://localhost");
          if (req.method === "DELETE") {
            revokedTokens.clear();
          } else {
            const token = parsed.searchParams.get("token");
            if (token) revokedTokens.add(token);
          }
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.url?.startsWith("/cdn/")) {
          allLog.push({
            url: req.url,
            headers: req.headers as Record<string, string>,
            s: ++seq,
          });

          const parsed = new URL(req.url, "http://localhost");

          // ── Real video fixtures (/cdn/media/*) ──
          // Range-aware serving of the ffmpeg-generated assets, same
          // implementation as the mobile test server's /media/* route
          // (206/416, per-extension Content-Type, ?__throttle_kbps pacing).
          // Request accounting (URLs + Range headers) comes for free from
          // the request log above. Token gate: /cdn/media/*?token=expired
          // (or a token revoked via /__signed-revoke) → 403 (mirrors
          // /signed-media/* on the mobile server) — used by the signed-HLS
          // re-resolve test (V3.10).
          if (parsed.pathname.startsWith("/cdn/media/")) {
            const mediaToken = parsed.searchParams.get("token");
            if (
              mediaToken === "expired" ||
              (mediaToken !== null && revokedTokens.has(mediaToken))
            ) {
              res.writeHead(403, { "Content-Type": "text/plain" });
              res.end("Forbidden – token expired");
              return;
            }
            serveMedia(
              req,
              res,
              parsed,
              decodeURIComponent(parsed.pathname.slice("/cdn/media/".length)),
              MEDIA_DIR,
              // Token-gated requests must never be replayed by the browser
              // HTTP cache: a 200 cached under `?token=t1` would keep serving
              // after t1 is revoked and the 403 → re-resolve path would never
              // run. `Vary: *` marks the response as never-reusable without
              // touching Cache-Control (which media-cache parses for TTL).
              mediaToken !== null ? { Vary: "*" } : undefined,
            );
            return;
          }

          // ── Live-style HLS media playlist (/cdn/live/<tag>.m3u8) ──
          // Simulates a live origin: each poll of the playlist reveals one
          // more real 2 s segment (starting with two so playback can begin),
          // referencing the v240 fixture rendition at /cdn/media/hls/. Once
          // all five segments are out, EXT-X-ENDLIST is appended (the event
          // ends). `no-store` — a live playlist must never be served stale
          // by the browser HTTP cache. DELETE resets the per-URL counter.
          if (
            parsed.pathname.startsWith("/cdn/live/") &&
            parsed.pathname.endsWith(".m3u8")
          ) {
            if (req.method === "DELETE") {
              livePolls.delete(parsed.pathname);
              res.writeHead(204);
              res.end();
              return;
            }
            const poll = (livePolls.get(parsed.pathname) ?? 0) + 1;
            livePolls.set(parsed.pathname, poll);
            const TOTAL_SEGS = 5;
            const visible = Math.min(1 + poll, TOTAL_SEGS);
            const lines = [
              "#EXTM3U",
              "#EXT-X-VERSION:3",
              "#EXT-X-TARGETDURATION:2",
              "#EXT-X-MEDIA-SEQUENCE:0",
            ];
            for (let i = 0; i < visible; i++) {
              lines.push("#EXTINF:2.000000,");
              lines.push(`/cdn/media/hls/v240_${String(i).padStart(3, "0")}.ts`);
            }
            if (visible >= TOTAL_SEGS) lines.push("#EXT-X-ENDLIST");
            lines.push("");
            const body = lines.join("\n");
            res.writeHead(200, {
              "Content-Type": "application/vnd.apple.mpegurl",
              "Content-Length": String(Buffer.byteLength(body)),
              "Cache-Control": "no-store",
            });
            res.end(body);
            return;
          }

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

          // ── Flaky endpoint (retry / reconnect e2e) ────────────
          // /cdn/flaky/<key>?failUntil=N&status=S&body=ok
          //   - First N requests to this exact URL respond with status `S`
          //     (default 503). Subsequent requests respond 200 with `body`.
          //   - `?always=1` → never recover, every request returns S (useful
          //     for `exhausted` tests).
          //   - `?t=<timestamp>` is the conventional cache-buster / isolation
          //     key — each test should pass a unique `t` so counters don't
          //     leak between tests.
          //   - `DELETE /cdn/flaky/<key>?...` resets the counter for that URL.
          if (parsed.pathname.startsWith("/cdn/flaky/")) {
            const flakyKey = req.url!;
            if (req.method === "DELETE") {
              flakyAttempts.delete(flakyKey);
              res.writeHead(204);
              res.end();
              return;
            }
            const failUntil = parseInt(parsed.searchParams.get("failUntil") ?? "2", 10);
            const failStatus = parseInt(parsed.searchParams.get("status") ?? "503", 10);
            const always = parsed.searchParams.get("always") === "1";
            const attempt = (flakyAttempts.get(flakyKey) ?? 0) + 1;
            flakyAttempts.set(flakyKey, attempt);

            const shouldFail = always || attempt <= failUntil;
            if (shouldFail) {
              const body = JSON.stringify({ error: "flaky", attempt, failStatus });
              res.writeHead(failStatus, {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
                // Flaky responses are explicitly non-cacheable so retry
                // replays actually hit the server every time.
                "Cache-Control": "no-store",
                "X-Flaky-Attempt": String(attempt),
                ...(failStatus === 429 ? { "Retry-After": "1" } : {}),
              });
              res.end(body);
              return;
            }

            const okBody = parsed.searchParams.get("body") ?? `flaky-ok-attempt-${attempt}`;
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(Buffer.byteLength(okBody)),
              "Cache-Control": "max-age=3600",
              "X-Flaky-Attempt": String(attempt),
            });
            res.end(okBody);
            return;
          }

          // ── Signed URL simulation (/cdn/signed/*?token=X) ──
          // Returns 403 for token=expired or any token revoked via
          // /__signed-revoke, 200 with body for any other token.
          // Used to test resolveSignedUrl 403→re-resolve→retry flow.
          if (parsed.pathname.startsWith("/cdn/signed/")) {
            const token = parsed.searchParams.get("token");
            if (!token || token === "expired" || revokedTokens.has(token)) {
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
              // Keep Chrome's HTTP cache out of the loop (Vary: * is never
              // reusable) without touching Cache-Control, which media-cache
              // parses for the entry TTL. Without this, a re-fetch of a
              // REUSED signed URL after server-side revocation would be
              // served 200 straight from the browser cache and the 403
              // re-resolution path would never be exercised.
              "Vary": "*",
            });
            res.end(body);
            return;
          }

          // ── Signed VIDEO: range-aware + token-gated (/cdn/svideo/*?size=N&token=X) ──
          // 403 when the token is missing/`expired`/`bad`; otherwise serves
          // deterministic range-aware bytes (byte[i] === i & 0xff), exactly like
          // /cdn/video/ but behind a signature. Used to exercise signed-URL
          // resolvers on the streaming (RangeManifest) path — page (MSE) and SW.
          // The full request URL (incl. ?token=) is recorded in the request log
          // so tests can assert *which* resolver tier minted the URL.
          if (parsed.pathname.startsWith("/cdn/svideo/")) {
            const token = parsed.searchParams.get("token");
            if (!token || token === "expired" || token === "bad") {
              const body = JSON.stringify({ error: "signature invalid" });
              res.writeHead(403, {
                "Content-Type": "application/json",
                "Content-Length": String(Buffer.byteLength(body)),
              });
              res.end(body);
              return;
            }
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

          // ── Bench: configurable-size payload (/cdn/bench/*?size=N&delay=M) ──
          // `?delay=M` (milliseconds, capped at 5000) holds the response open
          // for `M` ms before flushing the body. This is what the priority-
          // ordering e2e test uses to build a "blocker" download that stays in
          // flight while subsequent low/normal/high gets queue up — proves the
          // engine pops by priority rather than FIFO when a slot frees up.
          // Mirrors `__delay_ms` in `test-server/server.ts` used by the native
          // bridges' priority tests.
          if (parsed.pathname.startsWith("/cdn/bench/")) {
            const sizeParam = parseInt(parsed.searchParams.get("size") ?? "4096", 10);
            const size = Math.min(sizeParam, 4 * 1024 * 1024);
            const delayParam = parseInt(parsed.searchParams.get("delay") ?? "0", 10);
            const delayMs = Math.max(0, Math.min(delayParam, 5000));
            const body = Buffer.alloc(size, 0x42);
            const send = () => {
              res.writeHead(200, {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(size),
                "Cache-Control": "max-age=3600",
              });
              res.end(body);
            };
            if (delayMs > 0) {
              setTimeout(send, delayMs);
            } else {
              send();
            }
            return;
          }

          // ── HLS: manifest + media playlists + segments + key ──
          // Layout (relative to /cdn/hls/):
          //   master.m3u8           → master playlist referencing 720p + 480p
          //   {variant}.m3u8        → media playlist with N segments (default 3)
          //   {variant}/seg{N}.ts   → binary segment, deterministic body
          //   key.bin               → 16-byte AES-128 key
          // All paths served with plausible Content-Type values so that
          // the SDK's classify-by-extension helpers behave realistically.
          if (parsed.pathname.startsWith("/cdn/hls/")) {
            const rel = parsed.pathname.slice("/cdn/hls/".length);

            if (rel === "master.m3u8") {
              const body = [
                "#EXTM3U",
                "#EXT-X-VERSION:3",
                "#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS=\"avc1.64001f,mp4a.40.2\"",
                "720p.m3u8",
                "#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=854x480,CODECS=\"avc1.640020,mp4a.40.2\"",
                "480p.m3u8",
                "",
              ].join("\n");
              res.writeHead(200, {
                "Content-Type": "application/vnd.apple.mpegurl",
                "Content-Length": String(Buffer.byteLength(body)),
                "Cache-Control": cc,
              });
              res.end(body);
              return;
            }

            const mediaPlaylistMatch = rel.match(/^(720p|480p)\.m3u8$/);
            if (mediaPlaylistMatch) {
              const variant = mediaPlaylistMatch[1];
              const segCount = parseInt(parsed.searchParams.get("segCount") ?? "3", 10);
              const lines = [
                "#EXTM3U",
                "#EXT-X-VERSION:3",
                "#EXT-X-TARGETDURATION:10",
                "#EXT-X-MEDIA-SEQUENCE:0",
              ];
              for (let i = 0; i < segCount; i++) {
                lines.push("#EXTINF:9.009,");
                lines.push(`${variant}/seg${i}.ts`);
              }
              lines.push("#EXT-X-ENDLIST");
              lines.push("");
              const body = lines.join("\n");
              res.writeHead(200, {
                "Content-Type": "application/vnd.apple.mpegurl",
                "Content-Length": String(Buffer.byteLength(body)),
                "Cache-Control": cc,
              });
              res.end(body);
              return;
            }

            const segMatch = rel.match(/^(720p|480p)\/seg(\d+)\.ts$/);
            if (segMatch) {
              const [, variant, idxStr] = segMatch;
              const idx = parseInt(idxStr, 10);
              const size = parseInt(parsed.searchParams.get("size") ?? "1024", 10);
              const body = Buffer.alloc(size);
              const seed = (variant === "720p" ? 0x70 : 0x40) ^ idx;
              for (let i = 0; i < size; i++) body[i] = (i + seed) & 0xff;
              res.writeHead(200, {
                "Content-Type": "video/mp2t",
                "Content-Length": String(size),
                "Cache-Control": cc,
              });
              res.end(body);
              return;
            }

            if (rel === "key.bin") {
              const key = Buffer.alloc(16);
              for (let i = 0; i < 16; i++) key[i] = (i * 13) & 0xff;
              res.writeHead(200, {
                "Content-Type": "application/octet-stream",
                "Content-Length": "16",
                "Cache-Control": "max-age=86400",
              });
              res.end(key);
              return;
            }

            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("hls path not found");
            return;
          }

          // ── DASH: MPD manifest + init + media segments ─────────
          // Layout (relative to /cdn/dash/):
          //   manifest.mpd          → MPD with 2 video reps + 1 audio rep
          //   video_{rep}_init.mp4  → init segment for a representation
          //   video_{rep}_seg{N}.m4s → media segment
          //   audio_init.mp4        → audio init
          //   audio_seg{N}.m4s      → audio segment
          if (parsed.pathname.startsWith("/cdn/dash/")) {
            const rel = parsed.pathname.slice("/cdn/dash/".length);

            if (rel === "manifest.mpd") {
              const body = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
     type="static"
     mediaPresentationDuration="PT20S"
     minBufferTime="PT2S">
  <Period id="1" duration="PT20S">
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v720" bandwidth="1500000" width="1280" height="720" codecs="avc1.64001f">
        <SegmentTemplate media="video_v720_seg$Number$.m4s"
                         initialization="video_v720_init.mp4"
                         startNumber="1"
                         timescale="1000"
                         duration="4000"/>
      </Representation>
      <Representation id="v480" bandwidth="600000" width="854" height="480" codecs="avc1.640020">
        <SegmentTemplate media="video_v480_seg$Number$.m4s"
                         initialization="video_v480_init.mp4"
                         startNumber="1"
                         timescale="1000"
                         duration="4000"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio">
      <Representation id="audio_en" bandwidth="128000" codecs="mp4a.40.2">
        <SegmentTemplate media="audio_seg$Number$.m4s"
                         initialization="audio_init.mp4"
                         startNumber="1"
                         timescale="1000"
                         duration="4000"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
              res.writeHead(200, {
                "Content-Type": "application/dash+xml",
                "Content-Length": String(Buffer.byteLength(body)),
                "Cache-Control": cc,
              });
              res.end(body);
              return;
            }

            const initMatch = rel.match(/^(video_v720|video_v480|audio)_init\.mp4$/);
            if (initMatch) {
              const size = 256;
              const body = Buffer.alloc(size);
              const seed = initMatch[1].charCodeAt(6);
              for (let i = 0; i < size; i++) body[i] = (i + seed) & 0xff;
              res.writeHead(200, {
                "Content-Type": "video/mp4",
                "Content-Length": String(size),
                "Cache-Control": cc,
              });
              res.end(body);
              return;
            }

            const segMatch = rel.match(/^(video_v720|video_v480|audio)_seg(\d+)\.m4s$/);
            if (segMatch) {
              const [, rep, idxStr] = segMatch;
              const idx = parseInt(idxStr, 10);
              const size = parseInt(parsed.searchParams.get("size") ?? "2048", 10);
              const body = Buffer.alloc(size);
              const seed = (rep.charCodeAt(6) ^ idx) & 0xff;
              for (let i = 0; i < size; i++) body[i] = (i + seed) & 0xff;
              res.writeHead(200, {
                "Content-Type": "video/iso.segment",
                "Content-Length": String(size),
                "Cache-Control": cc,
              });
              res.end(body);
              return;
            }

            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("dash path not found");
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
      "media-cache/hls": path.resolve(__dirname, "../src/hls/index.ts"),
      "media-cache/dash": path.resolve(__dirname, "../src/dash/index.ts"),
      "media-cache/video": path.resolve(__dirname, "../src/video/index.ts"),
    },
  },
});
