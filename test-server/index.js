/**
 * Deterministic test HTTP server for media-cache integration tests.
 *
 * Zero dependencies — uses only Node.js built-in `http` module.
 * Replaces picsum.photos so all tests are fully offline and deterministic.
 *
 * Designed to be hit from Android emulators (10.0.2.2), iOS simulators
 * (localhost), and web browsers during E2E test runs.
 *
 * Endpoints:
 *   GET  /health              — liveness check
 *   GET  /image/a             — 20 KB deterministic binary (general test asset)
 *   GET  /image/b             — 25 KB deterministic binary
 *   GET  /image/c             — 30 KB deterministic binary
 *   GET  /ttl/max-age         — Cache-Control: max-age=3600
 *   GET  /ttl/no-store        — Cache-Control: no-store
 *   GET  /ttl/immutable       — Cache-Control: immutable
 *   GET  /etag/fresh          — ETag + long max-age (stays cached)
 *   GET  /etag/revalidate     — ETag + max-age=0; returns 304 on If-None-Match
 *   GET  /etag/update         — ETag + max-age=0; returns NEW body on revalidation
 *   GET  /swr/fresh           — max-age=3600 + swr=600 (always fresh)
 *   GET  /swr/stale-in-window — max-age=0 + swr=3600 (immediately stale, within window)
 *   GET  /swr/too-stale       — max-age=0 + swr=0 (immediately stale, window=0)
 *   GET  /swr/changed         — max-age=0 + swr=3600; returns new body on revalidation
 *   GET  /signed/*?token=X    — 403 for token=expired, 200 otherwise (signed URL sim)
 */
const http = require('http');

const PORT = parseInt(process.env.TEST_SERVER_PORT || '4567', 10);

// Pre-generate deterministic binary blobs.
// Sizes chosen so that A+B+C (75 KB) exceeds the 50 KB eviction-test cache.
const IMAGE_A = Buffer.alloc(20 * 1024, 0xAA); // 20 KB
const IMAGE_B = Buffer.alloc(25 * 1024, 0xBB); // 25 KB
const IMAGE_C = Buffer.alloc(30 * 1024, 0xCC); // 30 KB

const SWR_BODY_V1 = Buffer.from('swr-original-content-v1');
const SWR_BODY_V2 = Buffer.from('swr-updated-content-v2');

const SIGNED_BODY = Buffer.alloc(8 * 1024, 0xDD); // 8 KB

function handler(req, res) {
  const parsed = new URL(req.url, `http://localhost:${PORT}`);
  const path = parsed.pathname;
  const ifNoneMatch = req.headers['if-none-match'];

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  // ── Signed URL endpoints (token-gated) ─────────────────
  if (path.startsWith('/signed/')) {
    const token = parsed.searchParams.get('token');
    if (token === 'expired') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden – token expired');
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(SIGNED_BODY.length),
      'Cache-Control': 'max-age=3600',
    });
    return res.end(SIGNED_BODY);
  }

  switch (path) {
    case '/health':
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');

    // ── Image endpoints (deterministic, replace picsum) ────

    case '/image/a':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(IMAGE_A.length),
        'Cache-Control': 'max-age=3600',
      });
      return res.end(IMAGE_A);

    case '/image/b':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(IMAGE_B.length),
        'Cache-Control': 'max-age=3600',
      });
      return res.end(IMAGE_B);

    case '/image/c':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(IMAGE_C.length),
        'Cache-Control': 'max-age=3600',
      });
      return res.end(IMAGE_C);

    // ── TTL endpoints ──────────────────────────────────────

    case '/ttl/max-age':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=3600',
      });
      return res.end('max-age-data');

    case '/ttl/no-store':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      return res.end('no-store-data');

    case '/ttl/immutable':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'immutable',
      });
      return res.end('immutable-data');

    // ── ETag endpoints ─────────────────────────────────────

    case '/etag/fresh':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'ETag': '"abc123"',
        'Cache-Control': 'max-age=3600',
      });
      return res.end('etag-fresh-data');

    case '/etag/revalidate':
      if (ifNoneMatch === '"v1"') {
        res.writeHead(304, {
          'ETag': '"v1"',
          'Cache-Control': 'max-age=3600',
        });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'ETag': '"v1"',
        'Cache-Control': 'max-age=0',
      });
      return res.end('swr-304-data');

    case '/etag/update':
      if (ifNoneMatch) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'ETag': '"v2"',
          'Cache-Control': 'max-age=3600',
        });
        return res.end('new-data-after-revalidation');
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'ETag': '"v1"',
        'Cache-Control': 'max-age=0',
      });
      return res.end('old-data');

    // ── SWR (stale-while-revalidate) endpoints ────────────

    case '/swr/fresh':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=3600, stale-while-revalidate=600',
        'ETag': '"swr-v1"',
        'Content-Length': String(SWR_BODY_V1.length),
      });
      return res.end(SWR_BODY_V1);

    case '/swr/stale-in-window':
      if (ifNoneMatch === '"swr-v1"') {
        res.writeHead(304, {
          'ETag': '"swr-v1"',
          'Cache-Control': 'max-age=0, stale-while-revalidate=3600',
        });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=0, stale-while-revalidate=3600',
        'ETag': '"swr-v1"',
        'Content-Length': String(SWR_BODY_V1.length),
      });
      return res.end(SWR_BODY_V1);

    case '/swr/too-stale':
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=0, stale-while-revalidate=0',
        'ETag': '"swr-v1"',
        'Content-Length': String(SWR_BODY_V1.length),
      });
      return res.end(SWR_BODY_V1);

    case '/swr/changed':
      if (ifNoneMatch === '"swr-v1"') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'max-age=0, stale-while-revalidate=3600',
          'ETag': '"swr-v2"',
          'Content-Length': String(SWR_BODY_V2.length),
        });
        return res.end(SWR_BODY_V2);
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=0, stale-while-revalidate=3600',
        'ETag': '"swr-v1"',
        'Content-Length': String(SWR_BODY_V1.length),
      });
      return res.end(SWR_BODY_V1);

    default:
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not Found');
  }
}

const server = http.createServer(handler);
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Test server listening on http://0.0.0.0:${PORT}`);
});
