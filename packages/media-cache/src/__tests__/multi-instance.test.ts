import { describe, it, expect, vi, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

function createMockFetcher(prefix = "data") {
  let callCount = 0;
  return vi.fn(async (url: string) => {
    callCount++;
    const body = new TextEncoder().encode(`${prefix}-${callCount}-${url}`);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    });
  });
}

describe("multi-instance createMediaCache", () => {
  const instances: MediaCache[] = [];

  afterEach(() => {
    for (const c of instances) c.destroy();
    instances.length = 0;
  });

  function make(name: string | undefined, storage: MemoryStorageAdapter) {
    const fetcher = createMockFetcher(name ?? "default");
    const c = createMediaCache({
      storage,
      request: fetcher,
      name,
    });
    instances.push(c);
    return { cache: c, fetcher };
  }

  // ─── Metadata isolation ───────────────────────────────────────

  it("two named instances on same storage have separate metadata", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: images } = make("images", storage);
    const { cache: videos } = make("videos", storage);

    await images.get("https://cdn.example.com/photo.jpg");
    await videos.get("https://cdn.example.com/clip.mp4");

    expect(await images.has("https://cdn.example.com/photo.jpg")).toBe(true);
    expect(await images.has("https://cdn.example.com/clip.mp4")).toBe(false);

    expect(await videos.has("https://cdn.example.com/clip.mp4")).toBe(true);
    expect(await videos.has("https://cdn.example.com/photo.jpg")).toBe(false);
  });

  // ─── list() isolation ─────────────────────────────────────────

  it("list() returns only entries for that instance", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    await a.get("https://cdn.example.com/1.jpg");
    await a.get("https://cdn.example.com/2.jpg");
    await b.get("https://cdn.example.com/3.jpg");

    const aEntries = await a.list();
    const bEntries = await b.list();

    expect(aEntries).toHaveLength(2);
    expect(bEntries).toHaveLength(1);
    expect(aEntries.map((e) => e.key)).toContain("https://cdn.example.com/1.jpg");
    expect(bEntries.map((e) => e.key)).toContain("https://cdn.example.com/3.jpg");
  });

  // ─── stats() isolation ────────────────────────────────────────

  it("stats() counts only entries belonging to that instance", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    await a.get("https://cdn.example.com/1.jpg");
    await a.get("https://cdn.example.com/2.jpg");
    await b.get("https://cdn.example.com/3.jpg");

    const aStats = await a.stats();
    const bStats = await b.stats();

    expect(aStats.totalFiles).toBe(2);
    expect(bStats.totalFiles).toBe(1);
  });

  // ─── delete isolation ─────────────────────────────────────────

  it("deleting from one instance does not affect the other", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    const url = "https://cdn.example.com/shared-name.jpg";
    await a.get(url);
    await b.get(url);

    await a.delete(url);

    expect(await a.has(url)).toBe(false);
    expect(await b.has(url)).toBe(true);
  });

  // ─── clear isolation ──────────────────────────────────────────

  it("clear() on one instance preserves the other's entries", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    await a.get("https://cdn.example.com/a1.jpg");
    await b.get("https://cdn.example.com/b1.jpg");

    await a.clear();

    expect(await a.has("https://cdn.example.com/a1.jpg")).toBe(false);
    expect(await b.has("https://cdn.example.com/b1.jpg")).toBe(true);
  });

  // ─── Named vs unnamed ────────────────────────────────────────

  it("unnamed instance uses default namespace and coexists with named", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: unnamed } = make(undefined, storage);
    const { cache: named } = make("named", storage);

    // Initialize both before storing data so the named instance's
    // unnamed-fallback path doesn't absorb the unnamed index.
    await unnamed.has("https://cdn.example.com/init");
    await named.has("https://cdn.example.com/init");

    await unnamed.get("https://cdn.example.com/a.jpg");
    await named.get("https://cdn.example.com/b.jpg");

    expect(await unnamed.has("https://cdn.example.com/a.jpg")).toBe(true);
    expect(await unnamed.has("https://cdn.example.com/b.jpg")).toBe(false);

    expect(await named.has("https://cdn.example.com/b.jpg")).toBe(true);
    expect(await named.has("https://cdn.example.com/a.jpg")).toBe(false);
  });

  // ─── pin isolation ────────────────────────────────────────────

  it("pin in one instance is not visible in the other", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    const url = "https://cdn.example.com/file.jpg";
    await a.get(url);
    await b.get(url);

    await a.pin(url);

    const aMeta = a.getMetadataSync(url);
    const bMeta = b.getMetadataSync(url);

    expect(aMeta?.pinned).toBe(true);
    expect(bMeta?.pinned).toBe(false);
  });

  // ─── sync isolation ───────────────────────────────────────────

  it("sync on one instance does not affect the other", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    await a.get("https://cdn.example.com/a1.jpg");
    await b.get("https://cdn.example.com/b1.jpg");

    // Delete blob for instance a's entry
    // Instance a is named "a" → its data lands under the `a::` namespace.
    await storage.delete("a::https://cdn.example.com/a1.jpg");

    const result = await a.sync();
    expect(result.orphanedEntries).toContain("https://cdn.example.com/a1.jpg");

    // Instance b is unaffected
    expect(await b.has("https://cdn.example.com/b1.jpg")).toBe(true);
  });

  // ─── Events are instance-scoped ──────────────────────────────

  it("events fire only on the instance that performed the operation", async () => {
    const storage = new MemoryStorageAdapter();
    const { cache: a } = make("a", storage);
    const { cache: b } = make("b", storage);

    const aHits: string[] = [];
    const bHits: string[] = [];
    a.on("cacheHit", () => aHits.push("a"));
    b.on("cacheHit", () => bHits.push("b"));

    const url = "https://cdn.example.com/x.jpg";
    await a.get(url);
    await a.get(url); // cache hit on a

    await b.get(url);
    await b.get(url); // cache hit on b

    expect(aHits).toHaveLength(1);
    expect(bHits).toHaveLength(1);
  });
});
