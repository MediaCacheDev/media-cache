import { describe, it, expect, vi } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { RangeStore } from "../range-store.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { createStreamingSession } from "../video/streaming-cache.js";
import { MemoryRangeStore } from "../video/memory-range-store.js";
import { NETWORK_ONLY_QS_PARAM } from "../stream-tags.js";
import { NetworkOnly } from "../strategy.js";

const URL_ = "https://cdn.example.com/clip.mp4";
const FILE_SIZE = 256 * 1024;

function patterned(size: number): ArrayBuffer {
  const view = new Uint8Array(size);
  for (let i = 0; i < size; i++) view[i] = (i * 7 + 3) & 0xff;
  return view.buffer;
}

function bytes(from: number, to: number, base = 0): ArrayBuffer {
  const view = new Uint8Array(to - from);
  for (let i = 0; i < view.length; i++) view[i] = (base + from + i) & 0xff;
  return view.buffer;
}

/** A Range-honouring origin that records the byte ranges it served. */
function rangeOrigin(data: ArrayBuffer) {
  const ranges: Array<{ start: number; end: number }> = [];
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "Content-Length": String(data.byteLength), "Accept-Ranges": "bytes" },
      });
    }
    const range = new Headers(init?.headers).get("Range");
    const m = range?.match(/bytes=(\d+)-(\d*)/);
    const start = m ? parseInt(m[1], 10) : 0;
    const end = m?.[2] ? Math.min(parseInt(m[2], 10) + 1, data.byteLength) : data.byteLength;
    ranges.push({ start, end });
    const slice = data.slice(start, end);
    return new Response(new Uint8Array(slice) as unknown as BodyInit, {
      status: m ? 206 : 200,
      headers: {
        ...(m ? { "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}` } : {}),
        "Content-Length": String(slice.byteLength),
        "Content-Type": "video/mp4",
      },
    });
  });
  return { fn, ranges };
}

/** Every stored key that belongs to the video, with its bytes. */
async function storedFor(storage: MemoryStorageAdapter, url: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const cacheKey of await storage.listCacheKeys()) {
    if (!cacheKey.includes(url)) continue;
    const data = await storage.read(cacheKey);
    out.set(cacheKey, data ? Array.from(new Uint8Array(data)).join(",") : "");
  }
  return out;
}

describe("MemoryRangeStore", () => {
  it("reads back what was written, the later write winning an overlap", async () => {
    const store = new MemoryRangeStore();
    await store.writeRange("k", 0, bytes(0, 100));
    await store.writeRange("k", 50, bytes(50, 150, 1));

    const read = new Uint8Array((await store.readRange("k", 40, 60))!);
    expect(Array.from(read)).toEqual([
      ...new Uint8Array(bytes(40, 50)),
      ...new Uint8Array(bytes(50, 60, 1)),
    ]);
    expect(await store.readRange("k", 140, 160)).toBeNull();
    expect((await store.getMissing("k", 0, 200))).toEqual([{ fromBytes: 150, toBytes: 200 }]);
  });

  it("drops what lies furthest behind the read position first", async () => {
    const store = new MemoryRangeStore(300);
    await store.writeRange("k", 0, bytes(0, 100));
    await store.writeRange("k", 100, bytes(100, 200));
    await store.writeRange("k", 200, bytes(200, 300));
    await store.readRange("k", 200, 210);

    await store.writeRange("k", 300, bytes(300, 400));

    expect(store.heldBytes).toBe(300);
    expect(await store.readRange("k", 0, 10)).toBeNull();
    expect(await store.readRange("k", 100, 400)).not.toBeNull();
  });

  it("drops what lies furthest ahead when nothing is behind, but never the newest write", async () => {
    const store = new MemoryRangeStore(200);
    await store.writeRange("k", 500, bytes(500, 600));
    await store.writeRange("k", 900, bytes(900, 1000));

    await store.writeRange("k", 0, bytes(0, 100));

    expect(await store.readRange("k", 900, 910)).toBeNull();
    expect(await store.readRange("k", 0, 100)).not.toBeNull();
    expect(await store.readRange("k", 500, 600)).not.toBeNull();
  });
});

describe("network-only streaming session", () => {
  it("fetches into memory and writes nothing through the store it was given", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const onRangeWritten = vi.fn();
    const onMetadataUpdate = vi.fn();
    const session = createStreamingSession(
      URL_,
      URL_,
      new RangeStore(storage),
      fn as never,
      new CacheEventEmitter(),
      { strategy: new NetworkOnly(), onRangeWritten, onMetadataUpdate },
    );

    await session.requestRange(0, 64 * 1024);

    expect(session.totalSize).toBe(FILE_SIZE);
    const read = await session.readRange(1000, 2000);
    expect(new Uint8Array(read!)).toEqual(new Uint8Array(patterned(FILE_SIZE).slice(1000, 2000)));
    expect(await storage.listCacheKeys()).toEqual([]);
    expect(onRangeWritten).not.toHaveBeenCalled();
    expect(onMetadataUpdate).not.toHaveBeenCalled();
  });
});

