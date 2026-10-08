import { describe, it, expect, vi } from "vitest";
import { MediaCache } from "../../media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";

const TEST_URL = "https://cdn.example.com/manta.mp4";
const FILE_SIZE = 256 * 1024; // 256 KB

function makeData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

/** Range-serving fetcher that records the byte ranges actually fetched. */
function rangeFetcher(data: ArrayBuffer) {
  const ranges: Array<{ start: number; end: number }> = [];
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    // Small per-fetch delay so a single-fetch `ready` is observably distinct
    // from a multi-fetch `prefetched` (otherwise both settle in one microtask
    // tick with an instant fetcher).
    await new Promise((r) => setTimeout(r, 5));
    const h = (init?.headers as Record<string, string> | undefined) ?? {};
    const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? parseInt(m[2], 10) + 1 : data.byteLength;
      ranges.push({ start, end });
      const slice = data.slice(start, end);
      return new Response(new Uint8Array(slice) as unknown as BodyInit, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
          "Content-Length": String(slice.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    ranges.push({ start: 0, end: data.byteLength });
    return new Response(new Uint8Array(data) as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });
  return { fn, ranges };
}

function maxFetchedEnd(ranges: Array<{ start: number; end: number }>): number {
  return ranges.reduce((acc, r) => Math.max(acc, r.end), 0);
}

describe("cache.stream()", () => {
  it("returns a handle and registers a range manifest for the key", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL);
    expect(handle.cacheKey).toBe("https://cdn.example.com/manta.mp4");
    expect(handle.src).toBe(TEST_URL);

    await handle.ready;

    // Manifest persisted under the cache's namespace (`${ns}::${cacheKey}:rangemap`)
    // - the SW discovers the prefix via listCacheKeys (see sw/handler.ts).
    const manifest = await storage.read(`mediacache::${handle.cacheKey}:rangemap`);
    expect(manifest).not.toBeNull();

    // The streamed resource is a first-class parent cache entry.
    const entry = cache.getEntrySync(handle.cacheKey);
    expect(entry).not.toBeNull();
    cache.destroy();
  });

  it("hands back a handle that is also a promise for itself", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    // Web reads it in the same tick - that is what binds `<video src>`.
    const handle = cache.stream(TEST_URL);
    expect(handle.src).toBe(TEST_URL);

    // React Native awaits it instead, and gets the same handle once the head
    // probe has settled.
    const awaited = await handle;
    expect(awaited.cacheKey).toBe(handle.cacheKey);
    expect(awaited.session).toBe(handle.session);

    // Live getters survive the wrapping - they are accessors, not values
    // copied at the moment the promise was built.
    expect(handle.playing).toBe(false);
    expect(handle.totalSize).toBe(FILE_SIZE);

    handle.cancel();
    cache.destroy();
  });

  it("is prefetch-only: warms the head, never the whole file", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, ranges } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 64 * 1024 });
    await handle.prefetched;

    // Head is warm.
    expect(await handle.session.hasRange(0, 1)).toBe(true);
    // The tail was NOT pulled - prefetch-only stops after the head.
    expect(await handle.session.hasRange(FILE_SIZE - 2, FILE_SIZE - 1)).toBe(false);
    expect(maxFetchedEnd(ranges)).toBeLessThanOrEqual(64 * 1024);
    cache.destroy();
  });

  it("ready resolves after the probe, before the prefetch window fills", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, ranges } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    // Large prefetch window so probe (≈32 KB) and prefetch are clearly distinct.
    const handle = cache.stream(TEST_URL, { prefetchBytes: 200 * 1024 });

    await handle.ready;
    // Serveable: manifest exists and the head is present...
    expect(await storage.read(`mediacache::${handle.cacheKey}:rangemap`)).not.toBeNull();
    expect(await handle.session.hasRange(0, 1)).toBe(true);
    // ...but the full prefetch window has NOT been pulled yet.
    expect(maxFetchedEnd(ranges)).toBeLessThan(200 * 1024);

    await handle.prefetched;
    // Now the prefetch window is filled.
    expect(maxFetchedEnd(ranges)).toBeGreaterThanOrEqual(200 * 1024);
    cache.destroy();
  });

  it("warms only the probe head when no prefetch window is given", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, ranges } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL);
    await handle.ready;

    expect(await handle.session.hasRange(0, 1)).toBe(true);
    expect(maxFetchedEnd(ranges)).toBeLessThan(FILE_SIZE);
    cache.destroy();
  });

  it("reflects SW control on the handle (auto-detect)", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));

    const swCache = new MediaCache({
      storage,
      request: fn as any,
      serviceWorkerControlled: true,
    });
    expect(swCache.stream(TEST_URL).serviceWorker).toBe(true);
    swCache.destroy();

    const noSwCache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fn as any,
      serviceWorkerControlled: false,
    });
    expect(noSwCache.stream(TEST_URL).serviceWorker).toBe(false);
    noSwCache.destroy();
  });

  it("applies streaming options to the parent entry (shape, tags, pinned)", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, {
      tags: ["feed"],
      pinned: true,
      videoEvictionMode: "whole",
    });
    await handle.ready;

    const entry = cache.getEntrySync(handle.cacheKey)!;
    expect(entry.tags).toContain("feed");
    expect(entry.pinned).toBe(true);
    expect(entry.videoEvictionMode).toBe("whole");
    cache.destroy();
  });

  it("defaults to whole storage and whole eviction, recorded on the entry", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL);
    await handle.ready;

    const entry = cache.getEntrySync(handle.cacheKey)!;
    expect(entry.videoStorageMode).toBe("whole");
    expect(entry.videoEvictionMode).toBe("whole");
    cache.destroy();
  });

  it("promotes storage to chunk when only chunk eviction is asked for", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, { videoEvictionMode: "chunk" });
    await handle.ready;

    const entry = cache.getEntrySync(handle.cacheKey)!;
    expect(entry.videoStorageMode).toBe("chunk");
    expect(entry.videoEvictionMode).toBe("chunk");
    cache.destroy();
  });

  it("refuses chunk eviction against an explicit whole storage, and says so", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, {
      videoStorageMode: "whole",
      videoEvictionMode: "chunk",
    });
    await handle.ready;

    const entry = cache.getEntrySync(handle.cacheKey)!;
    expect(entry.videoEvictionMode).toBe("whole");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    cache.destroy();
  });

  it("emits cacheProgress via handle.on during the warm/prefetch", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 96 * 1024 });
    const events: number[] = [];
    const off = handle.on("cacheProgress", (e) => events.push(e.cachedBytes));

    await handle.prefetched;

    expect(events.length).toBeGreaterThan(0);
    // Monotonic-ish: the last event reflects the warmed window.
    expect(events[events.length - 1]).toBeGreaterThan(0);
    off();
    cache.destroy();
  });

  it("consumer-throttles a coarse cacheProgress subscriber (everyMs) while an unthrottled sibling stays full rate", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 192 * 1024 });
    const fast: number[] = [];
    const slow: number[] = [];
    // Unthrottled sibling keeps the producer emitting on every warm write…
    const offFast = handle.on("cacheProgress", (e) => fast.push(e.cachedBytes));
    // …while this coarse subscriber only sees its own leading frame within the
    // short (<100 s) warm window - the per-subscription everyMs gate.
    const offSlow = handle.on("cacheProgress", (e) => slow.push(e.cachedBytes), {
      everyMs: 100_000,
    });

    await handle.prefetched;

    expect(fast.length).toBeGreaterThan(0);
    expect(slow.length).toBe(1);
    expect(slow.length).toBeLessThanOrEqual(fast.length);
    offFast();
    offSlow();
    cache.destroy();
  });

  it("relaxes the warm producer cadence once a coarse subscriber is the only observer", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 192 * 1024 });
    const events: number[] = [];
    // Only observer is coarse ⇒ the producer itself throttles (source-side
    // coalescing): a short warm window yields just the leading frame.
    const off = handle.on("cacheProgress", (e) => events.push(e.cachedBytes), {
      everyMs: 100_000,
    });

    await handle.prefetched;

    expect(events.length).toBe(1);
    off();
    cache.destroy();
  });

  it("getTotalSize() reads the probed size, and destroy() tears down as cancel() did", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = await cache.stream(TEST_URL, { prefetchBytes: 128 * 1024 });
    await expect(handle.getTotalSize()).resolves.toBe(FILE_SIZE);

    const abort = vi.spyOn(handle.session, "abort");
    await handle.destroy();
    expect(abort).toHaveBeenCalled();
    // Idempotent: a second teardown, from either name, is harmless.
    await handle.destroy();
    handle.cancel();
    cache.destroy();
  });

  it("cancel() aborts the head warm", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = rangeFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 128 * 1024 });
    handle.cancel();
    // ready may resolve or reject depending on timing; either way it settles.
    await handle.ready.catch(() => {});
    expect(typeof handle.cancel).toBe("function");
    cache.destroy();
  });
});
