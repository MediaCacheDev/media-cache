/**
 * JS ETag & conditional revalidation tests - mirrors C++ test_etag_revalidation.cpp.
 *
 * Covers: ETag/Last-Modified storage, conditional request headers,
 * 304 handling, TTL refresh, strategy-specific behaviour, persist/load roundtrip.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

// ─── Helpers ─────────────────────────────────────────────────

const BODY_V1 = new TextEncoder().encode("body-version-1");
const BODY_V2 = new TextEncoder().encode("body-version-2-updated");

const URL_A = "https://cdn.test/etag-test.dat";

function etagFetcher(etag = '"v1"') {
  return vi.fn(async () =>
    new Response(BODY_V1, {
      status: 200,
      headers: {
        "Content-Length": String(BODY_V1.byteLength),
        "Content-Type": "application/octet-stream",
        ETag: etag,
      },
    }),
  );
}

function lastModifiedFetcher(lm = "Tue, 01 Jan 2025 00:00:00 GMT") {
  return vi.fn(async () =>
    new Response(BODY_V1, {
      status: 200,
      headers: {
        "Content-Length": String(BODY_V1.byteLength),
        "Content-Type": "application/octet-stream",
        "Last-Modified": lm,
      },
    }),
  );
}

function bothValidatorsFetcher(etag = '"v1"', lm = "Tue, 01 Jan 2025 00:00:00 GMT") {
  return vi.fn(async () =>
    new Response(BODY_V1, {
      status: 200,
      headers: {
        "Content-Length": String(BODY_V1.byteLength),
        "Content-Type": "application/octet-stream",
        ETag: etag,
        "Last-Modified": lm,
      },
    }),
  );
}

/** Returns 304 when If-None-Match matches, else 200 with body. First 200 uses matchEtag so the cache stores it. */
function conditionalFetcher(matchEtag = '"v1"') {
  let firstCall = true;
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const reqHeaders = init?.headers as Record<string, string> | undefined;
    if (reqHeaders?.["If-None-Match"] === matchEtag) {
      return new Response(null, { status: 304 });
    }
    const body = firstCall ? BODY_V1 : BODY_V2;
    const etag = firstCall ? matchEtag : '"v2-new"';
    firstCall = false;
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
        ETag: etag,
      },
    });
  });
}

/** Returns 304 when If-Modified-Since matches. */
function conditionalLmFetcher(matchLm = "Tue, 01 Jan 2025 00:00:00 GMT") {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const reqHeaders = init?.headers as Record<string, string> | undefined;
    if (reqHeaders?.["If-Modified-Since"] === matchLm) {
      return new Response(null, { status: 304 });
    }
    return new Response(BODY_V1, {
      status: 200,
      headers: {
        "Content-Length": String(BODY_V1.byteLength),
        "Content-Type": "application/octet-stream",
        "Last-Modified": matchLm,
      },
    });
  });
}

function noValidatorsFetcher() {
  return vi.fn(async () =>
    new Response(BODY_V1, {
      status: 200,
      headers: {
        "Content-Length": String(BODY_V1.byteLength),
        "Content-Type": "application/octet-stream",
      },
    }),
  );
}

function getRequestHeaders(fetcher: ReturnType<typeof vi.fn>, callIndex = 0) {
  return (fetcher.mock.calls[callIndex]?.[1]?.headers ?? {}) as Record<string, string>;
}

// ─── Tests ───────────────────────────────────────────────────

describe("ETag Revalidation - Storage", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("first fetch stores ETag in metadata", async () => {
    const fetcher = etagFetcher('"abc123"');
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);

    expect(entry?.etag).toBe('"abc123"');
    cache.destroy();
  });

  it("first fetch stores Last-Modified in metadata", async () => {
    const lm = "Wed, 15 Mar 2025 12:00:00 GMT";
    const fetcher = lastModifiedFetcher(lm);
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);

    expect(entry?.lastModified).toBe(lm);
    cache.destroy();
  });

  it("first fetch stores both ETag and Last-Modified", async () => {
    const fetcher = bothValidatorsFetcher('"both"', "Mon, 10 Feb 2025 08:00:00 GMT");
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);

    expect(entry?.etag).toBe('"both"');
    expect(entry?.lastModified).toBe("Mon, 10 Feb 2025 08:00:00 GMT");
    cache.destroy();
  });

  it("response without validators stores null for etag/lastModified", async () => {
    const fetcher = noValidatorsFetcher();
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);

    expect(entry?.etag).toBeNull();
    expect(entry?.lastModified).toBeNull();
    cache.destroy();
  });
});

