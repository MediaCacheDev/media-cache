/**
 * Pluggable strategies (docs/pluggable-strategies-design.md §4-§6, tests §12):
 * custom strategies through the handler, the registry's resolution rules, the
 * handler's invariants, and the streaming flags the range/member paths read.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createRecordingLogger } from "../logging/index.js";
import { CacheOnlyMissError } from "../errors.js";
import { VideoMemberStore } from "../video/video-member-store.js";
import {
  CacheFirst,
  NetworkFirst,
  Strategy,
  streamingFlags,
  type Freshness,
  type StrategyHandler,
  type StreamingBehaviour,
} from "../strategy.js";
import type { CachedMedia, MediaCacheConfig } from "../types.js";

const URL_A = "https://cdn.test/a.bin";
const STORAGE_KEY = "mediacache::" + URL_A;
const CACHED_BODY = "cached-body";
const NETWORK_BODY = "network-body-longer";
const NO_RETRY = { transport: { enabled: false }, http: { enabled: false } };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function bodyResponse(body: string, headers: Record<string, string> = {}): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, {
    status: 200,
    headers: { "Content-Length": String(bytes.byteLength), ...headers },
  });
}

function networkFetcher(delayMs = 0) {
  return vi.fn(async () => {
    if (delayMs) await sleep(delayMs);
    return bodyResponse(NETWORK_BODY);
  });
}

const open: MediaCache[] = [];
function makeCache(config: MediaCacheConfig): MediaCache {
  const cache = new MediaCache({ retry: NO_RETRY, ...config });
  open.push(cache);
  return cache;
}

afterEach(() => {
  for (const cache of open.splice(0)) cache.destroy();
});

async function textOf(media: CachedMedia): Promise<string> {
  return new TextDecoder().decode(await media.data());
}

async function storedText(storage: MemoryStorageAdapter): Promise<string | null> {
  const data = await storage.read(STORAGE_KEY);
  return data ? new TextDecoder().decode(data) : null;
}

/** Media on Wi-Fi, cache only on cellular - design §4.4. */
class WifiOnlyDownloads extends Strategy {
  readonly type = "wifi-only";
  constructor(private readonly onWifi: () => boolean) {
    super();
  }
  async handle(h: StrategyHandler): Promise<CachedMedia> {
    const hit = await h.cacheMatch({ acceptStale: !this.onWifi() });
    if (hit) return hit;
    if (!this.onWifi()) throw new CacheOnlyMissError(h.cacheKey);
    return h.fetchAndCachePut();
  }
  get streaming(): StreamingBehaviour {
    return this.onWifi() ? "cache-first" : "cache-only";
  }
}

/** Workbox's CacheNetworkRace - design §4.4. */
class CacheNetworkRace extends Strategy {
  readonly type = "cache-network-race";
  async handle(h: StrategyHandler): Promise<CachedMedia> {
    const network = h.fetchAndCachePut();
    h.waitUntil(network);
    const cached = await h.cacheMatch({ acceptStale: true });
    return cached ?? network;
  }
}

/** Counts its runs, so a test can tell which instance answered. */
class Counting extends Strategy {
  runs = 0;
  constructor(readonly type: string) {
    super();
  }
  async handle(h: StrategyHandler): Promise<CachedMedia> {
    this.runs++;
    return (await h.cacheMatch()) ?? h.fetchAndCachePut();
  }
}

describe("streamingFlags", () => {
  it.each<[StreamingBehaviour, ReturnType<typeof streamingFlags>]>([
    ["cache-first", { readCache: true, writeCache: true, network: true, fallbackToCacheOnError: false }],
    ["network-first", { readCache: false, writeCache: true, network: true, fallbackToCacheOnError: true }],
    ["cache-only", { readCache: true, writeCache: false, network: false, fallbackToCacheOnError: false }],
    ["network-only", { readCache: false, writeCache: false, network: true, fallbackToCacheOnError: false }],
  ])("%s", (behaviour, flags) => {
    expect(streamingFlags(behaviour)).toEqual(flags);
  });
});

