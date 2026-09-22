/**
 * Negative caching through the request path - what a caller actually sees.
 *
 * The policy arithmetic is covered in `negative-cache-policy.test.ts`; this
 * file is about the wiring: which requests reach the fetcher, what the caller
 * gets back, and how the feature composes with strategies, `staleIfError`,
 * eviction and the metrics.
 *
 * Design: docs/negative-caching-design.md.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { SuppressedRequestError } from "../errors.js";
import type { CacheEvent, MediaCacheConfig } from "../types.js";

// ─── Helpers ─────────────────────────────────────────────────

const URL_A = "https://cdn.test/broken.jpg";
const BODY = new TextEncoder().encode("the-bytes");

/** A fetcher that fails with `status` until `heal()` is called. */
function healableFetcher(status = 404, headers: Record<string, string> = {}) {
  let healthy = false;
  const fetcher = vi.fn(async () => {
    if (healthy) {
      return new Response(BODY, {
        status: 200,
        headers: { "Content-Length": String(BODY.byteLength) },
      });
    }
    return new Response(null, { status, headers });
  });
  return {
    fetcher,
    heal: () => {
      healthy = true;
    },
  };
}

const caches: MediaCache[] = [];

function makeCache(
  config: Partial<MediaCacheConfig> & { fetcher?: MediaCacheConfig["request"] } = {},
): MediaCache {
  const { fetcher, ...rest } = config;
  const cache = new MediaCache({
    name: `neg-${Math.random().toString(36).slice(2)}`,
    storage: new MemoryStorageAdapter(),
    request: fetcher,
    // Retries off so a failure is terminal on the first response and the
    // fetcher call count reads as "requests that reached the origin".
    retry: { transport: { enabled: false }, http: { enabled: false } },
    ...rest,
  });
  caches.push(cache);
  return cache;
}

/** Every failure this cache reports, in order. */
function collect(cache: MediaCache, ...types: string[]): CacheEvent[] {
  const seen: CacheEvent[] = [];
  for (const type of types) {
    cache.on(type as CacheEvent["type"], (event) => seen.push(event));
  }
  return seen;
}

async function expectRejection(promise: PromiseLike<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

afterEach(async () => {
  await Promise.all(caches.splice(0).map((cache) => cache.destroy()));
  vi.restoreAllMocks();
});

// ─── Off by default ──────────────────────────────────────────

describe("negative caching is off unless asked for", () => {
  it("keeps hitting the origin for a 404 by default", async () => {
    // The deliberate default (design §14.2): suppression swallows errors, and
    // in development you want to see them.
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher });

    for (let i = 0; i < 3; i++) await expectRejection(cache.get(URL_A));

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await cache.getFailure(URL_A)).toBeNull();
    expect((await cache.metrics()).suppressedRequests).toBe(0);
  });

  it("records nothing at all while disabled", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher });
    const events = collect(cache, "failureRemembered", "fetchSuppressed");

    await expectRejection(cache.get(URL_A));

    expect(events).toEqual([]);
    expect((await cache.metrics()).activeFailures).toBe(0);
  });
});

// ─── The core behaviour ──────────────────────────────────────