describe("ETag Revalidation - Conditional Request Headers", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("expired entry sends If-None-Match with stored ETag", async () => {
    const fetcher = etagFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "cache-first" });
    expect(getRequestHeaders(fetcher)["If-None-Match"]).toBe('"v1"');
    cache.destroy();
  });

  it("expired entry sends If-Modified-Since (no ETag)", async () => {
    const lm = "Tue, 01 Jan 2025 00:00:00 GMT";
    const fetcher = lastModifiedFetcher(lm);
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "cache-first" });
    const headers = getRequestHeaders(fetcher);
    expect(headers["If-Modified-Since"]).toBe(lm);
    expect(headers["If-None-Match"]).toBeUndefined();
    cache.destroy();
  });

  it("expired entry sends both conditional headers when both are stored", async () => {
    const fetcher = bothValidatorsFetcher('"dual"', "Fri, 20 Jun 2025 10:00:00 GMT");
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "cache-first" });
    const headers = getRequestHeaders(fetcher);
    expect(headers["If-None-Match"]).toBe('"dual"');
    expect(headers["If-Modified-Since"]).toBe("Fri, 20 Jun 2025 10:00:00 GMT");
    cache.destroy();
  });

  it("non-expired entry does not make a network request", async () => {
    const fetcher = etagFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 3600 });

    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.status).toBe("cached");
    expect(result.fromCache).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    cache.destroy();
  });

  it("expired entry without validators sends no conditional headers", async () => {
    const fetcher = noValidatorsFetcher();
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "cache-first" });
    const headers = getRequestHeaders(fetcher);
    expect(headers["If-None-Match"]).toBeUndefined();
    expect(headers["If-Modified-Since"]).toBeUndefined();
    cache.destroy();
  });
});

describe("ETag Revalidation - 304 Handling", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("304 response returns revalidated status", async () => {
    const fetcher = conditionalFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.status).toBe("revalidated");
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });

  it("304 emits entryRevalidated on the bus (C++-core parity)", async () => {
    const fetcher = conditionalFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    const revalidated: string[] = [];
    cache.on("entryRevalidated", (e) => revalidated.push(e.key));

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));
    await cache.get(URL_A, { strategy: "cache-first" });

    expect(revalidated).toContain(URL_A);
    cache.destroy();
  });

  it("SWR emits entryRevalidated for a changed-bytes 200, not just a 304", async () => {
    // The C++ core emits EntryRevalidated from both arms of its SWR background
    // path. This one - new bytes replaced the old ones - is the arm consumers
    // actually need, and it used to be the silent one.
    let hit = 0;
    const fetcher = vi.fn(async () => {
      hit += 1;
      const body = new TextEncoder().encode(`swr-body-v${hit}`);
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/octet-stream",
          // Permanently stale-but-in-window, so every get revalidates and no
          // response is ever a 304.
          "Cache-Control": "max-age=0, stale-while-revalidate=3600",
        },
      });
    });
    const cache = createMediaCache({ storage, request: fetcher });

    const revalidated: string[] = [];
    cache.on("entryRevalidated", (e) => revalidated.push(e.key));

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    // A first download revalidates nothing.
    expect(revalidated).toEqual([]);

    const served = await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    expect(served.fromCache).toBe(true);

    await vi.waitFor(() => expect(revalidated).toEqual([URL_A]));
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(2);
    cache.destroy();
  });

  it("304 refreshes TTL when defaultTTL is set", async () => {
    const fetcher = conditionalFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0.01 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));

    await cache.get(URL_A, { strategy: "cache-first", ttl: 3600 });

    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.expiresAt).toBeGreaterThan(Date.now() + 3500_000);
    cache.destroy();
  });

  it("304 clears stale flag", async () => {
    const fetcher = conditionalFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    await cache.invalidate(URL_A, { mode: "soft" });

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.status).toBe("revalidated");

    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.stale).toBe(false);
    cache.destroy();
  });

  it("ETag mismatch → full re-download with new body and new ETag", async () => {
    let callCount = 0;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      callCount++;
      if (callCount === 1) {
        return new Response(BODY_V1, {
          status: 200,
          headers: { "Content-Length": String(BODY_V1.byteLength), "Content-Type": "application/octet-stream", ETag: '"old"' },
        });
      }
      // Second call: server changed, ETag mismatch → 200 with new data
      return new Response(BODY_V2, {
        status: 200,
        headers: { "Content-Length": String(BODY_V2.byteLength), "Content-Type": "application/octet-stream", ETag: '"new-etag"' },
      });
    });
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.status).toBe("downloaded");

    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.etag).toBe('"new-etag"');
    expect(entry?.size).toBe(BODY_V2.byteLength);

    const stored = await storage.read("mediacache::" + URL_A);
    expect(new Uint8Array(stored!)).toEqual(BODY_V2);
    cache.destroy();
  });
});

