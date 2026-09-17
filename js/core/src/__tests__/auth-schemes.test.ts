/**
 * Authenticated origins, and what the cache does to them.
 *
 * `credentials-headers.test.ts` already proves that a header the caller sets
 * reaches `fetch`. These tests start from the other end: the origin refuses
 * anything unauthenticated, so a request that quietly loses its credentials
 * fails the test rather than passing it on a technicality. What is really under
 * examination is the seams - which requests carry the credentials, what is
 * replayed from the stored entry, what two callers end up sharing, and where
 * the core stops helping and hands the problem back.
 *
 * The schemes are the ones real backends use: HTTP Basic, Bearer/JWT, an
 * API-key header, a session cookie from a form login, OAuth2
 * client-credentials with refresh, and signed URLs. Client certificates (mTLS)
 * and SPNEGO/Kerberos are absent on purpose - both are transport-level, below
 * anything `fetch` exposes, so there is nothing here for the cache to get
 * right or wrong.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { CachedMedia, Fetcher, MediaCache } from "../types.js";

const PAYLOAD = new TextEncoder().encode("the-protected-bytes");

/** `user:pass`, spelled out rather than computed - a test that encodes its own
 *  expectation can agree with itself while disagreeing with every real client. */
const BASIC = "Basic dXNlcjpwYXNz";

/** Shaped like a real one, so nothing can be leaning on a token being a word. */
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2ln";

interface Attempt {
  url: string;
  headers: Record<string, string>;
  credentials?: RequestCredentials;
}

function headersOf(init?: RequestInit): Record<string, string> {
  const flat: Record<string, string> = {};
  const supplied = init?.headers;
  if (!supplied) return flat;
  if (supplied instanceof Headers) {
    // Iterate rather than forEach: lib.dom and @types/node's undici-types both
    // declare Headers, and the merged forEach is an overload set, across which
    // tsc will not contextually type the callback's parameters.
    for (const [name, value] of supplied) flat[name.toLowerCase()] = value;
    return flat;
  }
  for (const [name, value] of Object.entries(supplied as Record<string, string>)) {
    flat[name.toLowerCase()] = value;
  }
  return flat;
}

function ok(body: BufferSource = PAYLOAD, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "Content-Length": String(body.byteLength), ...extra },
  });
}

function challenge(status = 401, scheme = "Bearer"): Response {
  // A challenge has a body, and it is that body a careless cache would store.
  return new Response("<error>access denied</error>", {
    status,
    headers: { "WWW-Authenticate": scheme },
  });
}

/**
 * An origin that serves only requests satisfying `allow`, and challenges the
 * rest. Returns the attempts it saw so a test can ask what actually went out.
 */
function origin(
  allow: (attempt: Attempt) => boolean,
  challengeWith: { status?: number; scheme?: string } = {},
) {
  const attempts: Attempt[] = [];
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const attempt: Attempt = {
      url,
      headers: headersOf(init),
      credentials: init?.credentials,
    };
    attempts.push(attempt);
    return allow(attempt) ? ok() : challenge(challengeWith.status, challengeWith.scheme);
  });
  return { fetcher: fetcher as unknown as Fetcher, attempts, calls: fetcher };
}

/** The whole payload came back - i.e. the origin let this request through. */
async function expectServed(media: CachedMedia | null): Promise<void> {
  expect(media).not.toBeNull();
  expect((await media!.data()).byteLength).toBe(PAYLOAD.byteLength);
}

const URL_A = "https://origin.test/private/asset.bin";

function cacheWith(fetcher: Fetcher, extra: Record<string, unknown> = {}): MediaCache {
  return createMediaCache({
    storage: new MemoryStorageAdapter(),
    request: fetcher,
    ...extra,
  });
}

// ─── The schemes ────────────────────────────────────────────────────────────
//
// Each one asserts the same pair from both sides: without the credential the
// get fails and nothing is cached, with it the bytes land. The "nothing is
// cached" half is the one that bites - a 401 body is still a body, and a cache
// that stores it will serve an error page as content long after the token is
// fixed.