describe("a remembered failure suppresses the next request", () => {
  it("spares the origin after one 404", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    const first = await expectRejection(cache.get(URL_A));
    expect(first).not.toBeInstanceOf(SuppressedRequestError);

    for (let i = 0; i < 20; i++) {
      const err = await expectRejection(cache.get(URL_A));
      expect(err).toBeInstanceOf(SuppressedRequestError);
    }

    // One request, twenty-one renders - the whole point of the feature.
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await cache.metrics()).suppressedRequests).toBe(20);
  });

  it("names its event payload the way every other facade does", async () => {
    // The event vocabulary is `httpStatus` / `consecutiveFailures` /
    // `suppressUntil` on all six facades, because the native event is one flat
    // struct serving 21 types where a bare `status` says nothing. This core
    // used to be the lone outlier with `status` / `consecutive` / `retryAt`,
    // which the README documented as if it were the cross-platform contract.
    // The *record* keeps the short names, and is unanimous on all six.
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });
    const events = collect(cache, "failureRemembered", "fetchSuppressed");

    await expectRejection(cache.get(URL_A));
    await expectRejection(cache.get(URL_A));

    // Read as bags rather than as `CacheEvent`s, because half the assertion is
    // that the old names are *gone* - which a typed read cannot express.
    const [remembered, suppressed] = events as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(remembered).toMatchObject({
      type: "failureRemembered",
      httpStatus: 404,
      consecutiveFailures: 1,
    });
    expect(remembered.suppressUntil).toBeGreaterThan(Date.now());
    expect(suppressed).toMatchObject({
      type: "fetchSuppressed",
      httpStatus: 404,
      consecutiveFailures: 1,
    });
    expect(suppressed.suppressUntil).toBeGreaterThan(Date.now());
    // Gone, not renamed: nothing should still be answering to the old names.
    for (const ev of [remembered, suppressed]) {
      expect(ev.status).toBeUndefined();
      expect(ev.consecutive).toBeUndefined();
      expect(ev.retryAt).toBeUndefined();
    }
  });

  it("hands the caller the retry time, not just a failure", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));
    const err = (await expectRejection(
      cache.get(URL_A),
    )) as SuppressedRequestError;

    // Suppression is invisible by construction - no request, no response - so
    // these fields are how a UI explains itself.
    expect(err).toBeInstanceOf(SuppressedRequestError);
    expect(err.code).toBe("REQUEST_SUPPRESSED");
    expect(err.status).toBe(404);
    expect(err.consecutive).toBe(1);
    expect(err.retryAt).toBeGreaterThan(Date.now());
    expect(err.message).toContain("no request was made");
  });

  it("counts the failure without suppressing until the threshold", async () => {
    const { fetcher } = healableFetcher(503);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    // 5xx is transient: three chances before the window opens.
    for (let i = 0; i < 3; i++) {
      const err = await expectRejection(cache.get(URL_A));
      expect(err).not.toBeInstanceOf(SuppressedRequestError);
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(await cache.getFailure(URL_A)).toMatchObject({ status: 503, consecutive: 3 });

    const err = await expectRejection(cache.get(URL_A));
    expect(err).toBeInstanceOf(SuppressedRequestError);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("answers the same record synchronously for a caller that cannot await", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));

    // What a render pass reads, with no promise to unwrap first.
    expect(cache.getFailureSync(URL_A)).toEqual(await cache.getFailure(URL_A));
    expect(cache.getFailureSync("https://cdn.test/never-asked-for.jpg")).toBeNull();
  });

  it("goes back to the origin once the window lapses", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, perStatusCode: { 404: { ttlSeconds: 60 } } },
    });

    await expectRejection(cache.get(URL_A));
    expect(await expectRejection(cache.get(URL_A))).toBeInstanceOf(
      SuppressedRequestError,
    );

    // No timer fires - the window is a stored timestamp, noticed only when
    // someone asks. Moving the clock is enough.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);

    const err = await expectRejection(cache.get(URL_A));
    expect(err).not.toBeInstanceOf(SuppressedRequestError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("never suppresses a 403, however many times it fails", async () => {
    // It succeeds the moment credentials change, and that change is invisible
    // from here.
    const { fetcher } = healableFetcher(403);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    for (let i = 0; i < 4; i++) await expectRejection(cache.get(URL_A));

    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(await cache.getFailure(URL_A)).toBeNull();
  });
});

// ─── Recovery ────────────────────────────────────────────────

