import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHlsCacheLoader } from "../hls/hls-cache-loader.js";
import type { HlsLoaderContext, HlsLoaderCallbacks, HlsLoaderConfig, HlsLoaderStats } from "../hls/hls-cache-loader.js";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { MemoryIndexAdapter } from "../index-storage.js";
import { normalizeUrl } from "../cache-key.js";

/** Records calls and serves `body:<url>`, honouring Range with a 206. */
function hlsFetcher() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.includes("fail")) return new Response("err", { status: 500 });
    const body = new TextEncoder().encode(`body:${url}`);
    const range = new Headers(init?.headers).get("Range");
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/)!;
      const start = parseInt(m[1], 10);
      const end = m[2] ? parseInt(m[2], 10) : body.byteLength - 1;
      const slice = body.slice(start, end + 1);
      return new Response(slice as unknown as BodyInit, {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end}/${body.byteLength}`, "Content-Type": "video/mp4" },
      });
    }
    return new Response(body as unknown as BodyInit, {
      status: 200,
      headers: { "Content-Type": "application/octet-stream" },
    });
  });
  return Object.assign(fn, { calls });
}

function makeCallbacks(): HlsLoaderCallbacks & { successCalls: Array<{ data: unknown; stats: HlsLoaderStats }>; errorCalls: Array<{ error: { code: number; text: string } }> } {
  const successCalls: Array<{ data: unknown; stats: HlsLoaderStats }> = [];
  const errorCalls: Array<{ error: { code: number; text: string } }> = [];
  return {
    successCalls,
    errorCalls,
    onSuccess(response, stats) { successCalls.push({ data: response.data, stats }); },
    onError(error) { errorCalls.push({ error }); },
  };
}

const DEFAULT_LOADER_CONFIG: HlsLoaderConfig = {
  maxRetry: 3,
  retryDelay: 1000,
  maxRetryDelay: 8000,
  timeout: 10000,
};

const MASTER = "https://cdn.example.com/stream.m3u8";
const PARENT = normalizeUrl(MASTER, true);

describe("createHlsCacheLoader (member-backed)", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof hlsFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = hlsFetcher();
    cache = new MediaCache({ storage, request: fetcher });
  });

  async function load(Loader: new () => { load: (...a: any[]) => void }, context: HlsLoaderContext) {
    const loader = new Loader();
    const cb = makeCallbacks();
    loader.load(context, DEFAULT_LOADER_CONFIG, cb);
    await new Promise((r) => setTimeout(r, 30));
    return { loader, cb };
  }

  it("returns a class with load, abort, and destroy methods", () => {
    const Loader = createHlsCacheLoader({ cache });
    const instance = new Loader();
    expect(typeof instance.load).toBe("function");
    expect(typeof instance.abort).toBe("function");
    expect(typeof instance.destroy).toBe("function");
  });

  it("calls onSuccess with text for the manifest and stores it as 'manifest'", async () => {
    const Loader = createHlsCacheLoader({ cache });
    const { cb } = await load(Loader, { url: MASTER, responseType: "text", type: "manifest" });

    expect(cb.successCalls).toHaveLength(1);
    expect(typeof cb.successCalls[0].data).toBe("string");
    expect(cb.successCalls[0].data).toBe(`body:${MASTER}`);

    const ids = (await cache.composite(PARENT).members().list()).map((m) => m.id);
    expect(ids).toContain("manifest");
  });

  it("calls onSuccess with ArrayBuffer for a segment, stored under the parent", async () => {
    const Loader = createHlsCacheLoader({ cache });
    await load(Loader, { url: MASTER, responseType: "text", type: "manifest" });

    const segUrl = "https://cdn.example.com/seg0.ts";
    const { cb } = await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

    expect(cb.successCalls).toHaveLength(1);
    expect(cb.successCalls[0].data).toBeInstanceOf(ArrayBuffer);
    expect(await cache.composite(PARENT).members().has(segUrl)).toBe(true);
  });

  it("network-only plays segments without storing them", async () => {
    const Loader = createHlsCacheLoader({ cache, strategy: "network-only" });
    await load(Loader, { url: MASTER, responseType: "text", type: "manifest" });

    const segUrl = "https://cdn.example.com/seg-no-store.ts";
    const { cb } = await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

    expect(cb.successCalls).toHaveLength(1);
    expect(await cache.composite(PARENT).members().list()).toEqual([]);
  });

  it("serves a cached segment without a second network fetch", async () => {
    const Loader = createHlsCacheLoader({ cache });
    await load(Loader, { url: MASTER, responseType: "text", type: "manifest" });
    const segUrl = "https://cdn.example.com/seg1.ts";
    await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
    const firstCount = fetcher.calls.filter((c) => c.url === segUrl).length;

    await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
    const secondCount = fetcher.calls.filter((c) => c.url === segUrl).length;

    expect(firstCount).toBe(1);
    expect(secondCount).toBe(1); // served from the member, no refetch
  });

  it("calls onError when the network fetch fails", async () => {
    const Loader = createHlsCacheLoader({ cache });
    const { cb } = await load(Loader, {
      url: "https://cdn.example.com/fail.ts",
      responseType: "arraybuffer",
      type: "fragment",
    });
    expect(cb.errorCalls).toHaveLength(1);
  });

  it("sends a Range header for byte-range requests", async () => {
    const Loader = createHlsCacheLoader({ cache });
    await load(Loader, {
      url: "https://cdn.example.com/seg.ts",
      responseType: "arraybuffer",
      type: "fragment",
      fromBytes: 100,
      toBytes: 500,
    });
    const call = fetcher.calls.find((c) => new Headers(c.init?.headers).get("Range"));
    expect(new Headers(call!.init?.headers).get("Range")).toBe("bytes=100-499");
  });

  it("abort prevents callbacks from firing", async () => {
    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const cb = makeCallbacks();
    loader.load(
      { url: "https://cdn.example.com/seg.ts", responseType: "arraybuffer", type: "fragment" },
      DEFAULT_LOADER_CONFIG,
      cb,
    );
    loader.abort();
    await new Promise((r) => setTimeout(r, 30));
    expect(cb.successCalls).toHaveLength(0);
    expect(cb.errorCalls).toHaveLength(0);
  });

  it("populates stats with loaded bytes and timing", async () => {
    const Loader = createHlsCacheLoader({ cache });
    const { cb } = await load(Loader, { url: "https://cdn.example.com/seg.ts", responseType: "arraybuffer", type: "fragment" });
    const stats = cb.successCalls[0].stats;
    const expected = new TextEncoder().encode("body:https://cdn.example.com/seg.ts").byteLength;
    expect(stats.loaded).toBe(expected);
    expect(stats.total).toBe(expected);
    expect(stats.loading.start).toBeGreaterThan(0);
    expect(stats.loading.end).toBeGreaterThanOrEqual(stats.loading.start);
  });

  it("cache-only errors on an uncached segment without a network fetch", async () => {
    const Loader = createHlsCacheLoader({ cache, strategy: "cache-only" });
    await load(Loader, { url: MASTER, responseType: "text", type: "manifest" }).catch(() => {});
    const before = fetcher.calls.length;
    const { cb } = await load(Loader, { url: "https://cdn.example.com/segX.ts", responseType: "arraybuffer", type: "fragment" });
    expect(cb.errorCalls).toHaveLength(1);
    expect(fetcher.calls.length).toBe(before); // no network
  });

  describe("signed URLs", () => {
    it("signs the fetch URL via an item-level resolver but caches under the stable id", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=ITEM` }));
      const Loader = createHlsCacheLoader({ cache, cacheOptions: { resolveSignedUrl: resolver } });
      await load(Loader, { url: MASTER, responseType: "text", type: "manifest" });
      const segUrl = "https://cdn.example.com/seg-signed.ts";
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      expect(resolver).toHaveBeenCalledWith(segUrl);
      expect(fetcher.calls.some((c) => c.url === `${segUrl}?sig=ITEM`)).toBe(true);
      // Member id stays the stable (unsigned) URL so cache identity survives re-signing.
      expect(await cache.composite(PARENT).members().has(segUrl)).toBe(true);
    });

    it("inherits the cache-level resolver when the adapter sets none", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=CACHE` }));
      cache.destroy(); // re-open: one live cache per name+storage
      cache = new MediaCache({ storage, request: fetcher, resolveSignedUrl: resolver });
      const Loader = createHlsCacheLoader({ cache });
      const segUrl = "https://cdn.example.com/seg-cache-signed.ts";
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      expect(resolver).toHaveBeenCalledWith(segUrl);
      expect(fetcher.calls.some((c) => c.url === `${segUrl}?sig=CACHE`)).toBe(true);
    });

    it("item-level resolver overrides the cache-level one", async () => {
      const cacheResolver = vi.fn(async (u: string) => ({ url: `${u}?sig=CACHE` }));
      const itemResolver = vi.fn(async (u: string) => ({ url: `${u}?sig=ITEM` }));
      cache.destroy(); // re-open: one live cache per name+storage
      cache = new MediaCache({ storage, request: fetcher, resolveSignedUrl: cacheResolver });
      const Loader = createHlsCacheLoader({ cache, cacheOptions: { resolveSignedUrl: itemResolver } });
      const segUrl = "https://cdn.example.com/seg-override.ts";
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      expect(itemResolver).toHaveBeenCalledWith(segUrl);
      expect(cacheResolver).not.toHaveBeenCalled();
      expect(fetcher.calls.some((c) => c.url === `${segUrl}?sig=ITEM`)).toBe(true);
    });

    it("reuses a cached signature across fetches of the same URL until expiry", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=X`, expiresAt: Date.now() + 3_600_000 }));
      // network-only always fetches (never reads cache) so the same URL is
      // fetched twice and the second reuses the cached signature.
      const Loader = createHlsCacheLoader({ cache, strategy: "network-only", cacheOptions: { resolveSignedUrl: resolver } });
      const segUrl = "https://cdn.example.com/live.ts";
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it("re-resolves once the cached signature has expired", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=X`, expiresAt: Date.now() - 1000 }));
      const Loader = createHlsCacheLoader({ cache, strategy: "network-only", cacheOptions: { resolveSignedUrl: resolver } });
      const segUrl = "https://cdn.example.com/live2.ts";
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
      await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it("re-resolves and retries once on a 403 (signature expired mid-playback)", async () => {
      let token = "OLD";
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=${token}` }));
      const f = vi.fn(async (url: string) => {
        if (url.includes("sig=OLD")) {
          token = "NEW"; // origin rejected the stale signature; next resolve is fresh
          return new Response("denied", { status: 403 });
        }
        return new Response(new TextEncoder().encode(`body:${url}`) as unknown as BodyInit, { status: 200 });
      });
      cache.destroy(); // fixture unused here; one live cache per name+storage
      const c = new MediaCache({ storage, request: f as unknown as typeof fetcher });
      const Loader = createHlsCacheLoader({ cache: c, cacheOptions: { resolveSignedUrl: resolver } });
      const segUrl = "https://cdn.example.com/seg-403.ts";
      const { cb } = await load(Loader, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      expect(cb.errorCalls).toHaveLength(0);
      expect(cb.successCalls).toHaveLength(1);
      expect(resolver).toHaveBeenCalledTimes(2); // initial + re-resolve after the 403
      expect(f.mock.calls.some(([u]) => String(u).includes("sig=NEW"))).toBe(true);
    });

    it("surfaces an error if the re-resolved URL also fails auth", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=BAD` }));
      const f = vi.fn(async () => new Response("denied", { status: 403 }));
      cache.destroy(); // fixture unused here; one live cache per name+storage
      const c = new MediaCache({ storage, request: f as unknown as typeof fetcher });
      const Loader = createHlsCacheLoader({ cache: c, cacheOptions: { resolveSignedUrl: resolver } });
      const { cb } = await load(Loader, { url: "https://cdn.example.com/seg-bad.ts", responseType: "arraybuffer", type: "fragment" });

      expect(cb.errorCalls).toHaveLength(1);
      expect(resolver).toHaveBeenCalledTimes(2); // one retry, then give up
    });

    it("persists signatures so a restart (new cache, same storage) reuses a valid one", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=X`, expiresAt: Date.now() + 3_600_000 }));
      const segUrl = "https://cdn.example.com/persist.ts";

      // Session 1: network-only fetch signs + persists to index storage.
      cache.destroy(); // fixture unused here; one live cache per name+storage
      const c1 = new MediaCache({ storage, request: fetcher, resolveSignedUrl: resolver });
      const L1 = createHlsCacheLoader({ cache: c1, strategy: "network-only" });
      await load(L1, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
      expect(resolver).toHaveBeenCalledTimes(1);

      // Session 2: a fresh cache over the SAME storage hydrates the signature.
      c1.destroy(); // restart: re-open the same logical cache (same name+storage)
      const c2 = new MediaCache({ storage, request: fetcher, resolveSignedUrl: resolver });
      const L2 = createHlsCacheLoader({ cache: c2, strategy: "network-only" });
      await load(L2, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
      expect(resolver).toHaveBeenCalledTimes(1); // reused the persisted signature
    });

    it("re-resolves after restart when the persisted signature has expired", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=X`, expiresAt: Date.now() - 1000 }));
      const segUrl = "https://cdn.example.com/persist-exp.ts";

      cache.destroy(); // fixture unused here; one live cache per name+storage
      const c1 = new MediaCache({ storage, request: fetcher, resolveSignedUrl: resolver });
      const L1 = createHlsCacheLoader({ cache: c1, strategy: "network-only" });
      await load(L1, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      c1.destroy(); // restart: re-open the same logical cache (same name+storage)
      const c2 = new MediaCache({ storage, request: fetcher, resolveSignedUrl: resolver });
      const L2 = createHlsCacheLoader({ cache: c2, strategy: "network-only" });
      await load(L2, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
      expect(resolver).toHaveBeenCalledTimes(2); // expired on disk → re-resolved
    });

    it("persists to a separate indexStorage when one is configured", async () => {
      const resolver = vi.fn(async (u: string) => ({ url: `${u}?sig=X`, expiresAt: Date.now() + 3_600_000 }));
      const indexStorage = new MemoryIndexAdapter();
      const segUrl = "https://cdn.example.com/persist-idx.ts";

      cache.destroy(); // fixture unused here; one live cache per name+storage
      const c1 = new MediaCache({ storage, indexStorage, request: fetcher, resolveSignedUrl: resolver });
      const L1 = createHlsCacheLoader({ cache: c1, strategy: "network-only" });
      await load(L1, { url: segUrl, responseType: "arraybuffer", type: "fragment" });

      // The signature lives in the index storage, not the (fresh) file storage.
      const sidecar = await indexStorage.getBlob(`mediacache::${normalizeUrl(segUrl, true)}:signed-urls`);
      expect(sidecar).toContain("sig=X");

      // A restart that keeps the index storage but swaps file storage still reuses it.
      const c2 = new MediaCache({ storage: new MemoryStorageAdapter(), indexStorage, request: fetcher, resolveSignedUrl: resolver });
      const L2 = createHlsCacheLoader({ cache: c2, strategy: "network-only" });
      await load(L2, { url: segUrl, responseType: "arraybuffer", type: "fragment" });
      expect(resolver).toHaveBeenCalledTimes(1);
    });
  });
});
