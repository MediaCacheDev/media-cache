import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

const BODY = new TextEncoder().encode("test-content");
const URL_A = "https://cdn.test/resource.bin";

function headerFetcher(headers: Record<string, string> = {}) {
  return vi.fn(async () => {
    return new Response(BODY, {
      status: 200,
      headers: {
        "Content-Length": String(BODY.byteLength),
        "Content-Type": "application/octet-stream",
        ...headers,
      },
    });
  });
}

// ─── TTL Resolution Cascade ─────────────────────────────────────

describe("TTL Resolution - user-first cascade", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  afterEach(() => cache?.destroy());

  it("per-request TTL overrides everything (headers ignored)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=3600" });
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: 999 });

    await cache.get(URL_A, { ttl: 60 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.ttl).toBe(60);
    const expectedExpiry = entry!.createdAt + 60 * 1000;
    expect(Math.abs(entry!.expiresAt! - expectedExpiry)).toBeLessThan(100);
  });

  it("config defaultTTL overrides headers", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=3600" });
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: 120 });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(120);
  });

  // `defaultTTL: 0` means "expire immediately", the same as it does in Dart,
  // Kotlin, Swift and the C++ core - never "do not cache" and never "cache
  // forever". Callers reach for it to force revalidation on every read, so an
  // entry written under it has to come out already expired.
  it("defaultTTL 0 expires a get() entry immediately", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=3600" });
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    // Written, not skipped: 0 is a freshness window of zero, not opting out.
    expect(entry).not.toBeNull();
    expect(entry!.ttl).toBe(0);
    expect(entry!.expiresAt).not.toBeNull();
    expect(entry!.expiresAt!).toBeLessThanOrEqual(Date.now());
  });

  it("defaultTTL 0 expires a streamed entry immediately too", async () => {
    const fetcher = headerFetcher();
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    // The streaming entry paths apply the same TTL cascade as get(), and used
    // to read a cache-level 0 as "no expiry" - which turns "revalidate every
    // time" into "cache this video forever".
    cache._registerStream(URL_A, URL_A, { videoEvictionMode: "whole", videoStorageMode: "whole" });
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.ttl).toBe(0);
    expect(entry!.expiresAt).not.toBeNull();
    expect(entry!.expiresAt!).toBeLessThanOrEqual(Date.now());
  });

  it("ignoreServerHeaders (config) returns no expiry", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=10" });
    cache = createMediaCache({ storage, request: fetcher, ignoreServerHeaders: true });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.expiresAt).toBeNull();
    expect(entry!.ttl).toBeNull();
  });

  it("ignoreServerHeaders (per-request) returns no expiry", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ignoreServerHeaders: true });
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.expiresAt).toBeNull();
  });

  it("ignoreServerHeaders + defaultTTL: user TTL wins over server max-age", async () => {
    // Server says "expire in 10s". User says "ignore server, use my 3600s."
    // We must pick the user's 3600 - not the server's 10, and not "null/forever".
    const fetcher = headerFetcher({ "Cache-Control": "max-age=10" });
    cache = createMediaCache({
      storage,
      request: fetcher,
      ignoreServerHeaders: true,
      defaultTTL: 3600,
    });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(3600);
    expect(entry!.expiresAt).not.toBeNull();
    expect(entry!.expiresAt!).toBeGreaterThan(Date.now() + 3000 * 1000);
  });

  it("ignoreServerHeaders + per-request ttl: user TTL wins over server max-age", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=10" });
    cache = createMediaCache({ storage, request: fetcher, ignoreServerHeaders: true });

    await cache.get(URL_A, { ttl: 7200 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(7200);
  });

  it("ignoreServerHeaders + per-request ttl overrides server no-store (entry IS persisted and honours user TTL)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ignoreServerHeaders: true, ttl: 1800 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.ttl).toBe(1800);
    expect(await storage.exists("mediacache::" + URL_A)).toBe(true);
  });

  it("no TTL set + no headers = no expiry (cache until evicted)", async () => {
    const fetcher = headerFetcher({});
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.expiresAt).toBeNull();
    expect(entry!.ttl).toBeNull();
  });

  it("TTL 0 means expire immediately", async () => {
    const fetcher = headerFetcher({});
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: 0 });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(0);
    expect(entry!.expiresAt).toBeLessThanOrEqual(Date.now());
  });

  it("undefined/null TTL falls through to headers", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=300" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ttl: undefined });
    expect(cache.getEntrySync(URL_A)!.ttl).toBe(300);

    await cache.delete(URL_A);
    await cache.get(URL_A, { ttl: null });
    expect(cache.getEntrySync(URL_A)!.ttl).toBe(300);
  });

  it("a null per-request TTL still lets defaultTTL through", async () => {
    // `null` is "I am not specifying one", not "no TTL, please" - otherwise a
    // form field bound straight to the option would silently disable the
    // cache's own default.
    const fetcher = headerFetcher({ "Cache-Control": "max-age=300" });
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: 120 });

    await cache.get(URL_A, { ttl: null });

    expect(cache.getEntrySync(URL_A)!.ttl).toBe(120);
  });

  // Negatives are not part of the contract. They arrive from arithmetic
  // (`expiry - now` on a skewed clock) or from a binding's -1 "absent"
  // sentinel, and both mean "I don't know" - never "expired N seconds ago".
  it("a negative TTL means unset, not already-expired", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=300" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ttl: -5 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(300);
    expect(entry!.expiresAt!).toBeGreaterThan(Date.now());
  });

  it("a negative defaultTTL means unset too", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=300" });
    cache = createMediaCache({ storage, request: fetcher, defaultTTL: -1 });

    await cache.get(URL_A);

    expect(cache.getEntrySync(URL_A)!.ttl).toBe(300);
  });
});

