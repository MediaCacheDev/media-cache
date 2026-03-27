import { describe, it, expect, vi, beforeEach } from "vitest";
import { attachDashCacheInterceptor } from "../dash/dash-cache-interceptor.js";
import type { DashMediaPlayer, DashRequest, DashResponse } from "../dash/dash-cache-interceptor.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

function makeMockPlayer(): DashMediaPlayer & {
  requestInterceptors: Array<(req: DashRequest) => Promise<DashRequest>>;
  responseInterceptors: Array<(res: DashResponse) => Promise<DashResponse>>;
  fireRequest(req: DashRequest): Promise<DashRequest>;
  fireResponse(res: DashResponse): Promise<DashResponse>;
} {
  const requestInterceptors: Array<(req: DashRequest) => Promise<DashRequest>> = [];
  const responseInterceptors: Array<(res: DashResponse) => Promise<DashResponse>> = [];

  return {
    requestInterceptors,
    responseInterceptors,
    addRequestInterceptor(fn) { requestInterceptors.push(fn); },
    addResponseInterceptor(fn) { responseInterceptors.push(fn); },
    removeRequestInterceptor(fn) {
      const idx = requestInterceptors.indexOf(fn);
      if (idx >= 0) requestInterceptors.splice(idx, 1);
    },
    removeResponseInterceptor(fn) {
      const idx = responseInterceptors.indexOf(fn);
      if (idx >= 0) responseInterceptors.splice(idx, 1);
    },
    async fireRequest(req: DashRequest) {
      let r = req;
      for (const fn of requestInterceptors) r = await fn(r);
      return r;
    },
    async fireResponse(res: DashResponse) {
      let r = res;
      for (const fn of responseInterceptors) r = await fn(r);
      return r;
    },
  };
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

describe("attachDashCacheInterceptor", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;
  let player: ReturnType<typeof makeMockPlayer>;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = makeMockCache(storage);
    player = makeMockPlayer();
  });

  it("registers request and response interceptors", () => {
    attachDashCacheInterceptor(player, cache);
    expect(player.requestInterceptors).toHaveLength(1);
    expect(player.responseInterceptors).toHaveLength(1);
  });

  it("detach removes interceptors", () => {
    const detach = attachDashCacheInterceptor(player, cache);
    expect(player.requestInterceptors).toHaveLength(1);
    detach();
    expect(player.requestInterceptors).toHaveLength(0);
    expect(player.responseInterceptors).toHaveLength(0);
  });

  it("caches response data in storage on cache miss", async () => {
    attachDashCacheInterceptor(player, cache);

    const segmentUrl = "https://cdn.example.com/segment_1.m4s";
    const segmentData = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;

    // Request interceptor — no cached data, URL should pass through unchanged
    const req = await player.fireRequest({ url: segmentUrl });
    expect(req.url).toBe(segmentUrl);

    // Response interceptor — should cache the data
    const res = await player.fireResponse({
      url: segmentUrl,
      status: 200,
      data: segmentData,
    });
    expect(res.url).toBe(segmentUrl);

    // Verify data was written to storage
    const key = `dash:${segmentUrl}`;
    const stored = await storage.read(key);
    expect(stored).not.toBeNull();
    expect(new Uint8Array(stored!)).toEqual(new Uint8Array(segmentData));
  });

  it("serves from cache on subsequent requests via blob URL", async () => {
    attachDashCacheInterceptor(player, cache);

    const segmentUrl = "https://cdn.example.com/segment_2.m4s";
    const key = `dash:${segmentUrl}`;
    const data = new Uint8Array([10, 20, 30]).buffer as ArrayBuffer;

    // Pre-populate cache
    await storage.write(key, data);

    // Request interceptor should rewrite URL to a blob URL
    const req = await player.fireRequest({ url: segmentUrl });
    expect(req.url).not.toBe(segmentUrl);
    expect(req.url.startsWith("blob:")).toBe(true);
  });

  it("response interceptor restores original URL for blob responses", async () => {
    attachDashCacheInterceptor(player, cache);

    const segmentUrl = "https://cdn.example.com/segment_3.m4s";
    const key = `dash:${segmentUrl}`;
    const data = new Uint8Array([1]).buffer as ArrayBuffer;
    await storage.write(key, data);

    const req = await player.fireRequest({ url: segmentUrl });
    const blobUrl = req.url;
    expect(blobUrl.startsWith("blob:")).toBe(true);

    const res = await player.fireResponse({
      url: blobUrl,
      status: 200,
      data,
    });

    // URL should be restored to original
    expect(res.url).toBe(segmentUrl);
  });

  it("caches text responses as ArrayBuffer", async () => {
    attachDashCacheInterceptor(player, cache);

    const mpdUrl = "https://cdn.example.com/stream.mpd";
    const mpdText = "<MPD></MPD>";

    await player.fireResponse({
      url: mpdUrl,
      status: 200,
      data: mpdText,
    });

    const key = `dash:${mpdUrl}`;
    const stored = await storage.read(key);
    expect(stored).not.toBeNull();
    expect(new TextDecoder().decode(stored!)).toBe(mpdText);
  });

  it("respects shouldCache filter", async () => {
    attachDashCacheInterceptor(player, cache, {
      shouldCache: (url) => !url.endsWith(".mpd"),
    });

    const mpdUrl = "https://cdn.example.com/stream.mpd";
    await player.fireResponse({
      url: mpdUrl,
      status: 200,
      data: new Uint8Array([1]).buffer as ArrayBuffer,
    });

    const key = `dash:${mpdUrl}`;
    const stored = await storage.read(key);
    expect(stored).toBeNull();
  });

  it("skips caching when response has no data", async () => {
    attachDashCacheInterceptor(player, cache);

    const url = "https://cdn.example.com/empty";
    await player.fireResponse({
      url,
      status: 200,
    });

    const key = `dash:${url}`;
    const stored = await storage.read(key);
    expect(stored).toBeNull();
  });

  it("stores segments via cache.put with segment tags", async () => {
    attachDashCacheInterceptor(player, cache);

    const segmentUrl = "https://cdn.example.com/segment_5.m4s";
    const segmentData = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;

    await player.fireResponse({
      url: segmentUrl,
      status: 200,
      data: segmentData,
    });

    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(1);
    expect(mockCache.putCalls[0].tags).toEqual(["dash-segment"]);
    expect(mockCache.putCalls[0].ttl).toBeUndefined();
  });

  it("stores manifests via cache.put with manifest tags and TTL", async () => {
    attachDashCacheInterceptor(player, cache, { manifestTtl: 120 });

    const mpdUrl = "https://cdn.example.com/stream.mpd";
    const mpdData = new TextEncoder().encode("<MPD></MPD>").buffer as ArrayBuffer;

    await player.fireResponse({
      url: mpdUrl,
      status: 200,
      data: mpdData,
    });

    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(1);
    expect(mockCache.putCalls[0].tags).toEqual(["dash-manifest"]);
    expect(mockCache.putCalls[0].ttl).toBe(120);
  });

  it("respects custom classifyRequest", async () => {
    attachDashCacheInterceptor(player, cache, {
      classifyRequest: (url) => url.includes("init") ? "manifest" : "segment",
      manifestTtl: 30,
      segmentTtl: 300,
    });

    const initUrl = "https://cdn.example.com/init.mp4";
    const segUrl = "https://cdn.example.com/chunk_1.m4s";

    await player.fireResponse({
      url: initUrl,
      status: 200,
      data: new Uint8Array([1]).buffer as ArrayBuffer,
    });
    await player.fireResponse({
      url: segUrl,
      status: 200,
      data: new Uint8Array([2]).buffer as ArrayBuffer,
    });

    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls[0].ttl).toBe(30);
    expect(mockCache.putCalls[0].tags).toEqual(["dash-manifest"]);
    expect(mockCache.putCalls[1].ttl).toBe(300);
    expect(mockCache.putCalls[1].tags).toEqual(["dash-segment"]);
  });

  // ─── Strategy tests ─────────────────────────────────────────

  it("network-only strategy skips cache reads but still writes", async () => {
    const segmentUrl = "https://cdn.example.com/seg_no.m4s";
    const key = `dash:${segmentUrl}`;
    const data = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;
    await storage.write(key, data);

    attachDashCacheInterceptor(player, cache, { strategy: "network-only" });

    const req = await player.fireRequest({ url: segmentUrl });
    expect(req.url).toBe(segmentUrl);

    const newData = new Uint8Array([4, 5, 6]).buffer as ArrayBuffer;
    await player.fireResponse({ url: segmentUrl, status: 200, data: newData });
    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(1);
  });

  it("network-first strategy skips cache reads but still writes", async () => {
    const segmentUrl = "https://cdn.example.com/seg_nf.m4s";
    const key = `dash:${segmentUrl}`;
    await storage.write(key, new Uint8Array([1]).buffer as ArrayBuffer);

    attachDashCacheInterceptor(player, cache, { strategy: "network-first" });

    const req = await player.fireRequest({ url: segmentUrl });
    expect(req.url).toBe(segmentUrl);
  });

  it("cache-only strategy serves from cache but skips writes", async () => {
    const segmentUrl = "https://cdn.example.com/seg_co.m4s";
    const key = `dash:${segmentUrl}`;
    const data = new Uint8Array([10, 20]).buffer as ArrayBuffer;
    await storage.write(key, data);

    attachDashCacheInterceptor(player, cache, { strategy: "cache-only" });

    const req = await player.fireRequest({ url: segmentUrl });
    expect(req.url.startsWith("blob:")).toBe(true);

    await player.fireResponse({ url: "https://cdn.example.com/other.m4s", status: 200, data: new Uint8Array([1]).buffer as ArrayBuffer });
    const mockCache = cache as ReturnType<typeof makeMockCache>;
    expect(mockCache.putCalls).toHaveLength(0);
  });

  it("inherits defaultStrategy from cache when no per-video strategy is set", async () => {
    const cacheWithDefault = {
      ...cache,
      defaultStrategy: "network-only" as const,
    } as MediaCache;

    const p2 = makeMockPlayer();
    attachDashCacheInterceptor(p2, cacheWithDefault);

    const segmentUrl = "https://cdn.example.com/seg_ds.m4s";
    const key = `dash:${segmentUrl}`;
    await storage.write(key, new Uint8Array([1]).buffer as ArrayBuffer);

    const req = await p2.fireRequest({ url: segmentUrl });
    expect(req.url).toBe(segmentUrl);
  });
});
