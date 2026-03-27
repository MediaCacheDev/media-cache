import { describe, it, expect, vi, beforeEach } from "vitest";
import { attachShakaCacheFilter } from "../shaka/shaka-cache-filter.js";
import type { ShakaPlayer, ShakaNetworkingEngine, ShakaRequest, ShakaResponse } from "../shaka/shaka-cache-filter.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

function makeMockEngine(): ShakaNetworkingEngine & {
  requestFilters: Array<(type: number, request: ShakaRequest) => Promise<void> | void>;
  responseFilters: Array<(type: number, response: ShakaResponse) => Promise<void> | void>;
  fireRequest(type: number, req: ShakaRequest): Promise<void>;
  fireResponse(type: number, res: ShakaResponse): Promise<void>;
} {
  const requestFilters: Array<(type: number, request: ShakaRequest) => Promise<void> | void> = [];
  const responseFilters: Array<(type: number, response: ShakaResponse) => Promise<void> | void> = [];

  return {
    requestFilters,
    responseFilters,
    registerRequestFilter(fn) { requestFilters.push(fn); },
    registerResponseFilter(fn) { responseFilters.push(fn); },
    unregisterRequestFilter(fn) {
      const idx = requestFilters.indexOf(fn);
      if (idx >= 0) requestFilters.splice(idx, 1);
    },
    unregisterResponseFilter(fn) {
      const idx = responseFilters.indexOf(fn);
      if (idx >= 0) responseFilters.splice(idx, 1);
    },
    async fireRequest(type: number, req: ShakaRequest) {
      for (const fn of requestFilters) await fn(type, req);
    },
    async fireResponse(type: number, res: ShakaResponse) {
      for (const fn of responseFilters) await fn(type, res);
    },
  };
}

function makeMockPlayer(engine: ReturnType<typeof makeMockEngine>): ShakaPlayer {
  return { getNetworkingEngine: () => engine };
}

function makeMockCache(storage: MemoryStorageAdapter): MediaCache & { putCalls: Array<{ url: string; key: string; ttl?: number; tags?: string[] }> } {
  const putCalls: Array<{ url: string; key: string; ttl?: number; tags?: string[] }> = [];
  return {
    get: vi.fn(),
    put: vi.fn(async (url: string, data: ArrayBuffer, opts?: { cacheKey?: string; ttl?: number; tags?: string[] }) => {
      const key = opts?.cacheKey ?? url;
      await storage.write(key, data);
      putCalls.push({ url, key, ttl: opts?.ttl, tags: opts?.tags });
      return key;
    }),
    _storage: storage,
    _fetcher: vi.fn(),
    putCalls,
  } as unknown as MediaCache & { putCalls: Array<{ url: string; key: string; ttl?: number; tags?: string[] }> };
}