describe("cache.stream() under network-only", () => {
  it("streams without an entry or a stored byte", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, ranges } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });

    const handle = cache.stream(URL_, { strategy: "network-only", prefetchBytes: 64 * 1024 });
    await handle.ready;
    await handle.prefetched;

    expect(handle.totalSize).toBe(FILE_SIZE);
    expect(ranges.length).toBeGreaterThan(0);
    const buffered = await handle.getBufferedRanges();
    expect(buffered.reduce((n, r) => n + r.toBytes - r.fromBytes, 0)).toBeGreaterThanOrEqual(64 * 1024);
    expect(cache.getEntrySync(URL_)).toBeNull();
    expect((await storedFor(storage, URL_)).size).toBe(0);
    handle.cancel();
    cache.destroy();
  });

  it("reads the origin, not the cached copy, and leaves that copy as it was", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, ranges } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });
    const warm = cache.stream(URL_, { prefetchBytes: 64 * 1024 });
    await warm.prefetched;
    warm.cancel();
    const before = await storedFor(storage, URL_);
    expect(before.size).toBeGreaterThan(0);
    ranges.length = 0;

    const handle = cache.stream(URL_, { strategy: "network-only" });
    await handle.ready;

    expect(ranges.some((r) => r.start === 0)).toBe(true);
    expect(await storedFor(storage, URL_)).toEqual(before);
    handle.cancel();
    cache.destroy();
  });

  it("counts as a miss that saved nothing, even over a cached copy", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });
    const warm = cache.stream(URL_, { prefetchBytes: FILE_SIZE });
    await warm.prefetched;
    warm.cancel();
    const misses: Array<{ bytesFromCache?: number }> = [];
    const hits: unknown[] = [];
    cache.on("cacheMiss", (e) => misses.push(e as { bytesFromCache?: number }));
    cache.on("cacheHit", (e) => hits.push(e));

    const handle = cache.stream(URL_, { strategy: "network-only" });
    await handle.ready;

    expect(hits).toEqual([]);
    expect(misses.map((m) => m.bytesFromCache)).toEqual([0]);
    handle.cancel();
    cache.destroy();
  });

  it("tags src so a controlling service worker passes it to the network", async () => {
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fn as never,
      serviceWorkerControlled: true,
    });

    const networkOnly = cache.stream(URL_, { strategy: "network-only" });
    const cached = cache.stream(URL_);

    expect(networkOnly.src).toBe(`${URL_}?${NETWORK_ONLY_QS_PARAM}=1`);
    expect(cached.src).toBe(URL_);
    await Promise.allSettled([networkOnly.ready, cached.ready]);
    networkOnly.cancel();
    cached.cancel();
    cache.destroy();
  });

  it("leaves src untagged without a service worker, where the tag would reach the origin", async () => {
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fn as never });

    const handle = cache.stream(URL_, { strategy: "network-only" });

    expect(handle.src).toBe(URL_);
    await handle.ready;
    handle.cancel();
    cache.destroy();
  });

  it("prefetchStream warms nothing, since there is nothing it may keep", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });

    await cache.prefetchStream(URL_, { strategy: "network-only", prefetchBytes: 64 * 1024 });

    expect(fn).not.toHaveBeenCalled();
    expect(cache.getEntrySync(URL_)).toBeNull();
    cache.destroy();
  });
});

describe("get({ range }) under network-only", () => {
  it("returns the window without an entry or a stored byte", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });

    const result = await cache.get(URL_, {
      range: { fromBytes: 100, toBytes: 300 },
      strategy: "network-only",
    });

    expect(new Uint8Array(await result!.data())).toEqual(
      new Uint8Array(patterned(FILE_SIZE).slice(100, 300)),
    );
    expect(result!.fromCache).toBe(false);
    expect(result!.metadata.size).toBe(200);
    expect(cache.getEntrySync(URL_)).toBeNull();
    expect((await storedFor(storage, URL_)).size).toBe(0);
    cache.destroy();
  });

  it("leaves a cached window as it was", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });
    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 100 } });
    const before = await storedFor(storage, URL_);

    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 500 }, strategy: "network-only" });

    expect(await storedFor(storage, URL_)).toEqual(before);
    cache.destroy();
  });

  it("slices the window out of a server that ignores Range", async () => {
    const data = patterned(1024);
    const fn = vi.fn(async () => new Response(new Uint8Array(data) as unknown as BodyInit, { status: 200 }));
    const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fn as never });

    const result = await cache.get(URL_, {
      range: { fromBytes: 10, toBytes: 20 },
      strategy: "network-only",
    });

    expect(new Uint8Array(await result!.data())).toEqual(new Uint8Array(data.slice(10, 20)));
    cache.destroy();
  });

  it("resolves a seconds window without storing the head it probed", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeOrigin(patterned(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as never });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await cache.get(URL_, { range: { fromSeconds: 0, toSeconds: 2 }, strategy: "network-only" });

    expect(fn).toHaveBeenCalled();
    expect((await storedFor(storage, URL_)).size).toBe(0);
    warn.mockRestore();
    cache.destroy();
  });
});