describe("custom strategies", () => {
  it("a registered strategy is selected by its type at the cache level", async () => {
    let wifi = true;
    const fetcher = networkFetcher();
    const storage = new MemoryStorageAdapter();
    const cache = makeCache({
      storage,
      request: fetcher,
      strategies: [new WifiOnlyDownloads(() => wifi)],
      strategy: "wifi-only",
    });
    expect(cache.strategy).toBe("wifi-only");

    expect(await textOf(await cache.get(URL_A))).toBe(NETWORK_BODY);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.getEntrySync(URL_A)?.strategy).toBe("wifi-only");

    wifi = false;
    const other = "https://cdn.test/other.bin";
    await expect(cache.get(other)).rejects.toBeInstanceOf(CacheOnlyMissError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("off Wi-Fi it serves an expired copy instead of fetching", async () => {
    let wifi = true;
    const fetcher = networkFetcher();
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      strategies: [new WifiOnlyDownloads(() => wifi)],
      strategy: "wifi-only",
    });
    await cache.get(URL_A, { ttl: 0 });
    await sleep(5);

    wifi = false;
    const media = await cache.get(URL_A);
    expect(media.fromCache).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("a race answered from the cache reports the still-running download as a revalidation", async () => {
    const storage = new MemoryStorageAdapter();
    const fetcher = networkFetcher(60);
    const cache = makeCache({ storage, request: fetcher });
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY));

    const revalidated = vi.fn();
    cache.on("entryRevalidated", revalidated);
    const media = await cache.get(URL_A, { strategy: new CacheNetworkRace() });
    expect(await textOf(media)).toBe(CACHED_BODY);

    await vi.waitFor(async () => {
      expect(await storedText(storage)).toBe(NETWORK_BODY);
      expect(revalidated).toHaveBeenCalledTimes(1);
    });
  });

  it("a race with nothing cached answers from the network", async () => {
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: networkFetcher(10) });
    const media = await cache.get(URL_A, { strategy: new CacheNetworkRace() });
    expect(await textOf(media)).toBe(NETWORK_BODY);
    expect(media.fromCache).toBe(false);
  });

  it("sees the entry's freshness", async () => {
    const seen: Freshness[] = [];
    class Observe extends Strategy {
      readonly type = "observe";
      async handle(h: StrategyHandler): Promise<CachedMedia> {
        seen.push(h.freshness);
        return (await h.cacheMatch({ acceptStale: true })) ?? h.fetchAndCachePut();
      }
    }
    const observe = new Observe();
    const swrZero = { "Cache-Control": "max-age=0, stale-while-revalidate=0" };
    let headers: Record<string, string> = {};
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      request: async () => bodyResponse(NETWORK_BODY, headers),
      strategies: [observe],
    });

    await cache.get(URL_A, { strategy: "observe" }); // missing → fetched, fresh
    await cache.get(URL_A, { strategy: "observe" }); // fresh
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY), { ttl: 0 });
    await sleep(5);
    await cache.get(URL_A, { strategy: "observe" }); // expired, no window → stale
    await cache.delete(URL_A);
    headers = swrZero;
    await cache.get(URL_A, { strategy: "observe" }); // missing → fetched past its window
    await sleep(5);
    await cache.get(URL_A, { strategy: "observe" }); // expired

    expect(seen).toEqual(["missing", "fresh", "stale", "missing", "expired"]);
  });
});