describe("attachShakaCacheFilter", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;
  let engine: ReturnType<typeof makeMockEngine>;
  let player: ShakaPlayer;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = makeMockCache(storage);
    engine = makeMockEngine();
    player = makeMockPlayer(engine);
  });

  it("registers request and response filters", () => {
    attachShakaCacheFilter(player, cache);
    expect(engine.requestFilters).toHaveLength(1);
    expect(engine.responseFilters).toHaveLength(1);
  });

  it("detach removes filters", () => {
    const detach = attachShakaCacheFilter(player, cache);
    expect(engine.requestFilters).toHaveLength(1);
    detach();
    expect(engine.requestFilters).toHaveLength(0);
    expect(engine.responseFilters).toHaveLength(0);
  });

  it("throws if player has no NetworkingEngine", () => {
    const deadPlayer: ShakaPlayer = { getNetworkingEngine: () => null };
    expect(() => attachShakaCacheFilter(deadPlayer, cache)).toThrow("no NetworkingEngine");
  });

  it("caches response data in storage on cache miss", async () => {
    attachShakaCacheFilter(player, cache);

    const segmentUrl = "https://cdn.example.com/seg_1.m4s";
    const data = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;

    // Request filter — no cache data, URIs should not change
    const request: ShakaRequest = {
      uris: [segmentUrl],
      method: "GET",
      headers: {},
      body: null,
    };
    await engine.fireRequest(0, request);
    expect(request.uris[0]).toBe(segmentUrl);

    // Response filter — should cache
    const response: ShakaResponse = {
      uri: segmentUrl,
      originalUri: segmentUrl,
      data,
      headers: {},
      status: 200,
    };
    await engine.fireResponse(0, response);

    const key = `shaka:${segmentUrl}`;
    const stored = await storage.read(key);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(stored!)).toEqual(new Uint8Array(data));
  });

  it("serves from cache via blob URL on cache hit", async () => {
    attachShakaCacheFilter(player, cache);

    const segmentUrl = "https://cdn.example.com/seg_2.m4s";
    const key = `shaka:${segmentUrl}`;
    const data = new Uint8Array([10, 20]).buffer as ArrayBuffer;
    await storage.write(key, data);

    const request: ShakaRequest = {
      uris: [segmentUrl],
      method: "GET",
      headers: {},
      body: null,
    };
    await engine.fireRequest(0, request);

    expect(request.uris[0]).not.toBe(segmentUrl);
    expect(request.uris[0].startsWith("blob:")).toBe(true);
  });

  it("response filter restores URI and sets fromCache for blob hits", async () => {
    attachShakaCacheFilter(player, cache);

    const segmentUrl = "https://cdn.example.com/seg_3.m4s";
    const key = `shaka:${segmentUrl}`;
    const data = new Uint8Array([1]).buffer as ArrayBuffer;
    await storage.write(key, data);

    const request: ShakaRequest = {
      uris: [segmentUrl],
      method: "GET",
      headers: {},
      body: null,
    };
    await engine.fireRequest(0, request);
    const blobUrl = request.uris[0];

    const response: ShakaResponse = {
      uri: blobUrl,
      originalUri: segmentUrl,
      data,
      headers: {},
    };
    await engine.fireResponse(0, response);

    expect(response.uri).toBe(segmentUrl);
    expect(response.fromCache).toBe(true);
  });

  it("respects shouldCache filter", async () => {
    attachShakaCacheFilter(player, cache, {
      shouldCache: (url) => !url.endsWith(".mpd"),
    });

    const mpdUrl = "https://cdn.example.com/stream.mpd";
    const request: ShakaRequest = {
      uris: [mpdUrl],
      method: "GET",
      headers: {},
      body: null,
    };
    await engine.fireRequest(0, request);
    expect(request.uris[0]).toBe(mpdUrl);

    // Also verify response filter skips caching
    const response: ShakaResponse = {
      uri: mpdUrl,
      originalUri: mpdUrl,
      data: new Uint8Array([1]).buffer as ArrayBuffer,
      headers: {},
    };
    await engine.fireResponse(0, response);

    const key = `shaka:${mpdUrl}`;
    const stored = await storage.read(key);
    expect(stored).toBeNull();
  });

  it("skips empty URIs gracefully", async () => {
    attachShakaCacheFilter(player, cache);

    const request: ShakaRequest = {
      uris: [],
      method: "GET",
      headers: {},
      body: null,
    };
    await engine.fireRequest(0, request);
    expect(request.uris).toHaveLength(0);
  });

  it("skips caching empty responses", async () => {
    attachShakaCacheFilter(player, cache);

    const url = "https://cdn.example.com/empty";
    const response: ShakaResponse = {
      uri: url,
      originalUri: url,
      data: new ArrayBuffer(0),
      headers: {},
    };
    await engine.fireResponse(0, response);

    const key = `shaka:${url}`;
    const stored = await storage.read(key);
    expect(stored).toBeNull();
  });

  it("stores segments via cache.put with segment tags", async () => {
    attachShakaCacheFilter(player, cache);

    const segUrl = "https://cdn.example.com/seg_5.m4s";
    const data = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;

    const response: ShakaResponse = {
      uri: segUrl,
      originalUri: segUrl,
      data,
      headers: {},
      status: 200,
    };
    await engine.fireResponse(0, response);

    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(1);
    expect(mockCache.putCalls[0].tags).toEqual(["shaka-segment"]);
    expect(mockCache.putCalls[0].ttl).toBeUndefined();
  });

  it("stores manifests with manifest TTL and tags", async () => {
    attachShakaCacheFilter(player, cache, { manifestTtl: 90 });

    const mpdUrl = "https://cdn.example.com/manifest.mpd";
    const data = new TextEncoder().encode("<MPD/>").buffer as ArrayBuffer;

    const response: ShakaResponse = {
      uri: mpdUrl,
      originalUri: mpdUrl,
      data,
      headers: {},
    };
    await engine.fireResponse(0, response);

    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(1);
    expect(mockCache.putCalls[0].tags).toEqual(["shaka-manifest"]);
    expect(mockCache.putCalls[0].ttl).toBe(90);
  });

  it("respects custom segmentTtl", async () => {
    attachShakaCacheFilter(player, cache, { segmentTtl: 600 });

    const segUrl = "https://cdn.example.com/chunk_1.m4s";
    const response: ShakaResponse = {
      uri: segUrl,
      originalUri: segUrl,
      data: new Uint8Array([1]).buffer as ArrayBuffer,
      headers: {},
    };
    await engine.fireResponse(0, response);

    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls[0].ttl).toBe(600);
    expect(mockCache.putCalls[0].tags).toEqual(["shaka-segment"]);
  });

  // ─── Strategy tests ─────────────────────────────────────────

  it("network-only strategy skips cache reads but still writes", async () => {
    const segUrl = "https://cdn.example.com/seg_no.m4s";
    const key = `shaka:${segUrl}`;
    await storage.write(key, new Uint8Array([1]).buffer as ArrayBuffer);

    attachShakaCacheFilter(player, cache, { strategy: "network-only" });

    const request: ShakaRequest = { uris: [segUrl], method: "GET", headers: {}, body: null };
    await engine.fireRequest(0, request);
    expect(request.uris[0]).toBe(segUrl);

    const response: ShakaResponse = {
      uri: segUrl,
      originalUri: segUrl,
      data: new Uint8Array([2, 3]).buffer as ArrayBuffer,
      headers: {},
      status: 200,
    };
    await engine.fireResponse(0, response);
    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(1);
  });

  it("cache-only strategy serves from cache but skips writes", async () => {
    const segUrl = "https://cdn.example.com/seg_co.m4s";
    const key = `shaka:${segUrl}`;
    await storage.write(key, new Uint8Array([10, 20]).buffer as ArrayBuffer);

    attachShakaCacheFilter(player, cache, { strategy: "cache-only" });

    const request: ShakaRequest = { uris: [segUrl], method: "GET", headers: {}, body: null };
    await engine.fireRequest(0, request);
    expect(request.uris[0].startsWith("blob:")).toBe(true);

    const freshUrl = "https://cdn.example.com/new_seg.m4s";
    const response: ShakaResponse = {
      uri: freshUrl,
      originalUri: freshUrl,
      data: new Uint8Array([1]).buffer as ArrayBuffer,
      headers: {},
    };
    await engine.fireResponse(0, response);
    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(0);
  });

  it("inherits defaultStrategy from cache when no per-video strategy is set", async () => {
    const cacheWithDefault = {
      ...cache,
      defaultStrategy: "network-first" as const,
    } as MediaCache;

    const engine2 = makeMockEngine();
    const player2 = makeMockPlayer(engine2);
    attachShakaCacheFilter(player2, cacheWithDefault);

    const segUrl = "https://cdn.example.com/seg_ds.m4s";
    const key = `shaka:${segUrl}`;
    await storage.write(key, new Uint8Array([1]).buffer as ArrayBuffer);

    const request: ShakaRequest = { uris: [segUrl], method: "GET", headers: {}, body: null };
    await engine2.fireRequest(0, request);
    expect(request.uris[0]).toBe(segUrl);
  });
});
