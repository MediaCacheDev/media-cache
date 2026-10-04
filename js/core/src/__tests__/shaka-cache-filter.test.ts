import { describe, it, expect, vi, beforeEach } from "vitest";
import { attachShakaCacheFilter } from "../shaka/shaka-cache-filter.js";
import type { ShakaPlayer, ShakaNetworkingEngine, ShakaRequest, ShakaResponse } from "../shaka/shaka-cache-filter.js";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { normalizeUrl } from "../cache-key.js";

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

const MANIFEST_URL = "https://cdn.example.com/master.m3u8";
const PARENT = normalizeUrl(MANIFEST_URL, true);

function req(uri: string): ShakaRequest {
  return { uris: [uri], method: "GET", headers: {}, body: null };
}
function res(uri: string, data: ArrayBuffer, originalUri = uri): ShakaResponse {
  return { uri, originalUri, data, headers: {}, status: 200 };
}

describe("attachShakaCacheFilter (member-backed)", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;
  let engine: ReturnType<typeof makeMockEngine>;
  let player: ShakaPlayer;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = new MediaCache({ storage, request: vi.fn() });
    engine = makeMockEngine();
    player = makeMockPlayer(engine);
  });

  function members(c: MediaCache = cache) {
    return c.composite(PARENT).members();
  }
  async function startStream(body = "#EXTM3U"): Promise<void> {
    await engine.fireResponse(0, res(MANIFEST_URL, new TextEncoder().encode(body).buffer as ArrayBuffer));
  }

  it("registers request and response filters", () => {
    attachShakaCacheFilter(player, cache);
    expect(engine.requestFilters).toHaveLength(1);
    expect(engine.responseFilters).toHaveLength(1);
  });

  it("detach removes filters", () => {
    const detach = attachShakaCacheFilter(player, cache);
    detach();
    expect(engine.requestFilters).toHaveLength(0);
    expect(engine.responseFilters).toHaveLength(0);
  });

  it("throws if player has no NetworkingEngine", () => {
    const deadPlayer: ShakaPlayer = { getNetworkingEngine: () => null };
    expect(() => attachShakaCacheFilter(deadPlayer, cache)).toThrow("no NetworkingEngine");
  });

  it("stores the manifest as 'manifest' and segments as members under one parent", async () => {
    attachShakaCacheFilter(player, cache);
    await startStream();

    const segUrl = "https://cdn.example.com/seg_1.m4s";
    const data = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;

    const request = req(segUrl);
    await engine.fireRequest(0, request);
    expect(request.uris[0]).toBe(segUrl); // miss → unchanged

    await engine.fireResponse(0, res(segUrl, data));

    const ids = (await members().list()).map((m) => m.id);
    expect(ids).toContain("manifest");
    expect(ids).toContain(segUrl);
    expect(new Uint8Array((await members().read(segUrl))!)).toEqual(new Uint8Array(data));
  });

  it("serves from cache via blob URL on a hit", async () => {
    attachShakaCacheFilter(player, cache);
    await startStream();
    const segUrl = "https://cdn.example.com/seg_2.m4s";
    await engine.fireResponse(0, res(segUrl, new Uint8Array([10, 20]).buffer as ArrayBuffer));

    const request = req(segUrl);
    await engine.fireRequest(0, request);
    expect(request.uris[0].startsWith("blob:")).toBe(true);
  });

  it("response filter restores URI and sets fromCache for blob hits", async () => {
    attachShakaCacheFilter(player, cache);
    await startStream();
    const segUrl = "https://cdn.example.com/seg_3.m4s";
    await engine.fireResponse(0, res(segUrl, new Uint8Array([1]).buffer as ArrayBuffer));

    const request = req(segUrl);
    await engine.fireRequest(0, request);
    const blobUrl = request.uris[0];

    const response: ShakaResponse = { uri: blobUrl, originalUri: segUrl, data: new Uint8Array([1]).buffer as ArrayBuffer, headers: {} };
    await engine.fireResponse(0, response);
    expect(response.uri).toBe(segUrl);
    expect(response.fromCache).toBe(true);
  });

  it("respects shouldCache filter", async () => {
    attachShakaCacheFilter(player, cache, { shouldCache: (url) => !url.endsWith(".m3u8") });
    await startStream();
    // Manifest filtered out → no parent → nothing cached.
    expect(cache.getEntrySync(PARENT)).toBeNull();
  });

  it("skips empty URIs gracefully", async () => {
    attachShakaCacheFilter(player, cache);
    const request: ShakaRequest = { uris: [], method: "GET", headers: {}, body: null };
    await engine.fireRequest(0, request);
    expect(request.uris).toHaveLength(0);
  });

  it("skips caching empty responses", async () => {
    attachShakaCacheFilter(player, cache);
    await startStream();
    await engine.fireResponse(0, { uri: "https://cdn.example.com/empty", originalUri: "https://cdn.example.com/empty", data: new ArrayBuffer(0), headers: {} });
    const ids = (await members().list()).map((m) => m.id);
    expect(ids).not.toContain("https://cdn.example.com/empty");
  });

  // ─── Strategy ───────────────────────────────────────────────

  it("network-only neither reads nor writes members", async () => {
    attachShakaCacheFilter(player, cache, { strategy: "network-only" });
    await startStream();

    const segUrl = "https://cdn.example.com/seg_no.m4s";
    await engine.fireResponse(0, res(segUrl, new Uint8Array([2, 3]).buffer as ArrayBuffer));
    expect(await members().has(segUrl)).toBe(false);

    await members().write(segUrl, new Uint8Array([2, 3]).buffer as ArrayBuffer);
    const request = req(segUrl);
    await engine.fireRequest(0, request);
    expect(request.uris[0]).toBe(segUrl); // no blob rewrite
  });

  it("cache-only serves from cache but skips writes", async () => {
    await members().write("manifest", new TextEncoder().encode("#EXTM3U").buffer as ArrayBuffer);
    const segUrl = "https://cdn.example.com/seg_co.m4s";
    await members().write(segUrl, new Uint8Array([10, 20]).buffer as ArrayBuffer);

    attachShakaCacheFilter(player, cache, { strategy: "cache-only" });
    await engine.fireRequest(0, req(MANIFEST_URL)); // note manifest → parent

    const request = req(segUrl);
    await engine.fireRequest(0, request);
    expect(request.uris[0].startsWith("blob:")).toBe(true);

    await engine.fireResponse(0, res("https://cdn.example.com/new_seg.m4s", new Uint8Array([1]).buffer as ArrayBuffer));
    expect(await members().has("https://cdn.example.com/new_seg.m4s")).toBe(false);
  });

  it("inherits the strategy from cache", async () => {
    const c2 = new MediaCache({ storage: new MemoryStorageAdapter(), request: vi.fn(), strategy: "network-only" });
    const engine2 = makeMockEngine();
    attachShakaCacheFilter(makeMockPlayer(engine2), c2);
    await engine2.fireResponse(0, res(MANIFEST_URL, new TextEncoder().encode("#EXTM3U").buffer as ArrayBuffer));

    const segUrl = "https://cdn.example.com/seg_ds.m4s";
    await c2.composite(PARENT).members().write(segUrl, new Uint8Array([1]).buffer as ArrayBuffer);
    const request = req(segUrl);
    await engine2.fireRequest(0, request);
    expect(request.uris[0]).toBe(segUrl); // network-only → no blob
  });

  // ─── Signed URLs ────────────────────────────────────────────

  it("signs the outgoing request URI on a miss and caches under the stable URI", async () => {
    const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=ITEM` }));
    attachShakaCacheFilter(player, cache, { cacheOptions: { resolveSignedUrl: resolver } });
    await startStream();

    const segUrl = "https://cdn.example.com/seg_signed.m4s";
    const request = req(segUrl);
    await engine.fireRequest(0, request);
    expect(resolver).toHaveBeenCalledWith(segUrl);
    expect(request.uris[0]).toBe(`${segUrl}?sig=ITEM`);

    // Shaka fetches & reports the signed URI; we restore + cache the stable id.
    const response = res(`${segUrl}?sig=ITEM`, new Uint8Array([7, 8, 9]).buffer as ArrayBuffer);
    await engine.fireResponse(0, response);
    expect(response.uri).toBe(segUrl);
    expect(await members().has(segUrl)).toBe(true);
  });

  it("inherits the cache-level resolver for signing", async () => {
    const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=CACHE` }));
    const c2 = new MediaCache({ storage: new MemoryStorageAdapter(), request: vi.fn(), resolveSignedUrl: resolver });
    const engine2 = makeMockEngine();
    attachShakaCacheFilter(makeMockPlayer(engine2), c2);
    await engine2.fireResponse(0, res(MANIFEST_URL, new TextEncoder().encode("#EXTM3U").buffer as ArrayBuffer));

    const segUrl = "https://cdn.example.com/seg_cache_sig.m4s";
    const request = req(segUrl);
    await engine2.fireRequest(0, request);
    expect(resolver).toHaveBeenCalledWith(segUrl);
    expect(request.uris[0]).toBe(`${segUrl}?sig=CACHE`);
  });
});