describe("registry", () => {
  it("two different instances with one type are a construction error", () => {
    expect(
      () =>
        new MediaCache({
          storage: new MemoryStorageAdapter(),
          strategies: [new Counting("dup"), new Counting("dup")],
        }),
    ).toThrow(expect.objectContaining({ code: "STRATEGY_TYPE_CONFLICT" }));
  });

  it("the same instance listed twice is fine", () => {
    const one = new Counting("dup");
    expect(() => makeCache({ storage: new MemoryStorageAdapter(), strategies: [one, one] })).not.toThrow();
  });

  it("a custom class cannot claim a built-in type", () => {
    expect(
      () =>
        new MediaCache({ storage: new MemoryStorageAdapter(), strategies: [new Counting("cache-first")] }),
    ).toThrow(expect.objectContaining({ code: "STRATEGY_TYPE_CONFLICT" }));
  });

  it("a built-in with its own options keeps the built-in type", async () => {
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      request: networkFetcher(),
      strategies: [new NetworkFirst({ fallbackAfterMs: 1000 })],
      strategy: new CacheFirst(),
    });
    expect(cache.strategy).toBe("cache-first");
    await cache.get(URL_A, { strategy: "network-first" });
    expect(cache.getEntrySync(URL_A)?.strategy).toBe("network-first");
  });

  it("an explicit per-request type nothing is registered as rejects", async () => {
    const fetcher = networkFetcher();
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    await expect(cache.get(URL_A, { strategy: "nope" })).rejects.toMatchObject({
      code: "UNKNOWN_STRATEGY",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("an unknown cache-level type is a construction error", () => {
    expect(() => new MediaCache({ storage: new MemoryStorageAdapter(), strategy: "nope" })).toThrow(
      expect.objectContaining({ code: "UNKNOWN_STRATEGY" }),
    );
  });

  it("an entry naming an unregistered type falls back to the cache strategy and warns once", async () => {
    const logger = createRecordingLogger();
    const fetcher = networkFetcher();
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      logger,
      logLevel: "warn",
    });
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY), { strategy: "removed-strategy" });

    expect(await textOf(await cache.get(URL_A))).toBe(CACHED_BODY);
    expect(await textOf(await cache.get(URL_A))).toBe(CACHED_BODY);
    expect(fetcher).not.toHaveBeenCalled();

    const warnings = logger.ofEvent("strategy.unregistered");
    expect(warnings).toHaveLength(1);
    expect(warnings[0].context).toMatchObject({ strategy: "removed-strategy" });
  });

  it("a per-request instance answers that request only; the entry stores its type", async () => {
    const registered = new Counting("counted");
    const oneOff = new Counting("counted");
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      request: networkFetcher(),
      strategies: [registered],
    });

    await cache.get(URL_A, { strategy: oneOff });
    expect(oneOff.runs).toBe(1);
    expect(registered.runs).toBe(0);
    expect(cache.getEntrySync(URL_A)?.strategy).toBe("counted");

    await cache.get(URL_A);
    expect(registered.runs).toBe(1);
    expect(oneOff.runs).toBe(1);
  });

  it("accepts a descriptor, building the built-in with its options", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = makeCache({ storage, request: networkFetcher(100) });
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY));

    const started = Date.now();
    const media = await cache.get(URL_A, { strategy: { type: "network-first", fallbackAfterMs: 10 } });
    expect(await textOf(media)).toBe(CACHED_BODY);
    expect(Date.now() - started).toBeLessThan(90);
  });
});

