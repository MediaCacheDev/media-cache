/**
 * The synthetic half of the `/cdn/*` test origin, as a plain function.
 *
 *     const origin = createSyntheticOrigin();
 *     const response = await origin.handle(new Request(url, init));  // or null
 *
 * No `http`, no `fs`, no `Buffer` — `Request` in, `Response` out — so the same
 * routes serve three callers: `test-server` behind a Node adapter, the browser
 * e2e suites through Vite's proxy to it, and the docs playground, which calls
 * this directly as a `MediaCacheConfig.request` fetcher with no server at all.
 *
 * That last one is the reason this is not simply part of cdn-routes.js. A
 * playground that reimplemented these routes would be a fourth origin to keep
 * in step, and §7b was about getting rid of the second.
 *
 * What stayed behind in cdn-routes.js: `/cdn/media/*`, which streams real
 * fixtures off disk, and the request log, which is a host concern (in a browser
 * the caller wraps the fetcher instead). Everything here is computed.
 *
 * Returns `null` for anything that is not `/cdn/*`, so a host can fall through
 * to its own routes.
 */

const VALID_BEARER_TOKEN = 'test-token-abc123';
const VALID_SESSION_COOKIE = 'sid=e2e-session-xyz';

const encoder = new TextEncoder();

/** `Buffer.byteLength` without Buffer — UTF-8 bytes, not characters. */
function byteLength(text) {
  return encoder.encode(text).byteLength;
}

/**
 * Deterministic bytes where byte[i] === i & 0xff, so any window is verifiable
 * without knowing the whole file: content and offset are checked at once.
 */
function patternBytes(start, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (start + i) & 0xff;
  return out;
}

function text(body, status, headers) {
  return new Response(body, {
    status,
    headers: { 'Content-Length': String(byteLength(body)), ...headers },
  });
}

function json(payload, status, headers) {
  return text(JSON.stringify(payload), status, {
    'Content-Type': 'application/json',
    ...headers,
  });
}