describe("recovery", () => {
  it("forgets the failure when the asset comes back", async () => {
    const { fetcher, heal } = healableFetcher(404);
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, perStatusCode: { 404: { ttlSeconds: 30 } } },
    });
    const cleared = collect(cache, "failureCleared");

    await expectRejection(cache.get(URL_A));
    await expectRejection(cache.get(URL_A)); // suppressed
    heal();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);

    const media = await cache.get(URL_A);
    expect((await media.data()).byteLength).toBe(BODY.byteLength);
    expect(await cache.getFailure(URL_A)).toBeNull();
    // The event reports the traffic the record saved before recovering.
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ suppressedHits: 1 });
  });

  it("leaves no bytes-less row behind after recovery", async () => {
    const { fetcher, heal } = healableFetcher(404);
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, perStatusCode: { 404: { ttlSeconds: 0 } } },
    });

    await expectRejection(cache.get(URL_A));
    heal();
    await cache.get(URL_A);

    const entry = cache.getMetadataSync(URL_A);
    expect(entry?.failure).toBeUndefined();
    expect(entry?.complete).toBe(true);
    expect(entry?.size).toBe(BODY.byteLength);
  });

  it("clears the record on a manual clearFailure", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));
    expect(await cache.clearFailure(URL_A)).toBe(true);
    expect(await cache.clearFailure(URL_A)).toBe(false);

    // The escape hatch behind a "try again" button.
    await expectRejection(cache.get(URL_A));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("clears every record on clearFailures", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    for (const n of [1, 2, 3]) {
      await expectRejection(cache.get(`${URL_A}?n=${n}`));
    }
    expect((await cache.metrics()).activeFailures).toBe(3);
    expect(await cache.clearFailures()).toBe(3);
    expect((await cache.metrics()).activeFailures).toBe(0);
  });

  it("clears the record on a soft invalidation", async () => {
    // A soft invalidation says "check this again"; an active window would
    // answer that request from the record instead.
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));
    await cache.invalidate(URL_A, { mode: "soft" });

    const err = await expectRejection(cache.get(URL_A));
    expect(err).not.toBeInstanceOf(SuppressedRequestError);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("bypasses the window for one request without erasing the history", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));
    await expectRejection(
      cache.get(URL_A, { negativeCache: { consult: false } }),
    );

    expect(fetcher).toHaveBeenCalledTimes(2);
    // Still remembered, and the retry counted - a bypass is not an amnesty.
    expect(await cache.getFailure(URL_A)).toMatchObject({ consecutive: 2 });
    expect(await expectRejection(cache.get(URL_A))).toBeInstanceOf(
      SuppressedRequestError,
    );
  });
});

// ─── The failure modes worth guarding ────────────────────────

describe("failures that must not be remembered", () => {
  it("does not let an offline spell poison the cache", async () => {
    // The worst failure mode this feature has: a train tunnel that suppresses
    // every asset requested during it. Transport failures describe the client's
    // network, not the asset - so even with `transport: true` an offline device
    // records nothing.
    const fetcher = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, transport: true },
    });
    vi.stubGlobal("navigator", { onLine: false });

    for (let i = 0; i < 3; i++) await expectRejection(cache.get(URL_A));

    expect(await cache.getFailure(URL_A)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not remember an abort", async () => {
    const fetcher = vi.fn(async () => {
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    });
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    for (let i = 0; i < 3; i++) await expectRejection(cache.get(URL_A));

    // A withdrawn request is not a statement about the asset.
    expect(await cache.getFailure(URL_A)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("obeys an origin that says no-store on its own error", async () => {
    const { fetcher } = healableFetcher(404, { "Cache-Control": "no-store" });
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    for (let i = 0; i < 3; i++) await expectRejection(cache.get(URL_A));

    expect(await cache.getFailure(URL_A)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("takes Retry-After over its own default window", async () => {
    const { fetcher } = healableFetcher(404, { "Retry-After": "120" });
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    const before = Date.now();
    await expectRejection(cache.get(URL_A));

    const record = (await cache.getFailure(URL_A))!;
    // 120 s from the origin rather than the 300 s default.
    expect(record.suppressUntil - before).toBeGreaterThanOrEqual(119_000);
    expect(record.suppressUntil - before).toBeLessThan(125_000);
  });
});

// ─── Composition with the rest of the cache ──────────────────

describe("composition", () => {
  it("still serves a good cached copy while a revalidation is suppressed", async () => {
    // The reason the record is an annotation on the entry rather than an entry
    // of its own: an asset can have both bytes and a failure.
    let healthy = true;
    const fetcher = vi.fn(async () => {
      if (healthy) {
        return new Response(BODY, {
          status: 200,
          headers: { "Content-Length": String(BODY.byteLength), "Cache-Control": "max-age=0" },
        });
      }
      return new Response(null, { status: 500 });
    });
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, perStatusCode: { 500: { after: 1 } } },
      staleIfError: true,
    });

    await cache.get(URL_A);
    healthy = false;

    // First refetch fails and is remembered; stale-if-error serves the copy.
    const stale = await cache.get(URL_A);
    expect((await stale.data()).byteLength).toBe(BODY.byteLength);
    expect(await cache.getFailure(URL_A)).toMatchObject({ status: 500 });

    // Now the refetch is suppressed - and the user still sees the image.
    const suppressed = await cache.get(URL_A);
    expect((await suppressed.data()).byteLength).toBe(BODY.byteLength);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect((await cache.metrics()).suppressedRequests).toBe(1);
  });

  it("suppresses network-only too", async () => {
    // Its contract is "do not read the cache", and a window is a cache read -
    // but a network-only render loop against a dead asset is the pathology.
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A, { strategy: "network-only" }));
    const err = await expectRejection(
      cache.get(URL_A, { strategy: "network-only" }),
    );

    expect(err).toBeInstanceOf(SuppressedRequestError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never serves a failure-only row as a cache hit", async () => {
    // A zero-byte incomplete entry returned as a hit is how a broken asset
    // becomes a permanent hit serving an empty URI.
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));

    expect(await cache.has(URL_A)).toBe(false);
    const err = await expectRejection(
      cache.get(URL_A, { strategy: "cache-only" }),
    );
    expect(err).not.toBeInstanceOf(SuppressedRequestError);
    expect((err as Error).name).toBe("CacheOnlyMissError");
  });

  it("does not take a queue slot for a suppressed request", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));
    await Promise.all(
      Array.from({ length: 10 }, () => expectRejection(cache.get(URL_A))),
    );

    const queue = cache.getQueueState();
    expect(queue.active).toBe(0);
    expect(queue.queued).toBe(0);
  });
});