// ─── put() inherits the same way a fetched entry does ────────────

describe("TTL Resolution - put()", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  afterEach(() => cache?.destroy());

  it("inherits defaultTTL when no per-call ttl is given", async () => {
    // There are no response headers on a put, so the cache default is the only
    // thing left to inherit - and "applies to every entry" has to mean this one
    // too. The C++ core has always done it; the JS core used to skip it.
    cache = createMediaCache({ storage, request: headerFetcher(), defaultTTL: 120 });

    await cache.put(URL_A, BODY);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(120);
    expect(entry!.expiresAt!).toBeGreaterThan(Date.now());
  });

  it("a per-call ttl wins over defaultTTL", async () => {
    cache = createMediaCache({ storage, request: headerFetcher(), defaultTTL: 120 });

    await cache.put(URL_A, BODY, { ttl: 60 });

    expect(cache.getEntrySync(URL_A)!.ttl).toBe(60);
  });

  it("ttl 0 expires the put entry immediately", async () => {
    cache = createMediaCache({ storage, request: headerFetcher(), defaultTTL: 3600 });

    await cache.put(URL_A, BODY, { ttl: 0 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(0);
    expect(entry!.expiresAt!).toBeLessThanOrEqual(Date.now());
  });

  it("no ttl and no defaultTTL leaves the entry without an expiry", async () => {
    cache = createMediaCache({ storage, request: headerFetcher() });

    await cache.put(URL_A, BODY);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBeNull();
    expect(entry!.expiresAt).toBeNull();
  });
});

// ─── Server Header Behavior ──────────────────────────────────

describe("TTL Resolution - Cache-Control directives", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  afterEach(() => cache?.destroy());

  it("immutable → no expiry", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "immutable" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.expiresAt).toBeNull();
    expect(entry!.stale).toBe(false);
  });

  it("immutable wins over no-store (immutable checked first)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "immutable, no-store" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.expiresAt).toBeNull();
  });

  it("no-cache → stored but marked stale", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-cache" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.stale).toBe(true);
    expect(await storage.exists("mediacache::" + URL_A)).toBe(true);
  });

  it("must-revalidate → stored but marked stale", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "must-revalidate" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.stale).toBe(true);
  });

  it("no-cache with max-age → stale + TTL from max-age", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-cache, max-age=3600" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.stale).toBe(true);
    expect(entry!.ttl).toBe(3600);
    expect(entry!.expiresAt).not.toBeNull();
  });

  it("no-store → ignored, response IS persisted", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    cache = createMediaCache({ storage, request: fetcher });

    const result = await cache.get(URL_A);

    expect(result.fromCache).toBe(false);
    expect(await storage.exists("mediacache::" + URL_A)).toBe(true);
    const entries = await cache.list();
    expect(entries.some((e) => e.key === URL_A)).toBe(true);
  });

  it("no-store → stats count the cached entry", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const stats = await cache.stats();

    expect(stats.totalFiles).toBe(1);
  });

  it("max-age=N → TTL of N seconds", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=600" });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(600);
    expect(entry!.stale).toBe(false);
    const expectedExpiry = entry!.createdAt + 600 * 1000;
    expect(Math.abs(entry!.expiresAt! - expectedExpiry)).toBeLessThan(100);
  });

  it("Expires header → computed TTL", async () => {
    const future = new Date(Date.now() + 1800 * 1000).toUTCString();
    const fetcher = headerFetcher({ Expires: future });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).not.toBeNull();
    expect(entry!.ttl!).toBeGreaterThan(1700);
    expect(entry!.ttl!).toBeLessThanOrEqual(1800);
  });

  it("Expires in the past → TTL 0 (expire immediately)", async () => {
    const past = new Date(Date.now() - 60000).toUTCString();
    const fetcher = headerFetcher({ Expires: past });
    cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.ttl).toBe(0);
  });
});

