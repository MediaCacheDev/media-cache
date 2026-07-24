import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache, CacheEvent } from "../types.js";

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

// Unnamed caches resolve to the `default` namespace; data lands under this
// prefix on the shared backend (design §9.2). Tests that poke raw storage keys
// directly must account for it.
const NS = "default::";

describe("cache sync events", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
  });

  afterEach(() => {
    cache?.destroy();
  });

  function makeCache(syncConfig: Record<string, unknown> = {}) {
    cache = createMediaCache({
      storage,
      request: fetcher,
      sync: { removeOrphanedFiles: true, ...syncConfig },
    });
    return cache;
  }

  // ─── Mirrors C++: CleanCache_EmitsCompletedOnly ───────────────

  it("clean cache emits only cacheSyncCompleted", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/a.jpg");
    await c.get("https://cdn.example.com/b.jpg");

    const events: CacheEvent[] = [];
    c.on("cacheSyncOrphaned", (e) => events.push(e));
    c.on("cacheSyncCompleted", (e) => events.push(e));

    const result = await c.sync();

    expect(result.orphanedEntries).toHaveLength(0);
    expect(result.orphanedFiles).toHaveLength(0);
    expect(result.removedOrphanedFiles).toBe(0);

    const orphaned = events.filter((e) => e.type === "cacheSyncOrphaned");
    const completed = events.filter((e) => e.type === "cacheSyncCompleted");
    expect(orphaned).toHaveLength(0);
    expect(completed).toHaveLength(1);
    expect(completed[0].key).toBe("*");
  });

  // ─── Mirrors C++: OrphanedEntry_EmitsOrphanedAndCompleted ─────

  it("orphaned entry (metadata but no blob) emits orphaned + completed", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/a.jpg");

    // Delete the blob but leave the metadata intact
    const key = "https://cdn.example.com/a.jpg";
    await storage.delete(NS + key);

    const events: CacheEvent[] = [];
    c.on("cacheSyncOrphaned", (e) => events.push(e));
    c.on("cacheSyncCompleted", (e) => events.push(e));

    const result = await c.sync();

    expect(result.orphanedEntries).toContain(key);
    expect(result.orphanedEntries).toHaveLength(1);

    const orphaned = events.filter((e) => e.type === "cacheSyncOrphaned");
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0].key).toBe(key);

    const completed = events.filter((e) => e.type === "cacheSyncCompleted");
    expect(completed).toHaveLength(1);
  });

  // ─── Mirrors C++: MultipleOrphans_EmitsOneEventEach ───────────

  it("multiple orphaned entries emit one event each", async () => {
    const c = makeCache();
    const urls = [
      "https://cdn.example.com/a.jpg",
      "https://cdn.example.com/b.jpg",
      "https://cdn.example.com/c.jpg",
    ];
    for (const url of urls) await c.get(url);

    // Remove all blobs
    for (const url of urls) await storage.delete(NS + url);

    const orphanedEvents: CacheEvent[] = [];
    c.on("cacheSyncOrphaned", (e) => orphanedEvents.push(e));

    const result = await c.sync();

    expect(result.orphanedEntries).toHaveLength(3);
    expect(orphanedEvents).toHaveLength(3);

    const orphanedKeys = orphanedEvents.map((e) => e.key);
    for (const url of urls) {
      expect(orphanedKeys).toContain(url);
    }
  });

  // ─── Mirrors C++: MixedCleanAndOrphaned ───────────────────────

  it("mixed clean and orphaned: only orphaned entry triggers event", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/good.jpg");
    await c.get("https://cdn.example.com/orphan.jpg");

    await storage.delete(NS + "https://cdn.example.com/orphan.jpg");

    const orphanedEvents: CacheEvent[] = [];
    c.on("cacheSyncOrphaned", (e) => orphanedEvents.push(e));

    const result = await c.sync();

    expect(result.orphanedEntries).toEqual(["https://cdn.example.com/orphan.jpg"]);
    expect(orphanedEvents).toHaveLength(1);
    expect(orphanedEvents[0].key).toBe("https://cdn.example.com/orphan.jpg");
  });

  // ─── Mirrors C++: EmptyCache_EmitsCompletedWithZeroCounts ─────

  it("empty cache emits completed with zero orphans", async () => {
    const c = makeCache();

    const events: CacheEvent[] = [];
    c.on("cacheSyncOrphaned", (e) => events.push(e));
    c.on("cacheSyncCompleted", (e) => events.push(e));

    const result = await c.sync();

    expect(result.orphanedEntries).toHaveLength(0);
    expect(result.orphanedFiles).toHaveLength(0);
    expect(result.removedOrphanedFiles).toBe(0);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("cacheSyncCompleted");
  });

  // ─── Orphaned files (storage keys with no metadata) ───────────

  it("orphaned file (blob with no metadata) detected and removed", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/a.jpg");

    // Write a rogue blob directly to storage (inside this cache's namespace so
    // sync's namespaced scan sees it).
    const rogue = new TextEncoder().encode("rogue").buffer;
    await storage.write(NS + "https://cdn.example.com/rogue.bin", rogue as ArrayBuffer);

    const result = await c.sync();

    expect(result.orphanedFiles).toContain("https://cdn.example.com/rogue.bin");
    expect(result.removedOrphanedFiles).toBe(1);

    // Rogue blob should have been deleted
    expect(await storage.exists(NS + "https://cdn.example.com/rogue.bin")).toBe(false);
  });

  it("orphaned files are reported but not removed when removeOrphanedFiles is false", async () => {
    cache = createMediaCache({
      storage,
      request: fetcher,
      sync: { removeOrphanedFiles: false },
    });
    await cache.get("https://cdn.example.com/a.jpg");

    const rogue = new TextEncoder().encode("rogue").buffer;
    await storage.write(NS + "https://cdn.example.com/rogue.bin", rogue as ArrayBuffer);

    const result = await cache.sync();

    expect(result.orphanedFiles).toContain("https://cdn.example.com/rogue.bin");
    expect(result.removedOrphanedFiles).toBe(0);
    expect(await storage.exists(NS + "https://cdn.example.com/rogue.bin")).toBe(true);
  });

  // ─── Sync cleans up metadata so has() returns false ───────────

  it("orphaned entry is removed from metadata after sync", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/a.jpg");
    expect(await c.has("https://cdn.example.com/a.jpg")).toBe(true);

    await storage.delete(NS + "https://cdn.example.com/a.jpg");
    await c.sync();

    expect(await c.has("https://cdn.example.com/a.jpg")).toBe(false);
  });

  // ─── Internal keys are not treated as orphaned files ──────────

  it("internal metadata keys are not flagged as orphaned files", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/a.jpg");

    const result = await c.sync();

    // __meta_index__ and __mediacache_lastActiveAt__ should not appear
    expect(result.orphanedFiles).not.toContain("__meta_index__");
    expect(result.orphanedFiles.filter((k) => k.startsWith("__"))).toHaveLength(0);
  });

  // ─── Composite/range-aware sync (design §9.7) ─────────────────

  it("does not orphan a composite (HLS) entry whose bytes live as coverage", async () => {
    const c = makeCache();
    const KEY = "https://cdn.example.com/video.m3u8";
    const m = c.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("seg0", new Uint8Array(8).buffer as ArrayBuffer);
    await m.write("seg1", new Uint8Array(8).buffer as ArrayBuffer);

    // There is no blob at KEY itself — bytes live under :range:/:members. The
    // old exists(KEY) check would wrongly orphan + delete the whole video.
    expect(await storage.exists(NS + KEY)).toBe(false);

    const result = await c.sync();

    expect(result.orphanedEntries).not.toContain(KEY);
    expect(c.getEntrySync(KEY)).not.toBeNull();
    // Its owned byte blobs + member sidecar must not be GC'd as orphan files.
    expect(result.removedOrphanedFiles).toBe(0);
    expect(result.orphanedFiles.some((k) => k.includes(":range:"))).toBe(false);
    expect(result.orphanedFiles.some((k) => k.endsWith(":members"))).toBe(false);
  });

  it("orphans a composite entry only when its coverage is gone", async () => {
    const c = makeCache();
    const KEY = "https://cdn.example.com/gone.m3u8";
    const m = c.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("seg0", new Uint8Array(8).buffer as ArrayBuffer);

    // Wipe the coverage (all byte blobs + manifest) — simulate data loss.
    for (const k of await storage.listKeys()) {
      if (k.startsWith(NS + KEY)) await storage.delete(k);
    }

    const result = await c.sync();
    expect(result.orphanedEntries).toContain(KEY);
    expect(c.getEntrySync(KEY)).toBeNull();
  });

  // ─── Completed event has correct timestamp ────────────────────

  it("completed event has a recent timestamp", async () => {
    const c = makeCache();

    let completedEvent: CacheEvent | null = null;
    c.on("cacheSyncCompleted", (e) => { completedEvent = e; });

    const before = Date.now();
    await c.sync();
    const after = Date.now();

    expect(completedEvent).not.toBeNull();
    expect(completedEvent!.timestamp).toBeGreaterThanOrEqual(before);
    expect(completedEvent!.timestamp).toBeLessThanOrEqual(after);
  });
});
