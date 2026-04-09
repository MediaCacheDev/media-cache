import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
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

describe("pin / unpin facade API", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  afterEach(() => {
    cache.destroy();
  });

  it("pin marks an entry as pinned", async () => {
    const url = "https://cdn.example.com/a.jpg";
    await cache.get(url);

    expect(cache.getMetadataSync(url)?.pinned).toBe(false);

    await cache.pin(url);

    expect(cache.getMetadataSync(url)?.pinned).toBe(true);
  });

  it("unpin clears the pinned flag", async () => {
    const url = "https://cdn.example.com/a.jpg";
    await cache.get(url);
    await cache.pin(url);
    expect(cache.getMetadataSync(url)?.pinned).toBe(true);

    await cache.unpin(url);

    expect(cache.getMetadataSync(url)?.pinned).toBe(false);
  });

  it("pin on non-existent key is a no-op", async () => {
    await cache.pin("https://cdn.example.com/missing.jpg");
    // Should not throw; no metadata to update
    const meta = cache.getMetadataSync("https://cdn.example.com/missing.jpg");
    expect(meta).toBeNull();
  });

  it("unpin on non-existent key is a no-op", async () => {
    await cache.unpin("https://cdn.example.com/missing.jpg");
    const meta = cache.getMetadataSync("https://cdn.example.com/missing.jpg");
    expect(meta).toBeNull();
  });

  it("get() with pinned option pins the entry", async () => {
    const url = "https://cdn.example.com/a.jpg";
    await cache.get(url, { pinned: true });

    expect(cache.getMetadataSync(url)?.pinned).toBe(true);
  });

  it("pinned entry persists through metadata serialization", async () => {
    const url = "https://cdn.example.com/a.jpg";
    await cache.get(url);
    await cache.pin(url);
    cache.destroy();

    // Create a new instance pointing at same storage — metadata should reload
    cache = createMediaCache({ storage, request: fetcher });
    await cache.has(url); // triggers init

    expect(cache.getMetadataSync(url)?.pinned).toBe(true);
  });

  it("pin then unpin round-trip", async () => {
    const url = "https://cdn.example.com/a.jpg";
    await cache.get(url);

    await cache.pin(url);
    expect(cache.getMetadataSync(url)?.pinned).toBe(true);

    await cache.unpin(url);
    expect(cache.getMetadataSync(url)?.pinned).toBe(false);

    await cache.pin(url);
    expect(cache.getMetadataSync(url)?.pinned).toBe(true);
  });
});