describe("Authenticated origins - schemes", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("gets through HTTP Basic and refuses to cache the challenge", async () => {
    const { fetcher } = origin((a) => a.headers.authorization === BASIC, {
      status: 401,
      scheme: 'Basic realm="reports"',
    });
    cache = cacheWith(fetcher);

    await expect(cache.get(URL_A)).rejects.toThrow();
    expect(await cache.has(URL_A)).toBe(false);

    await expectServed(await cache.get(URL_A, { headers: { Authorization: BASIC } }));
    expect(await cache.has(URL_A)).toBe(true);
  });

  it("gets through a Bearer token", async () => {
    const { fetcher } = origin((a) => a.headers.authorization === `Bearer ${JWT}`);
    cache = cacheWith(fetcher);

    await expect(cache.get(URL_A)).rejects.toThrow();
    await expectServed(await cache.get(URL_A, { headers: { Authorization: `Bearer ${JWT}` } }));
  });

  it("gets through an API-key header", async () => {
    const { fetcher } = origin((a) => a.headers["x-api-key"] === "k-93bf1a", { status: 403 });
    cache = cacheWith(fetcher);

    await expect(cache.get(URL_A)).rejects.toThrow();
    await expectServed(await cache.get(URL_A, { headers: { "X-Api-Key": "k-93bf1a" } }));
  });

  it("gets through a cookie session when credentials are included", async () => {
    const { fetcher } = origin((a) => a.credentials === "include");
    cache = cacheWith(fetcher);

    await expect(cache.get(URL_A)).rejects.toThrow();
    await expectServed(await cache.get(URL_A, { credentials: "include" }));
  });

  // `credentials: "include"` only means anything where a cookie jar exists.
  // Off the browser - React Native, a worker with an injected fetcher - the
  // session has to travel as an ordinary header, and that has to work too.
  it("gets through a session cookie sent as a plain header", async () => {
    const { fetcher } = origin((a) => a.headers.cookie === "sid=8f14e45fceea167a");
    cache = cacheWith(fetcher);

    await expect(cache.get(URL_A)).rejects.toThrow();
    await expectServed(await cache.get(URL_A, { headers: { Cookie: "sid=8f14e45fceea167a" } }));
  });

  // The core keeps no jar of its own: a `Set-Cookie` it receives is not
  // captured and not replayed. Worth pinning, because the opposite assumption
  // is the natural one for anyone arriving from a browser.
  it("does not capture a Set-Cookie and replay it on the next request", async () => {
    const attempts: Attempt[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      attempts.push({ url, headers: headersOf(init), credentials: init?.credentials });
      if (url.endsWith("/login")) {
        return ok(new TextEncoder().encode("ok"), {
          "Set-Cookie": "sid=granted-by-origin; Path=/; HttpOnly",
        });
      }
      return attempts[attempts.length - 1].headers.cookie ? ok() : challenge();
    });
    cache = cacheWith(fetcher as unknown as Fetcher);

    await cache.get("https://origin.test/login");
    await expect(cache.get(URL_A)).rejects.toThrow();
    expect(attempts[1].headers.cookie).toBeUndefined();
  });

  // The form-login flow written the way an app has to do it: authenticate out
  // of band, then hand the cache the resulting cookie. Both assets ride the
  // same session.
  it("carries a form-login session across several gets", async () => {
    const session = "sid=form-login-ok";
    const { fetcher, attempts } = origin((a) => a.headers.cookie === session);
    cache = cacheWith(fetcher, { headers: { Cookie: session } });

    await expectServed(await cache.get("https://origin.test/private/one.bin"));
    await expectServed(await cache.get("https://origin.test/private/two.bin"));
    expect(attempts.every((a) => a.headers.cookie === session)).toBe(true);
  });
});

// ─── Which requests carry the credentials ───────────────────────────────────
//
// The interesting failures are not "the header never worked" - they are "the
// header worked on the first download and nowhere else", which produces a
// cache that behaves until the moment it needs to refresh.