describe("handler", () => {
  it("fallbackAfterMs answers from the cache, and the download still fills it", async () => {
    const storage = new MemoryStorageAdapter();
    const fetcher = networkFetcher(80);
    const cache = makeCache({ storage, request: fetcher });
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY));

    const media = await cache.get(URL_A, { strategy: new NetworkFirst({ fallbackAfterMs: 10 }) });
    expect(await textOf(media)).toBe(CACHED_BODY);
    expect(media.fromCache).toBe(true);
    expect(await storedText(storage)).toBe(CACHED_BODY);

    await vi.waitFor(async () => expect(await storedText(storage)).toBe(NETWORK_BODY));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("fallbackAfterMs with nothing cached keeps waiting for the download", async () => {
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: networkFetcher(40) });
    const media = await cache.get(URL_A, { strategy: new NetworkFirst({ fallbackAfterMs: 5 }) });
    expect(await textOf(media)).toBe(NETWORK_BODY);
  });

  it("rejects a result its handler did not produce", async () => {
    class Forger extends Strategy {
      readonly type = "forger";
      async handle(h: StrategyHandler): Promise<CachedMedia> {
        const real = await h.fetchAndCachePut();
        return { ...real };
      }
    }
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: networkFetcher() });
    await expect(cache.get(URL_A, { strategy: new Forger() })).rejects.toMatchObject({
      code: "STRATEGY_RESULT_INVALID",
    });
  });

  it("cancelling aborts the handler's blocks", async () => {
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    class Waits extends Strategy {
      readonly type = "waits";
      async handle(h: StrategyHandler): Promise<CachedMedia> {
        entered();
        await gate;
        expect(h.signal.aborted).toBe(true);
        return (await h.cacheMatch()) ?? h.fetchAndCachePut();
      }
    }
    const fetcher = networkFetcher();
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY));

    const handle = cache.get(URL_A, { strategy: new Waits() });
    await inside;
    handle.cancel();
    release();
    await expect(handle).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("a strategy that refuses the network still reports the miss", async () => {
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: networkFetcher() });
    const misses = vi.fn();
    cache.on("cacheMiss", misses);
    await expect(
      cache.get(URL_A, { strategy: new WifiOnlyDownloads(() => false) }),
    ).rejects.toBeInstanceOf(CacheOnlyMissError);
    expect(misses).toHaveBeenCalledTimes(1);
  });

  it("logs background work that fails after the request was answered", async () => {
    const logger = createRecordingLogger();
    class Background extends Strategy {
      readonly type = "background";
      async handle(h: StrategyHandler): Promise<CachedMedia> {
        h.waitUntil(Promise.reject(new Error("side job failed")));
        return h.fetchAndCachePut();
      }
    }
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      request: networkFetcher(),
      logger,
      logLevel: "warn",
    });
    await cache.get(URL_A, { strategy: new Background() });
    await vi.waitFor(() =>
      expect(logger.first("strategy.background_failed")?.context).toMatchObject({
        strategy: "background",
      }),
    );
  });

  it("cache-only serves an unexpired entry marked for revalidation; cache-first refetches it", async () => {
    const fetcher = networkFetcher();
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    await cache.put(URL_A, new TextEncoder().encode(CACHED_BODY));
    await cache.invalidate(URL_A, { mode: "soft" });

    expect(await textOf(await cache.get(URL_A, { strategy: "cache-only" }))).toBe(CACHED_BODY);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await textOf(await cache.get(URL_A, { strategy: "cache-first" }))).toBe(NETWORK_BODY);
  });
});

describe("streaming paths", () => {
  it("the member store reads a strategy's streaming behaviour per call", () => {
    let wifi = true;
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      strategies: [new WifiOnlyDownloads(() => wifi)],
    });
    const store = new VideoMemberStore({ cache, format: "hls", options: { strategy: "wifi-only" } });
    expect(store.shouldWriteCache).toBe(true);
    wifi = false;
    expect(store.shouldWriteCache).toBe(false);
    expect(store.shouldReadCache).toBe(true);
  });

  it("the member store inherits a custom cache-level strategy", () => {
    const cache = makeCache({
      storage: new MemoryStorageAdapter(),
      strategies: [new WifiOnlyDownloads(() => false)],
      strategy: "wifi-only",
    });
    const store = new VideoMemberStore({ cache, format: "hls" });
    expect(store.shouldWriteCache).toBe(false);
  });

  it("a ranged get under a cache-only custom strategy never fetches", async () => {
    const fetcher = networkFetcher();
    const cache = makeCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    const media = await cache.get(URL_A, {
      range: { fromBytes: 0, toBytes: 4 },
      strategy: new WifiOnlyDownloads(() => false),
    });
    expect(media).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
});