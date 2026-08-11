/**
 * The `/cdn/*` origin the browser e2e suites run against, plus its control
 * plane. Lifted out of `js/core/e2e/vite.config.ts` so there is one test origin
 * instead of two: Vite now proxies these paths here rather than implementing
 * them, and the specs keep asking for a same-origin URL, which is what lets a
 * Service Worker intercept them at all.
 *
 * Mounted by `test-server/index.js` ahead of its own routing, so none of this
 * lands in `/_counts` — the device suites' arithmetic is unchanged.
 *
 * Two design notes worth keeping when extending it:
 *
 *   - **Response knobs are per-request query params**, not fixed routes: `?cc=`
 *     and `?etag=` work on *any* `/cdn/*` path, and `?failUntil=N` keys off the
 *     full URL. That is strictly more expressive than a `/ttl/max-age`-style
 *     route per case, and it means a test can describe the origin behaviour it
 *     needs inline instead of hunting for a route that already has it.
 *
 *   - **The request log is namespaced** (`?ns=`) on a monotonic sequence, so a
 *     reset is a per-namespace watermark rather than a truncation. Nothing
 *     collects on that yet — every Playwright config pins `workers: 1` because
 *     the accounting is shared — but it is what would let them stop.
 *
 * Routes:
 *   GET|DELETE /__test-request-log?ns=N   — read (entries since this ns's reset) / reset
 *   POST|DELETE /__signed-revoke?token=T  — revoke a token at runtime / clear all
 *   /cdn/media/<path>?token=&__throttle_kbps=  — real ffmpeg fixtures, Range-aware
 *   /cdn/live/<tag>.m3u8                  — live playlist: one more segment per poll
 *   /cdn/auth/*                           — Bearer-gated; 401 without the token
 *   /cdn/cookie/*                         — cookie-gated; 403 without the session
 *   /cdn/flaky/<key>?failUntil=&status=&always=&body=  — fail N times, then 200
 *   /cdn/signed/*?token=                  — 403 expired/revoked/missing
 *   /cdn/svideo/<n>?size=&token=&ct=      — signed + Range-aware synthetic bytes
 *   /cdn/json/*, /cdn/text/*?body=&ct=    — typed bodies for cached.json()/.text()
 *   /cdn/bench/*?size=&delay=             — sized payload, optionally held open
 *   /cdn/hls/*, /cdn/dash/*               — synthesised manifests + segments
 *   /cdn/video/*?size=&ct=                — Range-aware synthetic bytes
 *   /cdn/<anything else>                  — 15-byte "origin-response", honours ?cc=/?etag=
 */
const path = require('path');
const { serveMedia } = require('./media-route');

const VALID_BEARER_TOKEN = 'test-token-abc123';
const VALID_SESSION_COOKIE = 'sid=e2e-session-xyz';

const DEFAULT_MEDIA_DIR = path.join(__dirname, 'media');

/**
 * Build the handler. Returns `(req, res) => boolean` — true when it owned the
 * request, false to fall through to the host's own routes.
 */
