import { describe, it, expect, vi, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { MemoryIndexAdapter, StorageBackedIndexAdapter } from "../index-storage.js";
import type { MediaCache } from "../types.js";

function createMockFetcher(responseBody = "file-content") {
  const body = new TextEncoder().encode(responseBody);
  return vi.fn(async () =>
    new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    })
  );
}

describe("indexStorage config option", () => {
  let cache: MediaCache;

  afterEach(() => {
    cache?.destroy();
  });

  it("uses MemoryIndexStorage when provided", async () => {
    const storage = new MemoryStorageAdapter();
    const indexStorage = new MemoryIndexAdapter();
    const spy = vi.spyOn(indexStorage, "setBlob");

    cache = createMediaCache({
      storage,
      request: createMockFetcher(),
      indexStorage,
    });

    await cache.get("https://cdn.example.com/a.jpg");

    // Metadata should have been persisted via the custom indexStorage
    expect(spy).toHaveBeenCalled();
  });

  it("metadata round-trips through MemoryIndexStorage", async () => {
    const storage = new MemoryStorageAdapter();
    const indexStorage = new MemoryIndexAdapter();

    cache = createMediaCache({
      storage,
      request: createMockFetcher(),
      indexStorage,
    });

    await cache.get("https://cdn.example.com/a.jpg");
    expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(true);

    cache.destroy();

    // New instance with same storage + indexStorage should see the entry
    cache = createMediaCache({
      storage,
      request: createMockFetcher(),
      indexStorage,
    });

    expect(await cache.has("https://cdn.example.com/a.jpg")).toBe(true);
  });

  it("two caches with separate MemoryIndexStorage have independent metadata", async () => {
    const storage = new MemoryStorageAdapter();
    const indexA = new MemoryIndexAdapter();
    const indexB = new MemoryIndexAdapter();

    const cacheA = createMediaCache({
      storage,
      request: createMockFetcher(),
      indexStorage: indexA,
      name: "a",
    });

    const cacheB = createMediaCache({
      storage,
      request: createMockFetcher(),
      indexStorage: indexB,
      name: "b",
    });

    await cacheA.get("https://cdn.example.com/only-in-a.jpg");

    expect(await cacheA.has("https://cdn.example.com/only-in-a.jpg")).toBe(true);
    expect(await cacheB.has("https://cdn.example.com/only-in-a.jpg")).toBe(false);

    cacheA.destroy();
    cacheB.destroy();
    cache = cacheA; // for afterEach cleanup guard
  });

  it("StorageBackedIndexStorage delegates to the storage adapter", async () => {
    const storage = new MemoryStorageAdapter();
    const indexStorage = new StorageBackedIndexAdapter(storage);

    cache = createMediaCache({
      storage,
      request: createMockFetcher(),
      indexStorage,
    });

    await cache.get("https://cdn.example.com/a.jpg");

    // The index should be stored as a key in the storage adapter
    const indexData = await storage.read("mediacache::__meta_index__");
    expect(indexData).not.toBeNull();
    expect(indexData!.byteLength).toBeGreaterThan(0);
  });

  it("default (no indexStorage) uses the adapter's granular companion, not the blob tier", async () => {
    const storage = new MemoryStorageAdapter();

    cache = createMediaCache({
      storage,
      request: createMockFetcher(),
    });

    await cache.get("https://cdn.example.com/a.jpg");

    // The blob tier would have parked one whole-index JSON in the data store
    // and rewritten it on every flush. The companion keeps per-entry records
    // out of the payload namespace instead.
    expect(await storage.read("mediacache::__meta_index__")).toBeNull();
    expect(await storage.listKeys()).not.toContain("mediacache::__meta_index__");
  });

  it("keeps one index per storage instance so a re-opened cache still loads", async () => {
    const storage = new MemoryStorageAdapter();
    const request = createMockFetcher();

    const first = createMediaCache({ storage, request });
    await first.get("https://cdn.example.com/a.jpg");
    first.destroy();

    cache = createMediaCache({ storage, request });
    const reopened = await cache.get("https://cdn.example.com/a.jpg");

    expect(reopened.fromCache).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
