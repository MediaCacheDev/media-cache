/**
 * The default fetcher keeps requests out of the runtime's own HTTP cache
 * (`cache: "no-store"`), except under React Native, whose fetch polyfill turns
 * `no-store` into a `_=<timestamp>` query parameter.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

const URL_A = "https://example.com/a.bin";

function stubFetch() {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("abc"));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("default fetcher cache mode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends cache: no-store so the runtime's HTTP cache neither answers nor stores", async () => {
    const fetchMock = stubFetch();
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });

    await cache.get(URL_A);

    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.cache).toBe("no-store");
    }
  });

  it("sends cache: no-store for network-only gets", async () => {
    const fetchMock = stubFetch();
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });

    await cache.get(URL_A, { strategy: "network-only" });

    expect(fetchMock.mock.calls[0][1]?.cache).toBe("no-store");
  });

  it("leaves the cache mode alone under React Native, whose polyfill rewrites the URL", async () => {
    vi.stubGlobal("navigator", { product: "ReactNative" });
    const fetchMock = stubFetch();
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });

    await cache.get(URL_A);

    expect(fetchMock.mock.calls[0][0]).toBe(URL_A);
    expect(fetchMock.mock.calls[0][1]?.cache).toBeUndefined();
  });

  it("does not touch a custom request function", async () => {
    const request = vi.fn(async (_url: string, _init?: RequestInit) => new Response("abc"));
    const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request });

    await cache.get(URL_A);

    expect(request.mock.calls[0][1]?.cache).toBeUndefined();
  });
});