function createCdnRoutes({ mediaDir = DEFAULT_MEDIA_DIR } = {}) {
  // Namespaced logs on a monotonic counter: DELETE records the current sequence
  // as this namespace's start, GET returns only entries after it. One shared
  // log, per-namespace views.
  let seq = 0;
  const allLog = [];
  const nsStart = new Map();
  // Flaky endpoint: per-URL attempt counter. Keyed by the full URL (query
  // included) so a test isolates its flow with `?t=<timestamp>`.
  const flakyAttempts = new Map();
  // Tokens revoked at runtime. Lets a test seed an entry with a then-valid
  // token and have the server 403 that same token later — the "reused signed
  // URL went stale" path that earns one free re-resolution.
  const revokedTokens = new Set();
  // Live playlists: per-URL poll counter, each refresh revealing one segment.
  const livePolls = new Map();

  return function handleCdn(req, res) {
    if (req.url?.startsWith('/__test-request-log')) {
      const parsed = new URL(req.url, 'http://localhost');
      const ns = parsed.searchParams.get('ns') ?? 'default';

      if (req.method === 'DELETE') {
        nsStart.set(ns, seq);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return true;
      }
      const start = nsStart.get(ns) ?? 0;
      const entries = allLog
        .filter((e) => e.s > start)
        .map(({ url, headers }) => ({ url, headers }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entries));
      return true;
    }

    // ── Signed-token revocation (POST adds, DELETE clears all) ──
    if (req.url?.startsWith('/__signed-revoke')) {
      const parsed = new URL(req.url, 'http://localhost');
      if (req.method === 'DELETE') {
        revokedTokens.clear();
      } else {
        const token = parsed.searchParams.get('token');
        if (token) revokedTokens.add(token);
      }
      res.writeHead(204);
      res.end();
      return true;
    }

    if (!req.url?.startsWith('/cdn/')) return false;

    allLog.push({ url: req.url, headers: req.headers, s: ++seq });

    const parsed = new URL(req.url, 'http://localhost');

    // ── Real video fixtures (/cdn/media/*) ──
    // Range-aware serving of the ffmpeg-generated assets, the same
    // implementation as /media/* (206/416, per-extension Content-Type,
    // ?__throttle_kbps pacing). Request accounting comes for free from the log
    // above. Token gate: ?token=expired (or a token revoked via
    // /__signed-revoke) → 403, which is what the signed-HLS re-resolve test
    // (V3.10) needs.
    if (parsed.pathname.startsWith('/cdn/media/')) {
      const mediaToken = parsed.searchParams.get('token');
      if (
        mediaToken === 'expired' ||
        (mediaToken !== null && revokedTokens.has(mediaToken))
      ) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden – token expired');
        return true;
      }
      serveMedia(
        req,
        res,
        parsed,
        decodeURIComponent(parsed.pathname.slice('/cdn/media/'.length)),
        mediaDir,
        // A token-gated response must never be replayed by the browser HTTP
        // cache: a 200 cached under `?token=t1` would keep being served after
        // t1 is revoked, and the 403 → re-resolve path would never run.
        // `Vary: *` makes it non-reusable without touching Cache-Control,
        // which media-cache parses for the entry TTL.
        mediaToken !== null ? { Vary: '*' } : undefined,
      );
      return true;
    }

    // ── Live-style HLS media playlist (/cdn/live/<tag>.m3u8) ──
    // Each poll reveals one more real 2 s segment (starting at two so playback
    // can begin), pointing at the v240 fixture rendition under /cdn/media/hls/.
    // Once all five are out, EXT-X-ENDLIST closes the event. `no-store`: a live
    // playlist must never come from the browser cache. DELETE resets the count.
    if (
      parsed.pathname.startsWith('/cdn/live/') &&
      parsed.pathname.endsWith('.m3u8')
    ) {
      if (req.method === 'DELETE') {
        livePolls.delete(parsed.pathname);
        res.writeHead(204);
        res.end();
        return true;
      }
      const poll = (livePolls.get(parsed.pathname) ?? 0) + 1;
      livePolls.set(parsed.pathname, poll);
      const TOTAL_SEGS = 5;
      const visible = Math.min(1 + poll, TOTAL_SEGS);
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:0',
      ];
      for (let i = 0; i < visible; i++) {
        lines.push('#EXTINF:2.000000,');
        lines.push(`/cdn/media/hls/v240_${String(i).padStart(3, '0')}.ts`);
      }
      if (visible >= TOTAL_SEGS) lines.push('#EXT-X-ENDLIST');
      lines.push('');
      const body = lines.join('\n');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return true;
    }

    // ── Auth: Bearer token routes (/cdn/auth/*) ──
    if (parsed.pathname.startsWith('/cdn/auth/')) {
      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${VALID_BEARER_TOKEN}`) {
        const body = JSON.stringify({ error: 'unauthorized' });
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          'WWW-Authenticate': 'Bearer realm="e2e"',
        });
        res.end(body);
        return true;
      }
      const body = 'auth-ok-response';
      const authCc = parsed.searchParams.get('cc') ?? 'max-age=3600';
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': authCc,
      });
      res.end(body);
      return true;
    }

    // ── Auth: Cookie-gated routes (/cdn/cookie/*) ──
    if (parsed.pathname.startsWith('/cdn/cookie/')) {
      const cookieHeader = req.headers.cookie ?? '';
      if (!cookieHeader.includes(VALID_SESSION_COOKIE)) {
        const body = JSON.stringify({ error: 'forbidden' });
        res.writeHead(403, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        });
        res.end(body);
        return true;
      }
      const body = 'cookie-ok-response';
      const cookieCc = parsed.searchParams.get('cc') ?? 'max-age=3600';
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': cookieCc,
      });
      res.end(body);
      return true;
    }

    // ── Flaky endpoint (retry / reconnect e2e) ──
    // /cdn/flaky/<key>?failUntil=N&status=S&body=ok
    //   - First N requests to this exact URL respond `S` (default 503).
    //     Subsequent ones respond 200 with `body`.
    //   - `?always=1` → never recover (drives `exhausted` tests).
    //   - `?t=<timestamp>` is the conventional isolation key: a unique `t` per
    //     test keeps counters from leaking between them.
    //   - DELETE resets the counter for that URL.
    if (parsed.pathname.startsWith('/cdn/flaky/')) {
      const flakyKey = req.url;
      if (req.method === 'DELETE') {
        flakyAttempts.delete(flakyKey);
        res.writeHead(204);
        res.end();
        return true;
      }
      const failUntil = parseInt(parsed.searchParams.get('failUntil') ?? '2', 10);
      const failStatus = parseInt(parsed.searchParams.get('status') ?? '503', 10);
      const always = parsed.searchParams.get('always') === '1';
      const attempt = (flakyAttempts.get(flakyKey) ?? 0) + 1;
      flakyAttempts.set(flakyKey, attempt);

      if (always || attempt <= failUntil) {
        const body = JSON.stringify({ error: 'flaky', attempt, failStatus });
        res.writeHead(failStatus, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
          // Explicitly non-cacheable, so a retry replay actually reaches the
          // server every time.
          'Cache-Control': 'no-store',
          'X-Flaky-Attempt': String(attempt),
          ...(failStatus === 429 ? { 'Retry-After': '1' } : {}),
        });
        res.end(body);
        return true;
      }

      const okBody = parsed.searchParams.get('body') ?? `flaky-ok-attempt-${attempt}`;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(Buffer.byteLength(okBody)),
        'Cache-Control': 'max-age=3600',
        'X-Flaky-Attempt': String(attempt),
      });
      res.end(okBody);
      return true;
    }

    // ── Signed URL simulation (/cdn/signed/*?token=X) ──
    // 403 for token=expired or any token revoked via /__signed-revoke, 200
    // otherwise. Drives the resolveSignedUrl 403 → re-resolve → retry flow.
    if (parsed.pathname.startsWith('/cdn/signed/')) {
      const token = parsed.searchParams.get('token');
      if (!token || token === 'expired' || revokedTokens.has(token)) {
        const body = JSON.stringify({ error: 'token expired' });
        res.writeHead(403, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        });
        res.end(body);
        return true;
      }
      const body = `signed-content-${parsed.pathname.split('/').pop()}`;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'max-age=3600',
        // Keeps Chrome's HTTP cache out of the loop without touching
        // Cache-Control, which media-cache parses for the entry TTL. Without
        // it, re-fetching a REUSED signed URL after server-side revocation
        // would be served 200 from the browser cache and the 403 re-resolution
        // path would never run.
        Vary: '*',
      });
      res.end(body);
      return true;
    }

    // ── Signed VIDEO: Range-aware + token-gated (/cdn/svideo/*?size=N&token=X) ──
    // 403 when the token is missing/`expired`/`bad`; otherwise deterministic
    // Range-aware bytes (byte[i] === i & 0xff), exactly like /cdn/video/ but
    // behind a signature — signed-URL resolvers on the streaming
    // (RangeManifest) path, page (MSE) and SW. The full URL including ?token=
    // is in the request log, so a test can assert which resolver tier minted it.
    if (parsed.pathname.startsWith('/cdn/svideo/')) {
      const token = parsed.searchParams.get('token');
      if (!token || token === 'expired' || token === 'bad') {
        const body = JSON.stringify({ error: 'signature invalid' });
        res.writeHead(403, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        });
        res.end(body);
        return true;
      }
      return sendSyntheticVideo(req, res, parsed);
    }

    const cc = parsed.searchParams.get('cc') ?? 'max-age=3600';
    const etag = parsed.searchParams.get('etag');

    // Conditional request: If-None-Match matches the etag → 304
    if (etag && req.headers['if-none-match'] === `"${etag}"`) {
      res.writeHead(304, { 'Cache-Control': cc, ETag: `"${etag}"` });
      res.end();
      return true;
    }

    // ── JSON / text bodies ──
    // The path after the prefix only has to be unique — it is the cache key.
    if (parsed.pathname.startsWith('/cdn/json/')) {
      const payload = parsed.searchParams.get('body') ?? '{"version":1,"feature":"test"}';
      const ct = parsed.searchParams.get('ct') ?? 'application/json';
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': String(Buffer.byteLength(payload)),
        'Cache-Control': cc,
      });
      res.end(payload);
      return true;
    }

    if (parsed.pathname.startsWith('/cdn/text/')) {
      const payload = parsed.searchParams.get('body') ?? 'hello from CDN';
      const ct = parsed.searchParams.get('ct') ?? 'text/plain; charset=utf-8';
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': String(Buffer.byteLength(payload)),
        'Cache-Control': cc,
      });
      res.end(payload);
      return true;
    }

    // ── Bench: configurable-size payload (/cdn/bench/*?size=N&delay=M) ──
    // `?delay=M` (ms, capped at 5000) holds the response open before flushing.
    // The priority-ordering test uses it to keep a "blocker" download in flight
    // while low/normal/high gets queue behind it, which is what proves the
    // engine pops by priority rather than FIFO when a slot frees up.
    if (parsed.pathname.startsWith('/cdn/bench/')) {
      const sizeParam = parseInt(parsed.searchParams.get('size') ?? '4096', 10);
      const size = Math.min(sizeParam, 4 * 1024 * 1024);
      const delayParam = parseInt(parsed.searchParams.get('delay') ?? '0', 10);
      const delayMs = Math.max(0, Math.min(delayParam, 5000));
      const body = Buffer.alloc(size, 0x42);
      const send = () => {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
          'Cache-Control': 'max-age=3600',
        });
        res.end(body);
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
      return true;
    }

    // ── HLS: master + media playlists + segments + key ──
    //   master.m3u8           → master referencing 720p + 480p
    //   {variant}.m3u8        → media playlist, N segments (default 3)
    //   {variant}/seg{N}.ts   → binary segment, deterministic body
    //   key.bin               → 16-byte AES-128 key
    // Served with plausible Content-Types so the SDK's classify-by-extension
    // helpers behave realistically.
    if (parsed.pathname.startsWith('/cdn/hls/')) {
      const rel = parsed.pathname.slice('/cdn/hls/'.length);

      if (rel === 'master.m3u8') {
        const body = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
          '720p.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=854x480,CODECS="avc1.640020,mp4a.40.2"',
          '480p.m3u8',
          '',
        ].join('\n');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Length': String(Buffer.byteLength(body)),
          'Cache-Control': cc,
        });
        res.end(body);
        return true;
      }

      const mediaPlaylistMatch = rel.match(/^(720p|480p)\.m3u8$/);
      if (mediaPlaylistMatch) {
        const variant = mediaPlaylistMatch[1];
        const segCount = parseInt(parsed.searchParams.get('segCount') ?? '3', 10);
        const lines = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-TARGETDURATION:10',
          '#EXT-X-MEDIA-SEQUENCE:0',
        ];
        for (let i = 0; i < segCount; i++) {
          lines.push('#EXTINF:9.009,');
          lines.push(`${variant}/seg${i}.ts`);
        }
        lines.push('#EXT-X-ENDLIST');
        lines.push('');
        const body = lines.join('\n');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Length': String(Buffer.byteLength(body)),
          'Cache-Control': cc,
        });
        res.end(body);
        return true;
      }

      const segMatch = rel.match(/^(720p|480p)\/seg(\d+)\.ts$/);
      if (segMatch) {
        const [, variant, idxStr] = segMatch;
        const idx = parseInt(idxStr, 10);
        const size = parseInt(parsed.searchParams.get('size') ?? '1024', 10);
        const body = Buffer.alloc(size);
        const seed = (variant === '720p' ? 0x70 : 0x40) ^ idx;
        for (let i = 0; i < size; i++) body[i] = (i + seed) & 0xff;
        res.writeHead(200, {
          'Content-Type': 'video/mp2t',
          'Content-Length': String(size),
          'Cache-Control': cc,
        });
        res.end(body);
        return true;
      }

      if (rel === 'key.bin') {
        const key = Buffer.alloc(16);
        for (let i = 0; i < 16; i++) key[i] = (i * 13) & 0xff;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '16',
          'Cache-Control': 'max-age=86400',
        });
        res.end(key);
        return true;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('hls path not found');
      return true;
    }

    // ── DASH: MPD + init + media segments ──
    //   manifest.mpd           → 2 video reps + 1 audio rep
    //   video_{rep}_init.mp4   → init segment for a representation
    //   video_{rep}_seg{N}.m4s → media segment
    //   audio_init.mp4 / audio_seg{N}.m4s
    if (parsed.pathname.startsWith('/cdn/dash/')) {
      const rel = parsed.pathname.slice('/cdn/dash/'.length);

      if (rel === 'manifest.mpd') {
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
          'Content-Type': 'application/dash+xml',
          'Content-Length': String(Buffer.byteLength(body)),
          'Cache-Control': cc,
        });
        res.end(body);
        return true;
      }

      const initMatch = rel.match(/^(video_v720|video_v480|audio)_init\.mp4$/);
      if (initMatch) {
        const size = 256;
        const body = Buffer.alloc(size);
        const seed = initMatch[1].charCodeAt(6);
        for (let i = 0; i < size; i++) body[i] = (i + seed) & 0xff;
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(size),
          'Cache-Control': cc,
        });
        res.end(body);
        return true;
      }

      const segMatch = rel.match(/^(video_v720|video_v480|audio)_seg(\d+)\.m4s$/);
      if (segMatch) {
        const [, rep, idxStr] = segMatch;
        const idx = parseInt(idxStr, 10);
        const size = parseInt(parsed.searchParams.get('size') ?? '2048', 10);
        const body = Buffer.alloc(size);
        const seed = (rep.charCodeAt(6) ^ idx) & 0xff;
        for (let i = 0; i < size; i++) body[i] = (i + seed) & 0xff;
        res.writeHead(200, {
          'Content-Type': 'video/iso.segment',
          'Content-Length': String(size),
          'Cache-Control': cc,
        });
        res.end(body);
        return true;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('dash path not found');
      return true;
    }

    // ── Video: Range-aware synthetic bytes (/cdn/video/*?size=N) ──
    if (parsed.pathname.startsWith('/cdn/video/')) {
      return sendSyntheticVideo(req, res, parsed);
    }

    const responseHeaders = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': '15',
      'Cache-Control': cc,
    };
    if (etag) responseHeaders.ETag = `"${etag}"`;

    res.writeHead(200, responseHeaders);
    res.end('origin-response');
    return true;
  };
}

/**
 * Range-aware body where byte[i] === i & 0xff, so a test can verify content and
 * offset at once: any window is checkable without knowing the whole file.
 * Shared by /cdn/video/* and its token-gated twin /cdn/svideo/*.
 */
function sendSyntheticVideo(req, res, parsed) {
  const totalSize = Math.min(
    parseInt(parsed.searchParams.get('size') ?? '131072', 10),
    4 * 1024 * 1024,
  );
  const ct = parsed.searchParams.get('ct') ?? 'video/mp4';
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (m) {
      let start = m[1] !== '' ? parseInt(m[1], 10) : 0;
      let end = m[2] !== '' ? parseInt(m[2], 10) : totalSize - 1;
      start = Math.max(0, Math.min(start, totalSize - 1));
      end = Math.max(start, Math.min(end, totalSize - 1));
      const len = end - start + 1;
      const chunk = Buffer.alloc(len);
      for (let i = 0; i < len; i++) chunk[i] = (start + i) & 0xff;
      res.writeHead(206, {
        'Content-Type': ct,
        'Content-Length': String(len),
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
      });
      res.end(chunk);
      return true;
    }
  }

  const body = Buffer.alloc(totalSize);
  for (let i = 0; i < totalSize; i++) body[i] = i & 0xff;
  res.writeHead(200, {
    'Content-Type': ct,
    'Content-Length': String(totalSize),
    'Accept-Ranges': 'bytes',
  });
  res.end(body);
  return true;
}

module.exports = { createCdnRoutes };
