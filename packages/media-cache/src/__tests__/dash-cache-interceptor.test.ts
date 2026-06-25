import { describe, it, expect, vi, beforeEach } from "vitest";
import { attachDashCacheInterceptor } from "../dash/dash-cache-interceptor.js";
import type { DashMediaPlayer, DashRequest, DashResponse } from "../dash/dash-cache-interceptor.js";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { normalizeUrl } from "../cache-key.js";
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

const MPD_URL = "https://cdn.example.com/stream.mpd";
const PARENT = normalizeUrl(MPD_URL, true);

function members(cache: MediaCache) {
  return cache.composite(PARENT).members();
}

/** Register the MPD (master) so a parent key exists, like a real play start. */
async function startStream(
  player: ReturnType<typeof makeMockPlayer>,
  body = "<MPD></MPD>",
): Promise<void> {
  await player.fireResponse({ url: MPD_URL, status: 200, data: body });
}

describe("attachDashCacheInterceptor (member-backed)", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;
  let player: ReturnType<typeof makeMockPlayer>;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = createMediaCache({ storage, request: vi.fn() });
    player = makeMockPlayer();
  });

  it("registers request and response interceptors", () => {
    attachDashCacheInterceptor(player, cache);
    expect(player.requestInterceptors).toHaveLength(1);
    expect(player.responseInterceptors).toHaveLength(1);
  });

  it("detach removes interceptors", () => {
    const detach = attachDashCacheInterceptor(player, cache);
    detach();
    expect(player.requestInterceptors).toHaveLength(0);
    expect(player.responseInterceptors).toHaveLength(0);
  });

  it("stores the MPD as the 'manifest' member and segments under one parent", async () => {
    attachDashCacheInterceptor(player, cache);
    await startStream(player);

    const segUrl = "https://cdn.example.com/segment_1.m4s";
    const segData = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;
    await player.fireResponse({ url: segUrl, status: 200, data: segData });

    const ids = (await members(cache).list()).map((m) => m.id);
    expect(ids).toContain("manifest");
    expect(ids).toContain(segUrl);

    const stored = await members(cache).read(segUrl);
    expect(new Uint8Array(stored!)).toEqual(new Uint8Array(segData));
    // No separate top-level entry for the segment URL.
    expect(cache.getEntrySync(segUrl)).toBeNull();
  });

  it("serves a cached segment via a blob URL on a later request", async () => {
    attachDashCacheInterceptor(player, cache);
    await startStream(player);

    const segUrl = "https://cdn.example.com/segment_2.m4s";
    await player.fireResponse({ url: segUrl, status: 200, data: new Uint8Array([10, 20, 30]).buffer as ArrayBuffer });

    const req = await player.fireRequest({ url: segUrl });
    expect(req.url.startsWith("blob:")).toBe(true);
  });

  it("response interceptor restores the original URL for blob responses", async () => {
    attachDashCacheInterceptor(player, cache);
    await startStream(player);

    const segUrl = "https://cdn.example.com/segment_3.m4s";
    await player.fireResponse({ url: segUrl, status: 200, data: new Uint8Array([1]).buffer as ArrayBuffer });

    const req = await player.fireRequest({ url: segUrl });
    const blobUrl = req.url;
    expect(blobUrl.startsWith("blob:")).toBe(true);

    const res = await player.fireResponse({ url: blobUrl, status: 200, data: new Uint8Array([1]).buffer as ArrayBuffer });
    expect(res.url).toBe(segUrl);
  });

  it("caches text (MPD) responses as the manifest member", async () => {
    attachDashCacheInterceptor(player, cache);
    await startStream(player, "<MPD>hello</MPD>");

    const stored = await members(cache).read("manifest");
    expect(new TextDecoder().decode(stored!)).toBe("<MPD>hello</MPD>");
  });

  it("respects shouldCache filter", async () => {
    attachDashCacheInterceptor(player, cache, { shouldCache: (url) => !url.endsWith(".mpd") });
    // MPD is filtered out → no parent established, nothing cached.
    await startStream(player);
    expect(cache.getEntrySync(PARENT)).toBeNull();
  });

  it("skips caching when a response has no data", async () => {
    attachDashCacheInterceptor(player, cache);
    await startStream(player);
    await player.fireResponse({ url: "https://cdn.example.com/empty", status: 200 });
    const ids = (await members(cache).list()).map((m) => m.id);
    expect(ids).not.toContain("https://cdn.example.com/empty");
  });

  it("honours a custom classifyRequest for parent detection", async () => {
    const p = makeMockPlayer();
    attachDashCacheInterceptor(p, cache, {
      classifyRequest: (url) => (url.includes("playlist") ? "manifest" : "segment"),
    });
    const playlistUrl = "https://cdn.example.com/playlist";
    await p.fireResponse({ url: playlistUrl, status: 200, data: "<MPD/>" });

    const pk = normalizeUrl(playlistUrl, true);
    const ids = (await cache.composite(pk).members().list()).map((m) => m.id);
    expect(ids).toContain("manifest");
  });

  // ─── Strategy ───────────────────────────────────────────────

  it("network-only skips cache reads but still writes members", async () => {
    attachDashCacheInterceptor(player, cache, { strategy: "network-only" });
    await startStream(player);

    const segUrl = "https://cdn.example.com/seg_no.m4s";
    await player.fireResponse({ url: segUrl, status: 200, data: new Uint8Array([4, 5, 6]).buffer as ArrayBuffer });
    expect(await members(cache).has(segUrl)).toBe(true);

    // ...but the request filter never rewrites to a blob.
    const req = await player.fireRequest({ url: segUrl });
    expect(req.url).toBe(segUrl);
  });

  it("cache-only serves from cache but skips writes", async () => {
    // Pre-populate members directly (cache-only never writes).
    await members(cache).write("manifest", new TextEncoder().encode("<MPD/>").buffer as ArrayBuffer);
    const segUrl = "https://cdn.example.com/seg_co.m4s";
    await members(cache).write(segUrl, new Uint8Array([10, 20]).buffer as ArrayBuffer);

    attachDashCacheInterceptor(player, cache, { strategy: "cache-only" });
    await player.fireRequest({ url: MPD_URL }); // note the manifest → set parent

    const req = await player.fireRequest({ url: segUrl });
    expect(req.url.startsWith("blob:")).toBe(true);

    await player.fireResponse({ url: "https://cdn.example.com/other.m4s", status: 200, data: new Uint8Array([1]).buffer as ArrayBuffer });
    expect(await members(cache).has("https://cdn.example.com/other.m4s")).toBe(false);
  });

  it("inherits defaultStrategy from the cache", async () => {
    const c2 = createMediaCache({ storage: new MemoryStorageAdapter(), request: vi.fn(), defaultStrategy: "network-only" });
    const p2 = makeMockPlayer();
    attachDashCacheInterceptor(p2, c2);
    await p2.fireResponse({ url: MPD_URL, status: 200, data: "<MPD/>" });

    const segUrl = "https://cdn.example.com/seg_ds.m4s";
    await c2.composite(PARENT).members().write(segUrl, new Uint8Array([1]).buffer as ArrayBuffer);
    const req = await p2.fireRequest({ url: segUrl });
    expect(req.url).toBe(segUrl); // network-only → no blob rewrite
  });

  // ─── Signed URLs ────────────────────────────────────────────

  it("signs the outgoing request URL on a miss and caches under the stable URL", async () => {
    const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=ITEM` }));
    attachDashCacheInterceptor(player, cache, { cacheOptions: { resolveSignedUrl: resolver } });
    await startStream(player);

    const segUrl = "https://cdn.example.com/seg_signed.m4s";
    const req = await player.fireRequest({ url: segUrl });
    expect(resolver).toHaveBeenCalledWith(segUrl);
    expect(req.url).toBe(`${segUrl}?sig=ITEM`);

    // Player fetches & reports the signed URL; we restore + cache the stable id.
    const res = await player.fireResponse({
      url: `${segUrl}?sig=ITEM`,
      status: 200,
      data: new Uint8Array([7, 8, 9]).buffer as ArrayBuffer,
    });
    expect(res.url).toBe(segUrl);
    expect(await members(cache).has(segUrl)).toBe(true);
  });

  it("inherits the cache-level resolver for signing", async () => {
    const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=CACHE` }));
    const c2 = createMediaCache({ storage: new MemoryStorageAdapter(), request: vi.fn(), resolveSignedUrl: resolver });
    const p2 = makeMockPlayer();
    attachDashCacheInterceptor(p2, c2);
    await p2.fireResponse({ url: MPD_URL, status: 200, data: "<MPD/>" });

    const segUrl = "https://cdn.example.com/seg_cache_sig.m4s";
    const req = await p2.fireRequest({ url: segUrl });
    expect(resolver).toHaveBeenCalledWith(segUrl);
    expect(req.url).toBe(`${segUrl}?sig=CACHE`);
  });
});
