import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Phase 1.7 - the Service Worker serves `206 Partial Content` directly from
 * bytes written by the composite primitive (the same RangeStore that
 * `cache.get(url, { range })` and `cache.composite(key).writeChunk()` populate).
 * A range fully covered by cached bytes is served with no network round-trip.
 */

// Minimal SW globals so the handler can be created and run in Node.
const swListeners: Record<string, Function[]> = {};
Object.assign(globalThis, {
  self: {
    addEventListener: (type: string, fn: Function) => {
      (swListeners[type] ??= []).push(fn);
    },
    clients: { claim: vi.fn() },
  },
});
const mockCaches = { open: vi.fn(async () => ({ match: vi.fn(async () => null) })) };
Object.assign(globalThis, { caches: mockCaches });
const networkFetch = vi.fn<typeof fetch>(async () => new Response("network", { status: 200 }));
vi.stubGlobal("fetch", networkFetch);

const { createMediaCacheSWHandler } = await import("../sw/handler.js");
const { createMediaCache } = await import("../media-cache.js");
const { MemoryStorageAdapter } = await import("../storage/memory-storage.js");
const { RangeStore } = await import("../range-store.js");

function ramp(len: number, base = 0): ArrayBuffer {
  const a = new Uint8Array(len);
  for (let i = 0; i < len; i++) a[i] = (base + i) & 0xff;
  return a.buffer as ArrayBuffer;
}

function makeFetchEvent(url: string, headers: Record<string, string> = {}) {
  const result: { event: any; responsePromise: Promise<Response> | null } = {
    event: null,
    responsePromise: null,
  };
  result.event = {
    request: new Request(url, { method: "GET", headers }),
    clientId: "",
    respondWith(p: Promise<Response>) { result.responsePromise = p; },
    waitUntil(_p: Promise<any>) {},
  };
  return result;
}

const KEY = "https://cdn.example.com/file.bin";

describe("SW serves 206 from composite-written bytes", () => {
  let storage: InstanceType<typeof MemoryStorageAdapter>;

  beforeEach(async () => {
    networkFetch.mockClear();
    storage = new MemoryStorageAdapter();
    // Populate exactly as get({ range }) / composite.writeChunk would:
    const cache = createMediaCache({ storage, request: networkFetch });
    await cache.composite(KEY).writeChunk(0, ramp(100));
    // The cache (unnamed → `mediacache` namespace) writes bytes under `mediacache::`;
    // the SW reads through its own `resolveKey`, so meta lands at the same key.
    await new RangeStore(storage).setMeta("mediacache::" + KEY, { totalSize: 100, contentType: "video/mp4" });
  });

  function handler() {
    return createMediaCacheSWHandler({
      cacheName: "mc",
      // Map the request URL to the cache's namespaced storage key (the cache is
      // unnamed → `mediacache` namespace). resolveKey is a top-level option.
      resolveKey: (url: string) => "mediacache::" + url,
      rangeStorage: {
        adapter: () => storage,
        urlPatterns: [/cdn\.example\.com/],
      },
    });
  }

  it("serves a covered range as 206 with no network fetch", async () => {
    const fe = makeFetchEvent(KEY, { Range: "bytes=10-49" });
    handler()(fe.event);

    const resp = await fe.responsePromise!;
    expect(resp.status).toBe(206);
    expect(resp.headers.get("Content-Range")).toBe("bytes 10-49/100");
    const body = new Uint8Array(await resp.arrayBuffer());
    expect(Array.from(body)).toEqual(Array.from(new Uint8Array(ramp(100)).slice(10, 50)));
    expect(networkFetch).not.toHaveBeenCalled();
  });

  it("serves the whole file as 200 when no Range header is sent", async () => {
    const fe = makeFetchEvent(KEY);
    handler()(fe.event);

    const resp = await fe.responsePromise!;
    expect(resp.status).toBe(200);
    const body = new Uint8Array(await resp.arrayBuffer());
    expect(body.byteLength).toBe(100);
    expect(networkFetch).not.toHaveBeenCalled();
  });
});