describe("ETag Revalidation - network-only skips conditional", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("network-only never sends If-None-Match even with stored ETag", async () => {
    const fetcher = etagFetcher('"v1"');
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "network-only" });
    expect(getRequestHeaders(fetcher)["If-None-Match"]).toBeUndefined();
    cache.destroy();
  });

  it("network-only never sends If-Modified-Since", async () => {
    const fetcher = lastModifiedFetcher();
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "network-only" });
    expect(getRequestHeaders(fetcher)["If-Modified-Since"]).toBeUndefined();
    cache.destroy();
  });
});

describe("ETag Revalidation - stale-while-revalidate", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("background revalidation sends If-None-Match", async () => {
    const fetcher = vi.fn(async () =>
      new Response(BODY_V1, {
        status: 200,
        headers: {
          "Content-Length": String(BODY_V1.byteLength),
          "Content-Type": "application/octet-stream",
          ETag: '"swr-etag"',
          "Cache-Control": "max-age=0",
        },
      }),
    );
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    const headers = getRequestHeaders(fetcher);
    expect(headers["If-None-Match"]).toBe('"swr-etag"');
    cache.destroy();
  });

  it("background 304 refreshes entry (TTL + stale flag)", async () => {
    let firstCall = true;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const reqHeaders = init?.headers as Record<string, string> | undefined;
      if (reqHeaders?.["If-None-Match"] === '"swr-v1"') {
        return new Response(null, { status: 304 });
      }
      const body = firstCall ? BODY_V1 : BODY_V2;
      const etag = firstCall ? '"swr-v1"' : '"v2-new"';
      firstCall = false;
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/octet-stream",
          ETag: etag,
          "Cache-Control": "max-age=0",
        },
      });
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    const beforeRevalidate = Date.now();
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    await new Promise((r) => setTimeout(r, 50));

    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.stale).toBe(false);
    expect(entry?.lastAccessedAt).toBeGreaterThanOrEqual(beforeRevalidate);
    cache.destroy();
  });
});

describe("ETag Revalidation - SWR outcome verification", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("SWR 200: subsequent get() returns new data after background revalidation", async () => {
    let callCount = 0;
    const fetcher = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(BODY_V1, {
          status: 200,
          headers: {
            "Content-Length": String(BODY_V1.byteLength),
            "Content-Type": "application/octet-stream",
            ETag: '"v1"',
            "Cache-Control": "max-age=0",
          },
        });
      }
      return new Response(BODY_V2, {
        status: 200,
        headers: {
          "Content-Length": String(BODY_V2.byteLength),
          "Content-Type": "application/octet-stream",
          ETag: '"v2"',
        },
      });
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    fetcher.mockClear();

    const stale = await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    expect(stale.fromCache).toBe(true);

    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    await new Promise((r) => setTimeout(r, 100));

    const fresh = await cache.get(URL_A, { strategy: "cache-first" });
    expect(fresh.fromCache).toBe(true);

    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.etag).toBe('"v2"');
    expect(entry?.size).toBe(BODY_V2.byteLength);

    const stored = await storage.read("mediacache::" + URL_A);
    expect(new Uint8Array(stored!)).toEqual(BODY_V2);
    cache.destroy();
  });

  it("SWR 304: subsequent get() returns same data with refreshed TTL", async () => {
    let firstCall = true;
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const reqHeaders = init?.headers as Record<string, string> | undefined;
      if (reqHeaders?.["If-None-Match"] === '"swr-304"') {
        return new Response(null, { status: 304, headers: { "Cache-Control": "max-age=3600" } });
      }
      const body = firstCall ? BODY_V1 : BODY_V2;
      const etag = firstCall ? '"swr-304"' : '"v2-new"';
      firstCall = false;
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Length": String(body.byteLength),
          "Content-Type": "application/octet-stream",
          ETag: etag,
          "Cache-Control": "max-age=0",
        },
      });
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
    await new Promise((r) => setTimeout(r, 50));

    const entries = await cache.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.stale).toBe(false);
    expect(entry?.etag).toBe('"swr-304"');

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.fromCache).toBe(true);

    const stored = await storage.read("mediacache::" + URL_A);
    expect(new Uint8Array(stored!)).toEqual(BODY_V1);
    cache.destroy();
  });
});

