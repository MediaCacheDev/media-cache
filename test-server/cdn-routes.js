/**
 * The `/cdn/*` origin the browser e2e suites run against, plus its control
 * plane. Lifted out of `js/core/e2e/vite.config.ts` so there is one test origin
 * instead of two: Vite now proxies these paths here rather than implementing
 * them, and the specs keep asking for a same-origin URL, which is what lets a
 * Service Worker intercept them at all.
 *
 * Mounted by `test-server/index.js` ahead of its own routing, so none of this
 * lands in `/_counts` - the device suites' arithmetic is unchanged.
 *
 * What is actually implemented here is the part that needs a host: the request
 * log, the revocation control plane, and `/cdn/media/*`, which streams real
 * fixtures off disk. The computed routes live in `origin/synthetic.js` as a
 * `Request`-in/`Response`-out function, so the docs playground can mount the
 * same origin in the browser with no server behind it. This file adapts that
 * function to Node and adds the two things it cannot do without a filesystem.
 *
 * Two design notes worth keeping when extending it:
 *
 *   - **Response knobs are per-request query params**, not fixed routes: `?cc=`
 *     and `?etag=` work on *any* `/cdn/*` path, and `?failUntil=N` keys off the
 *     full URL. That is strictly more expressive than a `/ttl/max-age`-style
 *     route per case, and it means a test can describe the origin behaviour it
 *     needs inline instead of hunting for a route that already has it.
 *
 *   - **Streaming manifests are not synthesised here.** There were HLS and DASH
 *     routes that wrote their own playlists and MPDs; they only ever proved the
 *     parsers could read manifests we had written in the shape we already
 *     believed they took. The specs use the ffmpeg fixtures under /cdn/media/*
 *     instead, which is what surfaces the things a real packager emits -
 *     SegmentTimeline instead of a `duration` attribute, `$Number%03d$`
 *     instead of `$Number$`, numbered rather than named representations.
 *
 *   - **The request log is namespaced** (`?ns=`) on a monotonic sequence, so a
 *     reset is a per-namespace watermark rather than a truncation. Nothing
 *     collects on that yet - every Playwright config pins `workers: 1` because
 *     the accounting is shared - but it is what would let them stop.
 *
 * Routes:
 *   GET|DELETE /__test-request-log?ns=N   - read (entries since this ns's reset) / reset
 *   POST|DELETE /__signed-revoke?token=T  - revoke a token at runtime / clear all
 *   /cdn/media/<path>?token=&__throttle_kbps=  - real ffmpeg fixtures, Range-aware
 *   /cdn/live/<tag>.m3u8                  - live playlist: one more segment per poll
 *   /cdn/auth/*                           - Bearer-gated; 401 without the token
 *   /cdn/cookie/*                         - cookie-gated; 403 without the session
 *   /cdn/flaky/<key>?failUntil=&status=&always=&body=  - fail N times, then 200
 *   /cdn/signed/*?token=                  - 403 expired/revoked/missing
 *   /cdn/svideo/<n>?size=&token=&ct=      - signed + Range-aware synthetic bytes
 *   /cdn/json/*, /cdn/text/*?body=&ct=    - typed bodies for cached.json()/.text()
 *   /cdn/bench/*?size=&delay=             - sized payload, optionally held open
 *   /cdn/video/*?size=&ct=                - Range-aware synthetic bytes
 *   /cdn/<anything else>                  - 15-byte "origin-response", honours ?cc=/?etag=
 */
const path = require('path');
const { serveMedia } = require('./media-route');
const { createSyntheticOrigin } = require('./origin/synthetic');
const { toRequest, sendResponse } = require('./node-adapter');

const DEFAULT_MEDIA_DIR = path.join(__dirname, 'media');

/**
 * Build the handler. Returns `(req, res) => boolean` - true when it owned the
 * request, false to fall through to the host's own routes. True is returned
 * synchronously even where the response is written later.
 */
function createCdnRoutes({ mediaDir = DEFAULT_MEDIA_DIR } = {}) {
  // Namespaced logs on a monotonic counter: DELETE records the current sequence
  // as this namespace's start, GET returns only entries after it. One shared
  // log, per-namespace views.
  let seq = 0;
  const allLog = [];
  const nsStart = new Map();
  // Holds the computed routes and the revoked-token set, which the media route
  // below shares: a test seeds an entry with a then-valid token, revokes it,
  // and the same URL must now 403.
  const origin = createSyntheticOrigin();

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
        origin.clearRevokedTokens();
      } else {
        const token = parsed.searchParams.get('token');
        if (token) origin.revokeToken(token);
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
        (mediaToken !== null && origin.isTokenRevoked(mediaToken))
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

    // ── Everything else under /cdn/ is computed, and lives in the portable
    // origin. Its catch-all owns any /cdn/ path, so this never falls through.
    void (async () => {
      try {
        const response = await origin.handle(toRequest(req));
        if (!response) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not found');
          return;
        }
        await sendResponse(res, response);
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(String(err?.stack ?? err));
      }
    })();
    return true;
  };
}

module.exports = { createCdnRoutes };
