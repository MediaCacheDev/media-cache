/**
 * Offline behavior of the five cache strategies - what happens when the
 * network fails, with fresh / expired / no cached bytes on disk.
 *
 * Documents the error contract ("response or throw") and
 * the stale-if-error (RFC 5861) last-resort fallback:
 *
 *   - fresh cached entry   → always an acceptable fallback,
 *   - expired cached entry → served only within the `staleIfError` window
 *     (default: unlimited) and only AFTER a failed network attempt,
 *   - nothing cached       → the strategy rejects with the network error
 *     (`cache-only` rejects with CacheOnlyMissError without touching the
 *     network at all).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRecordingLogger } from "../logging/index.js";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache, MediaCacheConfig } from "../types.js";

const BODY = new TextEncoder().encode("offline-suite-content");

function okFetcher() {
  return vi.fn(async () => {
    return new Response(BODY as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(BODY.byteLength),
        "Content-Type": "application/octet-stream",
      },
    });
  });
}

function offlineFetcher() {
  return vi.fn(async () => {
    throw new Error("Network failure (offline)");
  });
}

const URL_A = "https://cdn.test/offline-a.bin";

/**
 * Populate `storage` with one entry for URL_A (optionally already expired via
 * `ttl`), then re-open the same logical cache with a failing fetcher.
 */
async function warmThenGoOffline(
  storage: MemoryStorageAdapter,
  opts: { ttl?: number; config?: Partial<MediaCacheConfig> } = {},
): Promise<{ cache: MediaCache; fetcher: ReturnType<typeof offlineFetcher> }> {
  const warm = createMediaCache({ storage, request: okFetcher() });
  await warm.get(URL_A, opts.ttl !== undefined ? { ttl: opts.ttl } : undefined);
  warm.destroy(); // one live cache per name+storage

  if (opts.ttl !== undefined && opts.ttl <= 0) {
    // Let a 0-second TTL actually lapse.
    await new Promise((r) => setTimeout(r, 10));
  }

  const fetcher = offlineFetcher();
  const cache = createMediaCache({ storage, request: fetcher, ...opts.config });
  return { cache, fetcher };
}