// ─── End-to-End: no-cache revalidation flow ─────────────────

describe("TTL Resolution - no-cache triggers revalidation", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("no-cache entry is stale → cache-first re-fetches on next get", async () => {
    const fetcher = headerFetcher({
      "Cache-Control": "no-cache",
      ETag: '"v1"',
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    expect(fetcher).toHaveBeenCalledTimes(1);

    fetcher.mockClear();
    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("downloaded");

    cache.destroy();
  });
});

// ─── End-to-End: no-store is ignored (cached like any other) ─────────────────

describe("TTL Resolution - no-store is ignored", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("no-store: list() has the entry, stats.totalFiles === 1", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const list = await cache.list();
    const stats = await cache.stats();

    expect(list).toHaveLength(1);
    expect(stats.totalFiles).toBe(1);

    cache.destroy();
  });

  it("no-store: subsequent cache-first is a cache hit (payload cached)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { strategy: "cache-first" });
    fetcher.mockClear();

    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.fromCache).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(0);

    cache.destroy();
  });
});

// ─── User TTL overrides headers completely ───────────────────

describe("TTL Resolution - explicit TTL ignores all headers", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("explicit TTL overrides no-store (data IS cached)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ttl: 3600 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.ttl).toBe(3600);
    expect(await storage.exists("mediacache::" + URL_A)).toBe(true);

    cache.destroy();
  });

  it("explicit TTL overrides no-cache (entry is NOT stale)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-cache" });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ttl: 3600 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry!.stale).toBe(false);
    expect(entry!.ttl).toBe(3600);

    cache.destroy();
  });

  it("defaultTTL overrides no-store (data IS cached)", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "no-store" });
    const cache = createMediaCache({ storage, request: fetcher, defaultTTL: 600 });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.ttl).toBe(600);
    expect(await storage.exists("mediacache::" + URL_A)).toBe(true);

    cache.destroy();
  });
});

// ─── stale-while-revalidate parsing ─────────────────────────────

describe("TTL Resolution - stale-while-revalidate parsing", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("parses stale-while-revalidate and stores swrExpiresAt", async () => {
    const fetcher = headerFetcher({
      "Cache-Control": "max-age=60, stale-while-revalidate=300",
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.expiresAt).not.toBeNull();
    expect(entry!.swrExpiresAt).not.toBeNull();
    // swrExpiresAt should be expiresAt + 300s
    expect(entry!.swrExpiresAt! - entry!.expiresAt!).toBe(300_000);

    cache.destroy();
  });

  it("swrExpiresAt is null when stale-while-revalidate absent", async () => {
    const fetcher = headerFetcher({ "Cache-Control": "max-age=3600" });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.swrExpiresAt).toBeNull();

    cache.destroy();
  });

  it("explicit TTL ignores stale-while-revalidate header", async () => {
    const fetcher = headerFetcher({
      "Cache-Control": "max-age=60, stale-while-revalidate=300",
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A, { ttl: 120 });
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    expect(entry!.swrExpiresAt).toBeNull();
    expect(entry!.ttl).toBe(120);

    cache.destroy();
  });

  it("stale-while-revalidate=0 sets swrExpiresAt equal to expiresAt", async () => {
    const fetcher = headerFetcher({
      "Cache-Control": "max-age=60, stale-while-revalidate=0",
    });
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.get(URL_A);
    const entry = cache.getEntrySync(URL_A);

    expect(entry).not.toBeNull();
    // swr=0 → swrExpiresAt = expiresAt + 0 = expiresAt (zero-second window)
    expect(entry!.swrExpiresAt).toBe(entry!.expiresAt);

    cache.destroy();
  });
});