// ─── Bounding the footprint ──────────────────────────────────

describe("bounding", () => {
  it("caps the number of records it keeps, dropping the oldest", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, maxEntries: 3 },
    });

    for (const n of [1, 2, 3, 4, 5]) {
      await expectRejection(cache.get(`${URL_A}?n=${n}`));
    }

    expect((await cache.metrics()).activeFailures).toBe(3);
    expect(await cache.getFailure(`${URL_A}?n=1`)).toBeNull();
    expect(await cache.getFailure(`${URL_A}?n=5`)).not.toBeNull();
  });

  it("sweeps a record that has outlived its retention", async () => {
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({
      fetcher,
      negativeCache: {
        enabled: true,
        retainAfterExpirySeconds: 10,
        perStatusCode: { 404: { ttlSeconds: 1 } },
      },
    });

    await expectRejection(cache.get(`${URL_A}?a`));
    expect((await cache.metrics()).activeFailures).toBe(1);

    // The sweep runs on write rather than on a timer, so a later failure is
    // what collects the earlier one.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 12_000);
    await expectRejection(cache.get(`${URL_A}?b`));

    expect(await cache.getFailure(`${URL_A}?a`)).toBeNull();
    expect(await cache.getFailure(`${URL_A}?b`)).not.toBeNull();
  });

  it("keeps failure-only rows out of byte-pressure eviction", async () => {
    // They free nothing, and dropping one hands the dead asset its full
    // request budget back - a size sweep would silently undo the suppression.
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes("broken")) return new Response(null, { status: 404 });
      return new Response(BODY, {
        status: 200,
        headers: { "Content-Length": String(BODY.byteLength) },
      });
    });
    // Room for one real asset, so storing the second forces a sweep.
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true },
      maxSizeBytes: BODY.byteLength,
    });

    await expectRejection(cache.get(URL_A));
    await cache.get("https://cdn.test/one.bin");
    await cache.get("https://cdn.test/two.bin");

    // The real entry was the eviction victim; the failure row was never a
    // candidate, so the suppression still holds.
    expect(await cache.has("https://cdn.test/one.bin")).toBe(false);
    expect(await cache.getFailure(URL_A)).not.toBeNull();
    expect(await expectRejection(cache.get(URL_A))).toBeInstanceOf(
      SuppressedRequestError,
    );
  });
});

// ─── Persistence ─────────────────────────────────────────────