describe("ETag Revalidation - If-Modified-Since only", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("expired entry with Last-Modified gets 304 via If-Modified-Since", async () => {
    const lm = "Mon, 01 Dec 2025 00:00:00 GMT";
    const fetcher = conditionalLmFetcher(lm);
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A, { strategy: "cache-first" });
    await new Promise((r) => setTimeout(r, 15));

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.status).toBe("revalidated");
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });
});

describe("ETag Revalidation - Reactive SWR handle", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("SWR handle: onChange fires 'revalidated' with new URI on 200", async () => {
    let callCount = 0;
    const fetcher = vi.fn(async () => {
      callCount++;
      if (callCount === 1) {
        return new Response(BODY_V1, {
          status: 200,
          headers: {
            "Content-Length": String(BODY_V1.byteLength),
            "Content-Type": "application/octet-stream",
            "Cache-Control": "max-age=0",
            ETag: '"v1"',
          },
        });
      }
      return new Response(BODY_V2, {
        status: 200,
        headers: {
          "Content-Length": String(BODY_V2.byteLength),
          "Content-Type": "application/octet-stream",
          "Cache-Control": "max-age=0",
          ETag: '"v2"',
        },
      });
    });
    const cache = createMediaCache({ storage, request: fetcher });

    // Populate cache (max-age=0 → immediately stale)
    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    // SWR get - returns stale, fires background revalidation
    const handle = cache.get(URL_A, { strategy: "stale-while-revalidate" });

    const statuses: string[] = [];
    handle.onChange(({ status }) => statuses.push(status));

    await handle;

    // Wait for background revalidation
    await vi.waitFor(
      () => {
        expect(statuses).toContain("revalidated");
      },
      { timeout: 2000 },
    );

    expect(statuses).toContain("revalidating");
    expect(handle.status).toBe("revalidated");

    // Verify the stored data is now v2
    const stored = await storage.read("mediacache::" + URL_A);
    expect(new Uint8Array(stored!)).toEqual(BODY_V2);
    cache.destroy();
  });

  it("SWR handle: onChange does NOT fire 'revalidated' on 304", async () => {
    const fetcher = conditionalFetcher('"unchanged-etag"');
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    const handle = cache.get(URL_A, { strategy: "stale-while-revalidate" });

    const statuses: string[] = [];
    handle.onChange(({ status }) => statuses.push(status));

    await handle;

    await vi.waitFor(
      () => {
        expect(statuses.filter((s) => s !== "cached" && s !== "downloading")).not.toHaveLength(0);
      },
      { timeout: 2000 },
    ).catch(() => {});

    // Wait a bit for any async operations
    await new Promise((r) => setTimeout(r, 200));

    expect(statuses).not.toContain("revalidated");
    expect(handle.status).toBe("cached");
    cache.destroy();
  });
});

describe("ETag Revalidation - Metadata Persistence", () => {
  it("ETag and Last-Modified survive persist/load cycle", async () => {
    const storage = new MemoryStorageAdapter();
    const fetcher = bothValidatorsFetcher('"persist-etag"', "Sat, 01 Nov 2025 06:00:00 GMT");
    const cache1 = createMediaCache({ storage, request: fetcher, name: "persist-test" });

    await cache1.get(URL_A, { strategy: "cache-first" });
    cache1.destroy();

    const cache2 = createMediaCache({
      storage,
      request: vi.fn(),
      name: "persist-test",
    });
    const entries = await cache2.list();
    const entry = entries.find((e) => e.key === URL_A);
    expect(entry?.etag).toBe('"persist-etag"');
    expect(entry?.lastModified).toBe("Sat, 01 Nov 2025 06:00:00 GMT");
    cache2.destroy();
  });
});
