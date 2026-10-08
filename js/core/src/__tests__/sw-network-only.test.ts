import { describe, it, expect, vi, beforeEach } from "vitest";

// Minimal SW globals so the handler can be created and run in Node.
Object.assign(globalThis, {
  self: { addEventListener: () => {}, clients: { claim: vi.fn() } },
  caches: { open: vi.fn(async () => ({ match: vi.fn(async () => null) })) },
});
const networkFetch = vi.fn<typeof fetch>(async () => new Response("network", { status: 206 }));
vi.stubGlobal("fetch", networkFetch);

const { createMediaCacheSWHandler, parseInstanceTag } = await import("../sw/handler.js");
const { MemoryStorageAdapter } = await import("../storage/memory-storage.js");
const { RangeStore } = await import("../range-store.js");
const { buildStreamSrc, tagNetworkOnly } = await import("../stream-tags.js");

const URL_ = "https://cdn.example.com/clip.mp4";

function fetchEvent(url: string, headers: Record<string, string> = {}) {
  const out: { event: unknown; response: Promise<Response> | null } = { event: null, response: null };
  out.event = {
    request: new Request(url, { method: "GET", headers }),
    clientId: "",
    respondWith(p: Promise<Response>) {
      out.response = p;
    },
    waitUntil() {},
  };
  return out;
}

function requestedUrl(call: Parameters<typeof fetch>): string {
  const [input] = call;
  return typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
}

describe("parseInstanceTag reads the network-only tag", () => {
  it("strips it and reports the resolver scope", () => {
    expect(parseInstanceTag(tagNetworkOnly(URL_))).toEqual({
      instanceName: null,
      cacheKey: null,
      cleanUrl: URL_,
      networkOnly: {},
    });
    const signed = parseInstanceTag(tagNetworkOnly(buildStreamSrc(null, "movie-1", true), "item"));
    expect(signed.cacheKey).toBe("movie-1");
    expect(signed.networkOnly).toEqual({ resolverScope: "item" });
  });

  it("is null on an untagged URL", () => {
    expect(parseInstanceTag(`${URL_}?w=1`).networkOnly).toBeNull();
  });
});

describe("SW under network-only", () => {
  let storage: InstanceType<typeof MemoryStorageAdapter>;

  beforeEach(async () => {
    networkFetch.mockClear();
    storage = new MemoryStorageAdapter();
    const store = new RangeStore(storage);
    await store.writeRange(URL_, 0, new Uint8Array(100).buffer);
    await store.setMeta(URL_, { totalSize: 100, contentType: "video/mp4" });
  });

  function handler(extra: Record<string, unknown> = {}) {
    return createMediaCacheSWHandler({
      rangeStorage: { adapter: () => storage, urlPatterns: [/cdn\.example\.com/], ...extra },
    });
  }

  it("passes a tagged request to the network even when the key is cached", async () => {
    const fe = fetchEvent(tagNetworkOnly(URL_), { Range: "bytes=0-49" });
    handler()(fe.event as FetchEvent);

    await fe.response!;
    expect(networkFetch).toHaveBeenCalledTimes(1);
    const [call] = networkFetch.mock.calls;
    expect(requestedUrl(call)).toBe(URL_);
    expect((call[0] as Request).headers.get("Range")).toBe("bytes=0-49");
  });

  it("still serves an untagged request from the cache", async () => {
    const fe = fetchEvent(URL_, { Range: "bytes=0-49" });
    handler()(fe.event as FetchEvent);

    expect((await fe.response!).status).toBe(206);
    expect(networkFetch).not.toHaveBeenCalled();
  });

  it("resolves a URL-less src's signed URL without persisting it", async () => {
    const resolveSignedUrl = vi.fn(async () => ({ url: "https://cdn.example.com/signed.mp4?sig=abc" }));
    const src = tagNetworkOnly(buildStreamSrc(null, "movie-1", true), "cache");
    const fe = fetchEvent(`https://app.example.com${src}`, { Range: "bytes=10-19" });
    handler({ resolveSignedUrl })(fe.event as FetchEvent);

    await fe.response!;
    expect(resolveSignedUrl).toHaveBeenCalledWith("movie-1");
    const [call] = networkFetch.mock.calls;
    expect(requestedUrl(call)).toBe("https://cdn.example.com/signed.mp4?sig=abc");
    expect((call[1] as RequestInit).headers).toEqual({ Range: "bytes=10-19" });
    expect((await storage.listCacheKeys()).some((k) => k.includes("movie-1"))).toBe(false);
  });
});
