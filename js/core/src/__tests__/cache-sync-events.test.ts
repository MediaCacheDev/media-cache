import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { CacheEvent } from "../types.js";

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

// Unnamed caches resolve to the `mediacache` namespace; data lands under this
// prefix on the shared backend (design §9.2). Tests that poke raw storage keys
// directly must account for it.
const NS = "mediacache::";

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
    cache = new MediaCache({
      storage,
      request: fetcher,
      // These tests are about what one explicit sync() emits, so the automatic
      // startup pass is turned off: left on, its own completed event would be
      // counted alongside the one under test.
      sync: { removeOrphanedFiles: true, onStartup: false, ...syncConfig },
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
    expect(completed[0].cacheKey).toBe("*");
  });

  // ─── Mirrors C++: OrphanedEntry_EmitsOrphanedAndCompleted ─────

  it("orphaned entry (metadata but no blob) emits orphaned + completed", async () => {
    const c = makeCache();
    await c.get("https://cdn.example.com/a.jpg");

    // Delete the blob but leave the metadata intact
    const cacheKey = "https://cdn.example.com/a.jpg";
    await storage.delete(NS + cacheKey);

    const events: CacheEvent[] = [];
    c.on("cacheSyncOrphaned", (e) => events.push(e));
    c.on("cacheSyncCompleted", (e) => events.push(e));

    const result = await c.sync();

    expect(result.orphanedEntries).toContain(cacheKey);
    expect(result.orphanedEntries).toHaveLength(1);

    const orphaned = events.filter((e) => e.type === "cacheSyncOrphaned");
    expect(orphaned).toHaveLength(1);
    expect(orphaned[0].cacheKey).toBe(cacheKey);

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

    const orphanedCacheKeys = orphanedEvents.map((e) => e.cacheKey);
    for (const url of urls) {
      expect(orphanedCacheKeys).toContain(url);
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
    expect(orphanedEvents[0].cacheKey).toBe("https://cdn.example.com/orphan.jpg");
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
    cache = new MediaCache({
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

    // There is no blob at KEY itself - bytes live under :range:/:members. The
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

    // Wipe the coverage (all byte blobs + manifest) - simulate data loss.
    for (const k of await storage.listCacheKeys()) {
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

  // ─── The sync redesign (docs/sync-redesign.md) ────────────────

  it("repairs drifted accounting on startup by default", async () => {
    const url = "https://cdn.example.com/drift-on-boot.jpg";

    // A previous run leaves behind an entry claiming more bytes than it holds.
    const first = new MediaCache({ storage, request: fetcher, sync: { onStartup: false } });
    await first.get(url);
    const actual = first.getEntrySync(url)!.size;
    first.getEntrySync(url)!.size = actual + 9_000;
    await first.destroy();

    // No sync config at all: the default has to be the one that heals.
    cache = new MediaCache({ storage, request: fetcher });
    await cache.get(url);

    await vi.waitFor(() => expect(cache.getEntrySync(url)?.size).toBe(actual));
  });

  it("an automatic pass repairs but never deletes, unless asked", async () => {
    const url = "https://cdn.example.com/bytes-gone.jpg";
    const rogueKey = NS + "https://cdn.example.com/rogue.bin";

    const first = new MediaCache({ storage, request: fetcher, sync: { onStartup: false } });
    await first.get(url);
    await first.destroy();
    // Bytes gone, row left behind - plus a file that no row claims.
    await storage.delete(NS + url);
    await storage.write(rogueKey, new TextEncoder().encode("rogue").buffer as ArrayBuffer);

    cache = new MediaCache({ storage, request: fetcher });
    const orphaned: CacheEvent[] = [];
    cache.on("cacheSyncOrphaned", (e) => orphaned.push(e));
    await new Promise((r) => setTimeout(r, 30));

    // Neither the row nor the file goes: the row's next read refetches it, and
    // no automatic pass can tell a missing payload from one still arriving.
    expect(orphaned).toHaveLength(0);
    expect(cache.getEntrySync(url)).not.toBeNull();
    expect(await storage.exists(rogueKey)).toBe(true);

    // An explicit call is the app picking the moment, and it does both.
    const result = await cache.sync({ removeOrphans: true });
    expect(result.orphanedEntries).toContain(url);
    expect(await storage.exists(rogueKey)).toBe(false);
  });

  it("does not delete a record the app is still writing", async () => {
    // A composite parent is registered before its first member lands, so for a
    // moment it has neither bytes nor a chunk table. An automatic pass that
    // judged it then would delete a video mid-write - so even with deletion
    // asked for, a live key is off limits.
    cache = new MediaCache({
      storage,
      request: fetcher,
      sync: { removeOrphanedFiles: true },
    });

    const KEY = "https://cdn.example.com/inflight.m3u8";
    const m = cache.composite(KEY, { composite: { format: "hls" } }).members();
    await m.write("seg0", new Uint8Array(8).buffer as ArrayBuffer);

    await new Promise((r) => setTimeout(r, 30));
    expect(cache.getEntrySync(KEY)).not.toBeNull();
  });

  it("repairs an entry whose size disagrees with storage", async () => {
    const c = makeCache();
    const url = "https://cdn.example.com/drifted.jpg";
    await c.get(url);

    // Overstate the entry's size, the way a truncated write leaves it.
    const entry = c.getEntrySync(url)!;
    const actual = entry.size;
    entry.size = actual + 5_000;

    const result = await c.sync();

    expect(result.repairedEntries).toBe(1);
    expect(result.orphanedEntries).not.toContain(url);
    expect(c.getEntrySync(url)!.size).toBe(actual);
  });

  it("takes removeOrphans from the call, then the config, then neither", async () => {
    cache = new MediaCache({
      storage,
      request: fetcher,
      sync: { onStartup: false, removeOrphanedFiles: true },
    });
    await cache.get("https://cdn.example.com/a.jpg");

    const rogue = () => NS + "https://cdn.example.com/rogue.bin";
    const writeRogue = async () =>
      storage.write(rogue(), new TextEncoder().encode("rogue").buffer as ArrayBuffer);

    // Explicit false beats the configured true.
    await writeRogue();
    expect((await cache.sync({ removeOrphans: false })).removedOrphanedFiles).toBe(0);
    expect(await storage.exists(rogue())).toBe(true);

    // Absent inherits the configured true - this is the case a plain `false`
    // default would have silently broken.
    expect((await cache.sync()).removedOrphanedFiles).toBe(1);
    expect(await storage.exists(rogue())).toBe(false);
  });
});