describe("persistence", () => {
  it("still suppresses after a restart", async () => {
    // The point of the whole feature over an in-memory guard: an app relaunched
    // into the same broken screen must not re-run the flood.
    const { fetcher } = healableFetcher(404);
    const storage = new MemoryStorageAdapter();
    const config = {
      name: "neg-restart",
      storage,
      request: fetcher,
      retry: { transport: { enabled: false }, http: { enabled: false } },
      negativeCache: { enabled: true, perStatusCode: { 404: { ttlSeconds: 3600 } } },
    } satisfies MediaCacheConfig;

    const first = new MediaCache(config);
    await expectRejection(first.get(URL_A));
    await first.destroy();

    const second = new MediaCache(config);
    caches.push(second);
    // `getFailure` awaits initialization itself, so the persisted record is
    // there on the first read - no warm-up call to force the index load.
    expect(await second.getFailure(URL_A)).toMatchObject({
      status: 404,
      consecutive: 1,
    });
    expect(await expectRejection(second.get(URL_A))).toBeInstanceOf(
      SuppressedRequestError,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

// ─── Observability ───────────────────────────────────────────

describe("observability", () => {
  it("reports remembering, suppressing and clearing", async () => {
    const { fetcher, heal } = healableFetcher(404);
    const cache = makeCache({
      fetcher,
      negativeCache: { enabled: true, perStatusCode: { 404: { ttlSeconds: 30 } } },
    });
    const events = collect(
      cache,
      "failureRemembered",
      "fetchSuppressed",
      "failureCleared",
    );

    await expectRejection(cache.get(URL_A));
    await expectRejection(cache.get(URL_A));
    heal();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    await cache.get(URL_A);

    expect(events.map((e) => e.type)).toEqual([
      "failureRemembered",
      "fetchSuppressed",
      "failureCleared",
    ]);
    expect(events[0]).toMatchObject({ httpStatus: 404, consecutiveFailures: 1 });
    expect(events[1]).toMatchObject({ httpStatus: 404, consecutiveFailures: 1 });
  });

  it("counts terminal failures rather than attempts", async () => {
    // The bus event is per-attempt by design; the metric was counting retries
    // as failures.
    let attempts = 0;
    const fetcher = vi.fn(async () => {
      attempts++;
      if (attempts < 3) return new Response(null, { status: 503 });
      return new Response(BODY, {
        status: 200,
        headers: { "Content-Length": String(BODY.byteLength) },
      });
    });
    const cache = makeCache({
      fetcher,
      retry: {
        transport: { enabled: false },
        http: { enabled: true, maxRetries: 3, backoffDelayMs: 1 },
      },
    });
    const failed = collect(cache, "downloadFailed");

    await cache.get(URL_A);

    // Two attempts failed on the way to a success that eventually worked, so
    // the request did not fail - but a subscriber counting attempts sees both.
    expect(failed).toHaveLength(2);
    expect(failed.every((e) => !("terminal" in e) || !e.terminal)).toBe(true);
    expect((await cache.metrics()).failedDownloads).toBe(0);
    expect((await cache.metrics()).totalErrors).toBe(0);
  });

  it("marks the one emission that means the request gave up", async () => {
    const { fetcher } = healableFetcher(500);
    const cache = makeCache({
      fetcher,
      retry: {
        transport: { enabled: false },
        http: { enabled: true, maxRetries: 2, backoffDelayMs: 1 },
      },
    });
    const failed = collect(cache, "downloadFailed");

    await expectRejection(cache.get(URL_A));

    const terminal = failed.filter(
      (e) => (e as { terminal?: boolean }).terminal === true,
    );
    expect(terminal).toHaveLength(1);
    expect((await cache.metrics()).failedDownloads).toBe(1);
  });

  it("does not count a suppressed request as an error", async () => {
    // Nothing went wrong: a known failure was replayed.
    const { fetcher } = healableFetcher(404);
    const cache = makeCache({ fetcher, negativeCache: { enabled: true } });

    await expectRejection(cache.get(URL_A));
    await expectRejection(cache.get(URL_A));

    const metrics = await cache.metrics();
    expect(metrics.suppressedRequests).toBe(1);
    expect(metrics.failedDownloads).toBe(1);
    expect(metrics.totalErrors).toBe(1);
  });
});