describe("Authenticated origins - every request that goes out", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("sends the token with a conditional revalidation", async () => {
    const attempts: Attempt[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = headersOf(init);
      attempts.push({ url, headers, credentials: init?.credentials });
      if (headers.authorization !== `Bearer ${JWT}`) return challenge();
      if (headers["if-none-match"] === '"v1"') {
        return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
      }
      return ok(PAYLOAD, { ETag: '"v1"', "Cache-Control": "max-age=0" });
    });
    cache = cacheWith(fetcher as unknown as Fetcher);

    const opts = { headers: { Authorization: `Bearer ${JWT}` } };
    await cache.get(URL_A, opts);
    await expectServed(await cache.get(URL_A, opts));
    expect(attempts).toHaveLength(2);
    expect(attempts[1].headers["if-none-match"]).toBe('"v1"');
    expect(attempts[1].headers.authorization).toBe(`Bearer ${JWT}`);
  });

  it("replays the stored token when a later caller omits it", async () => {
    const { fetcher, attempts } = origin((a) => a.headers.authorization === `Bearer ${JWT}`);
    cache = cacheWith(fetcher);

    await cache.get(URL_A, { headers: { Authorization: `Bearer ${JWT}` } });
    await expectServed(await cache.get(URL_A, { strategy: "network-only" }));
    expect(attempts[1].headers.authorization).toBe(`Bearer ${JWT}`);
  });

  it("sends the token on every retry, not just the first attempt", async () => {
    let attempt = 0;
    const seen: Record<string, string>[] = [];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = headersOf(init);
      seen.push(headers);
      if (headers.authorization !== `Bearer ${JWT}`) return challenge();
      if (++attempt === 1) return new Response("busy", { status: 503 });
      return ok();
    });
    cache = cacheWith(fetcher as unknown as Fetcher, {
      retry: { http: { enabled: true, maxRetries: 2, backoffDelayMs: 1, maxBackoffDelayMs: 1 } },
    });

    await expectServed(await cache.get(URL_A, { headers: { Authorization: `Bearer ${JWT}` } }));
    expect(seen).toHaveLength(2);
    expect(seen[1].authorization).toBe(`Bearer ${JWT}`);
  });

  // A ranged get gap-fills over its own fetch path. Cache-level credentials
  // have to reach it, or auth silently works for whole assets and fails the
  // moment someone asks for a window of one.
  it("sends cache-level credentials on a ranged gap fill", async () => {
    const full = new Uint8Array(4096).map((_, i) => i & 0xff);
    const seen: Record<string, string>[] = [];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = headersOf(init);
      seen.push(headers);
      if (headers.authorization !== `Bearer ${JWT}`) return challenge();
      const match = /bytes=(\d+)-(\d+)/.exec(headers.range ?? "");
      if (!match) return ok(full);
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(full.slice(start, end + 1), {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${full.byteLength}`,
          "Content-Length": String(end - start + 1),
        },
      });
    });
    cache = cacheWith(fetcher as unknown as Fetcher, {
      headers: { Authorization: `Bearer ${JWT}` },
    });

    const slice = await cache.get(URL_A, { range: { fromBytes: 1024, toBytes: 2048 } });

    expect(slice).not.toBeNull();
    expect(seen.length).toBeGreaterThan(0);
    for (const headers of seen) {
      expect(headers.authorization).toBe(`Bearer ${JWT}`);
    }
  });
});

// ─── Dynamic credentials ────────────────────────────────────────────────────
//
// Tokens expire, and the core has no hook for refreshing a header - only for
// re-minting a signed URL. The supported answer is to wrap the fetcher, so
// that pattern is tested as the load-bearing thing it is.

describe("Authenticated origins - credentials that expire", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("lets a wrapping fetcher refresh an OAuth2 token on 401 and retry", async () => {
    let issued = 0;
    let refreshes = 0;
    const mintToken = () => `access-${++issued}`;
    let token = mintToken();

    const attempts: string[] = [];
    const backend = async (_url: string, init?: RequestInit) => {
      const sent = headersOf(init).authorization ?? "";
      attempts.push(sent);
      // Only the newest token is accepted - the first one has expired.
      return sent === `Bearer access-2` ? ok() : challenge(401, 'Bearer error="invalid_token"');
    };

    // The documented pattern: the cache never learns about tokens, the
    // transport does. A 401 is a signal to re-authenticate, once.
    const withOAuth: Fetcher = async (url, init) => {
      const authorized = new Headers(init?.headers);
      authorized.set("Authorization", `Bearer ${token}`);
      const response = await backend(url as string, { ...init, headers: authorized });
      if (response.status !== 401) return response;

      refreshes++;
      token = mintToken();
      const retried = new Headers(init?.headers);
      retried.set("Authorization", `Bearer ${token}`);
      return backend(url as string, { ...init, headers: retried });
    };

    cache = cacheWith(withOAuth);
    await expectServed(await cache.get(URL_A));
    expect(refreshes).toBe(1);
    expect(attempts).toEqual(["Bearer access-1", "Bearer access-2"]);
    expect(await cache.has(URL_A)).toBe(true);
  });

  // Without such a wrapper, a 401 is terminal: not retried, not cached, and
  // reported with its status so a caller can tell "log in again" apart from
  // "the network is down".
  it("treats a bare 401 as fatal rather than retrying it", async () => {
    const { fetcher, calls } = origin(() => false);
    cache = cacheWith(fetcher);

    await expect(cache.get(URL_A)).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(await cache.has(URL_A)).toBe(false);
  });

  // Signed URLs are the one credential the cache *does* renew by itself - but
  // only on a 403. An origin that answers 401 to a dead signature is not
  // recognised as such, which matches the native core (`test_auth_schemes.cpp`)
  // and is worth pinning in both places.
  it("does not re-mint a signed URL that comes back 401", async () => {
    let minted = 0;
    const resolveSignedUrl = vi.fn(async () => ({
      url: `https://origin.test/signed/asset.bin?sig=${++minted}`,
      expiresAt: Date.now() + 600_000,
    }));
    const fetcher = vi.fn(async (url: string) =>
      url.includes("sig=1") ? challenge(401) : ok(),
    );
    cache = cacheWith(fetcher as unknown as Fetcher, { resolveSignedUrl });

    await expect(cache.get({ cacheKey: "reports/q3.pdf" })).rejects.toMatchObject({ status: 401 });
    expect(minted).toBe(1);
  });
});