describe("Offline - cache-first", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("nothing cached: rejects with the network error", async () => {
    const cache = createMediaCache({ storage, request: offlineFetcher() });
    await expect(
      cache.get(URL_A, { strategy: "cache-first" }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });

  it("fresh entry: served from cache, zero network calls", async () => {
    const { cache, fetcher } = await warmThenGoOffline(storage);
    const result = await cache.get(URL_A, { strategy: "cache-first" });
    expect(result.fromCache).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    cache.destroy();
  });

  it("expired entry: refetch fails → stale-if-error serves the expired bytes (default)", async () => {
    const { cache, fetcher } = await warmThenGoOffline(storage, { ttl: 0 });

    const result = await cache.get(URL_A, { strategy: "cache-first" });

    expect(fetcher).toHaveBeenCalled(); // the refetch WAS attempted
    expect(result.fromCache).toBe(true);
    expect(result.status).toBe("cached");
    expect(new Uint8Array(await result.data())).toEqual(new Uint8Array(BODY));
    cache.destroy();
  });

  it("expired entry + staleIfError:false → rejects (strict mode)", async () => {
    const { cache } = await warmThenGoOffline(storage, {
      ttl: 0,
      config: { staleIfError: false },
    });

    await expect(
      cache.get(URL_A, { strategy: "cache-first" }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });

  it("per-request staleIfError:false overrides the config default", async () => {
    const { cache } = await warmThenGoOffline(storage, { ttl: 0 });

    await expect(
      cache.get(URL_A, { strategy: "cache-first", staleIfError: false }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });

  it("numeric staleIfError window: inside the window serves, outside rejects", async () => {
    const { cache } = await warmThenGoOffline(storage, { ttl: 0 });

    // Expired ~10ms ago - a 60s window covers it.
    const inWindow = await cache.get(URL_A, {
      strategy: "cache-first",
      staleIfError: 60,
    });
    expect(inWindow.fromCache).toBe(true);

    // A 0-second window is already past.
    await expect(
      cache.get(URL_A, { strategy: "cache-first", staleIfError: 0 }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });
});

describe("Offline - network-first", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("fresh entry: falls back to cache", async () => {
    const { cache } = await warmThenGoOffline(storage);
    const result = await cache.get(URL_A, { strategy: "network-first" });
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });

  it("expired entry: falls back within the default stale-if-error window", async () => {
    const { cache } = await warmThenGoOffline(storage, { ttl: 0 });
    const result = await cache.get(URL_A, { strategy: "network-first" });
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });

  it("expired entry + staleIfError:false → rejects instead of serving expired bytes", async () => {
    const { cache } = await warmThenGoOffline(storage, {
      ttl: 0,
      config: { staleIfError: false },
    });

    await expect(
      cache.get(URL_A, { strategy: "network-first" }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });

  it("staleIfError:false still allows the FRESH-entry fallback", async () => {
    const { cache } = await warmThenGoOffline(storage, {
      config: { staleIfError: false },
    });

    const result = await cache.get(URL_A, { strategy: "network-first" });
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });
});

describe("Offline - stale-while-revalidate", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("entry in the (unlimited) SWR window: serves stale, background failure is silent", async () => {
    const { cache } = await warmThenGoOffline(storage, { ttl: 0 });
    const result = await cache.get(URL_A, {
      strategy: "stale-while-revalidate",
    });
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });

  it("too-stale entry (past the SWR window): blocking fetch fails → stale-if-error serves it", async () => {
    // Warm with a server-provided SWR window that is already over:
    // max-age=0, stale-while-revalidate=0.
    const warmFetcher = vi.fn(async () => {
      return new Response(BODY as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Length": String(BODY.byteLength),
          "Cache-Control": "max-age=0, stale-while-revalidate=0",
        },
      });
    });
    const warm = createMediaCache({ storage, request: warmFetcher });
    await warm.get(URL_A);
    warm.destroy();
    await new Promise((r) => setTimeout(r, 10));

    const cache = createMediaCache({ storage, request: offlineFetcher() });
    const result = await cache.get(URL_A, {
      strategy: "stale-while-revalidate",
    });
    expect(result.fromCache).toBe(true);
    cache.destroy();
  });

  it("too-stale entry + staleIfError:false → rejects", async () => {
    const warmFetcher = vi.fn(async () => {
      return new Response(BODY as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Length": String(BODY.byteLength),
          "Cache-Control": "max-age=0, stale-while-revalidate=0",
        },
      });
    });
    const warm = createMediaCache({ storage, request: warmFetcher });
    await warm.get(URL_A);
    warm.destroy();
    await new Promise((r) => setTimeout(r, 10));

    const cache = createMediaCache({
      storage,
      request: offlineFetcher(),
      staleIfError: false,
    });
    await expect(
      cache.get(URL_A, { strategy: "stale-while-revalidate" }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });
});

describe("Offline - cache-only / network-only", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("cache-only miss: rejects with CacheOnlyMissError, no network attempt", async () => {
    const fetcher = offlineFetcher();
    const cache = createMediaCache({ storage, request: fetcher });

    await expect(
      cache.get(URL_A, { strategy: "cache-only" }),
    ).rejects.toMatchObject({ name: "CacheOnlyMissError", code: "CACHE_ONLY_MISS" });
    expect(fetcher).not.toHaveBeenCalled();
    cache.destroy();
  });

  it("cache-only expired entry: rejects - staleIfError does NOT apply without a network attempt", async () => {
    const { cache, fetcher } = await warmThenGoOffline(storage, { ttl: 0 });

    await expect(
      cache.get(URL_A, { strategy: "cache-only" }),
    ).rejects.toMatchObject({ code: "CACHE_ONLY_MISS" });
    expect(fetcher).not.toHaveBeenCalled();
    cache.destroy();
  });

  it("network-only: rejects, never falls back to cached bytes", async () => {
    const { cache } = await warmThenGoOffline(storage);

    await expect(
      cache.get(URL_A, { strategy: "network-only" }),
    ).rejects.toThrow("Network failure (offline)");
    cache.destroy();
  });

  it("reports the stale bytes it served, since the caller's result cannot", async () => {
    // The whole point of stale-if-error is that the caller sees a success. That
    // makes this record the only trace of a failed network attempt.
    const logger = createRecordingLogger();
    const { cache } = await warmThenGoOffline(storage, {
      ttl: 0,
      config: { logger },
    });

    const result = await cache.get(URL_A);
    expect(result.status).toBe("cached");

    const stale = logger.records.find((r) => r.event === "cache.stale_served");
    expect(stale).toMatchObject({ level: "warn", context: { url: URL_A } });
    expect(stale?.context?.ageMs).toBeTypeOf("number");
    expect(stale?.context?.error).toBeInstanceOf(Error);
    cache.destroy();
  });

  it("says nothing when the same entry is served while still fresh", async () => {
    const logger = createRecordingLogger();
    const { cache } = await warmThenGoOffline(storage, { config: { logger } });

    await cache.get(URL_A);

    expect(logger.records.filter((r) => r.event === "cache.stale_served")).toEqual([]);
    cache.destroy();
  });

  it("handle surface: rejection also lands on handle.error / status", async () => {
    const cache = createMediaCache({ storage, request: offlineFetcher() });

    const handle = cache.get(URL_A, { strategy: "cache-only" });
    await expect(handle).rejects.toMatchObject({ code: "CACHE_ONLY_MISS" });
    expect(handle.status).toBe("error");
    expect(handle.error).toMatchObject({ code: "CACHE_ONLY_MISS" });
    cache.destroy();
  });
});
