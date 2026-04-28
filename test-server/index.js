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
 *   GET  /json/sample         — small JSON payload (drives `cached.json()` in body-method tests)
 *   GET  /text/sample         — UTF-8 text payload incl. multibyte chars (drives `cached.text()`)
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
 *
 *   GET  /retry/flaky?fail=N&id=K — first N hits return 503; subsequent hits return 200.
 *                                    Counter is keyed by `id` so parallel test cases
 *                                    don't interfere. Default `id=default`.
 *   GET  /retry/always-fail        — always returns 503 (drives `maxRetries` exhaustion).
 *   POST /retry/reset?id=K         — reset the per-id counter (`id` optional → resets all).
 *
 *   GET  /_counts             — { byUrl: {url: count, ...}, total: N } (observability)
 *   GET  /_counts?url=<u>     — { count: N } for one raw request URL (path+query)
 *   POST /_counts/reset       — { ok: true } (clears all counters)
 *
 * The `_counts` endpoints let integration tests verify §P1.5g semantics:
 * K concurrent `cache.get(SAME_URL)` calls should reach the server exactly once
 * because the native leader gate coalesces the fetch. Control-plane requests
 * (`/_counts*`, `/health`, `OPTIONS`) are never counted.
 */
const http = require('http');

const PORT = parseInt(process.env.TEST_SERVER_PORT || '4567', 10);

const requestCounts = new Map(); // raw req.url (path+query) → int

// Pre-generate deterministic binary blobs.
// Sizes chosen so that A+B+C (75 KB) exceeds the 50 KB eviction-test cache.
const IMAGE_A = Buffer.alloc(20 * 1024, 0xAA); // 20 KB
const IMAGE_B = Buffer.alloc(25 * 1024, 0xBB); // 25 KB
const IMAGE_C = Buffer.alloc(30 * 1024, 0xCC); // 30 KB

const SWR_BODY_V1 = Buffer.from('swr-original-content-v1');
const SWR_BODY_V2 = Buffer.from('swr-updated-content-v2');

const SIGNED_BODY = Buffer.alloc(8 * 1024, 0xDD); // 8 KB

// /retry/flaky per-id counter. Each `id` accumulates hits independently
// so concurrent test cases (different ids) don't share state.
const flakyHits = new Map(); // id → int
const FLAKY_BODY = Buffer.from('retry-flaky-recovered');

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

  // ── Retry control plane (counters live across reqs) ──
  // Reset BEFORE counting so the call itself is excluded from
  // `requestCounts` / flakyHits — keeps test arithmetic clean.
  if (path === '/retry/reset' && req.method === 'POST') {
    const id = parsed.searchParams.get('id');
    if (id == null) flakyHits.clear();
    else flakyHits.delete(id);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // ── Observability control plane (NOT counted) ─────────
  if (path === '/_counts' || path.startsWith('/_counts/')) {
    if (path === '/_counts/reset' && req.method === 'POST') {
      requestCounts.clear();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (path === '/_counts' && req.method === 'GET') {
      const queriedUrl = parsed.searchParams.get('url');
      if (queriedUrl !== null) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ count: requestCounts.get(queriedUrl) ?? 0 }));
      }
      const byUrl = {};
      let total = 0;
      for (const [u, c] of requestCounts) { byUrl[u] = c; total += c; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ byUrl, total }));
    }
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    return res.end('Method Not Allowed');
  }

  // Count all non-control-plane requests (health included would skew under poll).
  if (path !== '/health') {
    requestCounts.set(req.url, (requestCounts.get(req.url) ?? 0) + 1);
  }

  // Optional artificial delay (query param `__delay_ms=N`). Used by §P1.5g
  // cold-fan-in tests to keep the leader's HTTP fetch parked long enough
  // for the K-1 follower callers to subscribe to the shared in-flight
  // promise. Without this, a fast leader can win the race and later
  // callers would see cacheHit instead of cacheMiss.
  const delayMs = parseInt(parsed.searchParams.get('__delay_ms') || '0', 10);
  if (delayMs > 0) {
    return setTimeout(() => dispatch(req, res, parsed, path, ifNoneMatch), delayMs);
  }
  return dispatch(req, res, parsed, path, ifNoneMatch);
}

function dispatch(req, res, parsed, path, ifNoneMatch) {
  // ── Retry endpoints (data plane) ───────────────────────
  // /retry/flaky?fail=N&id=K — first N hits return 503, then 200.
  // Keeping body identical across attempts lets the cache verify it
  // received & stored the recovered payload exactly once.
  if (path === '/retry/flaky') {
    const id = parsed.searchParams.get('id') ?? 'default';
    const failTarget = parseInt(parsed.searchParams.get('fail') ?? '0', 10);
    const seen = (flakyHits.get(id) ?? 0) + 1;
    flakyHits.set(id, seen);
    if (seen <= failTarget) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      return res.end(`flaky-503-attempt-${seen}`);
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(FLAKY_BODY.length),
      'Cache-Control': 'max-age=3600',
    });
    return res.end(FLAKY_BODY);
  }

  // /retry/always-fail — uniform 503 forever, for `maxRetries` exhaustion.
  if (path === '/retry/always-fail') {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    return res.end('always-503');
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

    // ── Body-method endpoints ─────────────────────────────
    // Drive `cached.data()/.text()/.json()` round-trips on RN/Capacitor/
    // web. Multibyte chars in the text fixture exercise the UTF-8
    // decode path (TextDecoder on RN, fetch's text() on web).
    case '/json/sample': {
      const body = Buffer.from(
        JSON.stringify({ ok: true, n: 42, msg: 'hello, 世界', items: ['a', 'b', 'c'] }),
      );
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
        'Cache-Control': 'max-age=3600',
      });
      return res.end(body);
    }

    case '/text/sample': {
      const body = Buffer.from('hello, 世界 — résumé', 'utf-8');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(body.length),
        'Cache-Control': 'max-age=3600',
      });
      return res.end(body);
    }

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