// ─── Isolation, sharing, and what is kept ───────────────────────────────────
//
// These pin behaviour rather than endorse it. Each is somewhere a reasonable
// person would guess wrong, so the test exists to make guessing unnecessary.

describe("Authenticated origins - what two callers share", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("serves one user's bytes to another unless the key separates them", async () => {
    const { fetcher, calls } = origin((a) => Boolean(a.headers.authorization));
    cache = cacheWith(fetcher);

    await cache.get(URL_A, { headers: { Authorization: "Bearer alice" } });

    const bob = await cache.get(URL_A, { headers: { Authorization: "Bearer bob" } });
    expect(bob?.fromCache).toBe(true);
    expect(calls).toHaveBeenCalledTimes(1);

    // The supported fix, and the only one: give each identity its own key.
    const scoped = await cache.get(URL_A, {
      headers: { Authorization: "Bearer bob" },
      cacheKey: "bob/asset.bin",
    });
    expect(scoped?.fromCache).toBe(false);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent gets with different tokens onto one request", async () => {
    const { fetcher, calls } = origin((a) => Boolean(a.headers.authorization));
    cache = cacheWith(fetcher);

    const [alice, bob] = await Promise.all([
      cache.get(URL_A, { headers: { Authorization: "Bearer alice" } }),
      cache.get(URL_A, { headers: { Authorization: "Bearer bob" } }),
    ]);

    await expectServed(alice);
    await expectServed(bob);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  // Replay has a cost: the credential is kept, in clear, on the entry. Anyone
  // choosing where the cache lives needs to know that, so it is pinned here
  // rather than left to be discovered.
  it("keeps the credential on the entry so it can be replayed", async () => {
    const { fetcher } = origin((a) => a.headers.authorization === `Bearer ${JWT}`);
    cache = cacheWith(fetcher);

    await cache.get(URL_A, { headers: { Authorization: `Bearer ${JWT}` } });

    const entry = cache.getMetadataSync(URL_A);
    expect(entry?.headers?.Authorization).toBe(`Bearer ${JWT}`);
  });
});