function createSyntheticOrigin() {
  // Flaky endpoint: per-URL attempt counter. Keyed by the full URL (query
  // included) so a test isolates its flow with `?t=<timestamp>`.
  const flakyAttempts = new Map();
  // Tokens revoked at runtime. Lets a test seed an entry with a then-valid
  // token and have the server 403 that same token later — the "reused signed
  // URL went stale" path that earns one free re-resolution. Shared with the
  // media route in cdn-routes.js, which is why it is exposed below.
  const revokedTokens = new Set();
  // Live playlists: per-URL poll counter, each refresh revealing one segment.
  const livePolls = new Map();

  async function handle(request) {
    const url = new URL(request.url);
    const { pathname, searchParams } = url;
    if (!pathname.startsWith('/cdn/')) return null;

    const method = request.method;
    // The full URL as the caller wrote it — the flaky counter keys on it, so
    // `?t=` isolation has to survive.
    const rawUrl = pathname + url.search;

    // ── Live-style HLS media playlist (/cdn/live/<tag>.m3u8) ──
    // Each poll reveals one more real 2 s segment (starting at two so playback
    // can begin), pointing at the v240 fixture rendition under /cdn/media/hls/.
    // Once all five are out, EXT-X-ENDLIST closes the event. `no-store`: a live
    // playlist must never come from the browser cache. DELETE resets the count.
    if (pathname.startsWith('/cdn/live/') && pathname.endsWith('.m3u8')) {
      if (method === 'DELETE') {
        livePolls.delete(pathname);
        return new Response(null, { status: 204 });
      }
      const poll = (livePolls.get(pathname) ?? 0) + 1;
      livePolls.set(pathname, poll);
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
      return text(lines.join('\n'), 200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      });
    }

    // ── Auth: Bearer token routes (/cdn/auth/*) ──
    if (pathname.startsWith('/cdn/auth/')) {
      if (request.headers.get('authorization') !== `Bearer ${VALID_BEARER_TOKEN}`) {
        return json({ error: 'unauthorized' }, 401, {
          'WWW-Authenticate': 'Bearer realm="e2e"',
        });
      }
      return text('auth-ok-response', 200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': searchParams.get('cc') ?? 'max-age=3600',
      });
    }

    // ── Auth: Cookie-gated routes (/cdn/cookie/*) ──
    if (pathname.startsWith('/cdn/cookie/')) {
      const cookie = request.headers.get('cookie') ?? '';
      if (!cookie.includes(VALID_SESSION_COOKIE)) {
        return json({ error: 'forbidden' }, 403);
      }
      return text('cookie-ok-response', 200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': searchParams.get('cc') ?? 'max-age=3600',
      });
    }

    // ── Flaky endpoint (retry / reconnect e2e) ──
    // /cdn/flaky/<key>?failUntil=N&status=S&body=ok
    //   - First N requests to this exact URL respond `S` (default 503).
    //     Subsequent ones respond 200 with `body`.
    //   - `?always=1` → never recover (drives `exhausted` tests).
    //   - `?t=<timestamp>` is the conventional isolation key: a unique `t` per
    //     test keeps counters from leaking between them.
    //   - DELETE resets the counter for that URL.
    if (pathname.startsWith('/cdn/flaky/')) {
      if (method === 'DELETE') {
        flakyAttempts.delete(rawUrl);
        return new Response(null, { status: 204 });
      }
      const failUntil = parseInt(searchParams.get('failUntil') ?? '2', 10);
      const failStatus = parseInt(searchParams.get('status') ?? '503', 10);
      const always = searchParams.get('always') === '1';
      const attempt = (flakyAttempts.get(rawUrl) ?? 0) + 1;
      flakyAttempts.set(rawUrl, attempt);

      if (always || attempt <= failUntil) {
        return json({ error: 'flaky', attempt, failStatus }, failStatus, {
          // Explicitly non-cacheable, so a retry replay actually reaches the
          // server every time.
          'Cache-Control': 'no-store',
          'X-Flaky-Attempt': String(attempt),
          ...(failStatus === 429 ? { 'Retry-After': '1' } : {}),
        });
      }

      return text(searchParams.get('body') ?? `flaky-ok-attempt-${attempt}`, 200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=3600',
        'X-Flaky-Attempt': String(attempt),
      });
    }

    // ── Signed URL simulation (/cdn/signed/*?token=X) ──
    // 403 for token=expired or any token revoked at runtime, 200 otherwise.
    // Drives the resolveSignedUrl 403 → re-resolve → retry flow.
    if (pathname.startsWith('/cdn/signed/')) {
      const token = searchParams.get('token');
      if (!token || token === 'expired' || revokedTokens.has(token)) {
        return json({ error: 'token expired' }, 403);
      }
      return text(`signed-content-${pathname.split('/').pop()}`, 200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=3600',
        // Keeps Chrome's HTTP cache out of the loop without touching
        // Cache-Control, which media-cache parses for the entry TTL. Without
        // it, re-fetching a REUSED signed URL after server-side revocation
        // would be served 200 from the browser cache and the 403 re-resolution
        // path would never run.
        Vary: '*',
      });
    }

    // ── Signed VIDEO: Range-aware + token-gated (/cdn/svideo/*?size=N&token=X) ──
    // Exactly /cdn/video/ but behind a signature — signed-URL resolvers on the
    // streaming (RangeManifest) path, page (MSE) and SW. The full URL including
    // ?token= reaches the request log, so a test can assert which resolver tier
    // minted it.
    if (pathname.startsWith('/cdn/svideo/')) {
      const token = searchParams.get('token');
      if (!token || token === 'expired' || token === 'bad') {
        return json({ error: 'signature invalid' }, 403);
      }
      return syntheticVideo(request, searchParams);
    }

    const cc = searchParams.get('cc') ?? 'max-age=3600';
    const etag = searchParams.get('etag');

    // Conditional request: If-None-Match matches the etag → 304
    if (etag && request.headers.get('if-none-match') === `"${etag}"`) {
      return new Response(null, {
        status: 304,
        headers: { 'Cache-Control': cc, ETag: `"${etag}"` },
      });
    }

    // ── JSON / text bodies ──
    // The path after the prefix only has to be unique — it is the cache key.
    if (pathname.startsWith('/cdn/json/')) {
      return text(searchParams.get('body') ?? '{"version":1,"feature":"test"}', 200, {
        'Content-Type': searchParams.get('ct') ?? 'application/json',
        'Cache-Control': cc,
      });
    }

    if (pathname.startsWith('/cdn/text/')) {
      return text(searchParams.get('body') ?? 'hello from CDN', 200, {
        'Content-Type': searchParams.get('ct') ?? 'text/plain; charset=utf-8',
        'Cache-Control': cc,
      });
    }

    // ── Bench: configurable-size payload (/cdn/bench/*?size=N&delay=M) ──
    // `?delay=M` (ms, capped at 5000) holds the response before flushing. The
    // priority-ordering test uses it to keep a "blocker" download in flight
    // while low/normal/high gets queue behind it, which is what proves the
    // engine pops by priority rather than FIFO when a slot frees up.
    if (pathname.startsWith('/cdn/bench/')) {
      const size = Math.min(
        parseInt(searchParams.get('size') ?? '4096', 10),
        4 * 1024 * 1024,
      );
      const delayMs = Math.max(
        0,
        Math.min(parseInt(searchParams.get('delay') ?? '0', 10), 5000),
      );
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return new Response(new Uint8Array(size).fill(0x42), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
          'Cache-Control': 'max-age=3600',
        },
      });
    }

    // ── Video: Range-aware synthetic bytes (/cdn/video/*?size=N) ──
    if (pathname.startsWith('/cdn/video/')) {
      return syntheticVideo(request, searchParams);
    }

    return text('origin-response', 200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': cc,
      ...(etag ? { ETag: `"${etag}"` } : {}),
    });
  }

  return {
    handle,
    /** Make a token 403 from now on — see the note on `revokedTokens`. */
    revokeToken: (token) => revokedTokens.add(token),
    clearRevokedTokens: () => revokedTokens.clear(),
    isTokenRevoked: (token) => revokedTokens.has(token),
  };
}

/** Range-aware synthetic bytes, shared by /cdn/video/* and /cdn/svideo/*. */
function syntheticVideo(request, searchParams) {
  const totalSize = Math.min(
    parseInt(searchParams.get('size') ?? '131072', 10),
    4 * 1024 * 1024,
  );
  const ct = searchParams.get('ct') ?? 'video/mp4';

  const rangeHeader = request.headers.get('range');
  const m = rangeHeader ? rangeHeader.match(/^bytes=(\d*)-(\d*)$/) : null;
  if (m) {
    let start = m[1] !== '' ? parseInt(m[1], 10) : 0;
    let end = m[2] !== '' ? parseInt(m[2], 10) : totalSize - 1;
    start = Math.max(0, Math.min(start, totalSize - 1));
    end = Math.max(start, Math.min(end, totalSize - 1));
    const length = end - start + 1;
    return new Response(patternBytes(start, length), {
      status: 206,
      headers: {
        'Content-Type': ct,
        'Content-Length': String(length),
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Accept-Ranges': 'bytes',
      },
    });
  }

  return new Response(patternBytes(0, totalSize), {
    status: 200,
    headers: {
      'Content-Type': ct,
      'Content-Length': String(totalSize),
      'Accept-Ranges': 'bytes',
    },
  });
}

module.exports = { createSyntheticOrigin };
