import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { createCacheStore } from "../state-store.js";
import type { MediaCache } from "../types.js";
import type { CacheStore, CacheSnapshot } from "../state-store.js";

function createMockFetcher(responseBody = "file-content") {
  const encoder = new TextEncoder();
  const body = encoder.encode(responseBody);

  return vi.fn(async () => {
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": "application/octet-stream",
      },
    });
  });
}

describe("createCacheStore", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;
  let store: CacheStore;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = createMediaCache({ storage, request: fetcher });
    store = createCacheStore(cache);
  });

  // ─── Initial state ─────────────────────────────────────

  it("returns an initial snapshot with zero metrics and empty entries", () => {
    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(0);
    expect(snap.queue.active).toBe(0);
    expect(snap.downloads).toEqual({});
    expect(snap.entries).toEqual([]);
    expect(snap.activeCount).toBe(0);
    expect(snap.lastEvent).toBeNull();
  });

  it("snapshot is frozen (immutable)", () => {
    const snap = store.getSnapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.downloads)).toBe(true);
  });

  // ─── Subscribe / notify ────────────────────────────────

  it("notifies subscribers on cache events", async () => {
    const listener = vi.fn();
    store.subscribe(listener);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(listener).toHaveBeenCalled();
  });

  it("unsubscribe stops notification", async () => {
    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    unsub();

    await cache.get("https://cdn.example.com/a.jpg");

    expect(listener).not.toHaveBeenCalled();
  });

  it("handles multiple subscribers", async () => {
    const a = vi.fn();
    const b = vi.fn();
    store.subscribe(a);
    store.subscribe(b);

    await cache.get("https://cdn.example.com/a.jpg");

    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });

  // ─── Download tracking ─────────────────────────────────

  it("tracks downloads through the lifecycle", async () => {
    const snapshots: CacheSnapshot[] = [];
    store.subscribe(() => {
      snapshots.push(store.getSnapshot());
    });

    await cache.get("https://cdn.example.com/track.jpg");

    const downloadKeys = snapshots
      .map((s) => Object.keys(s.downloads))
      .filter((keys) => keys.length > 0);
    expect(downloadKeys.length).toBeGreaterThan(0);

    const lastSnap = snapshots[snapshots.length - 1];
    const key = Object.keys(lastSnap.downloads)[0];
    expect(key).toBeDefined();
  });

  it("tracks downloads to completed status", async () => {
    await cache.get("https://cdn.example.com/done.jpg");

    const snap = store.getSnapshot();
    const keys = Object.keys(snap.downloads);
    expect(keys.length).toBeGreaterThanOrEqual(1);

    const download = snap.downloads[keys[0]];
    expect(download.status).toBe("complete");
    expect(download.percent).toBe(1);
  });

  // ─── getDownload ───────────────────────────────────────

  it("getDownload returns null for unknown keys", () => {
    expect(store.getDownload("nonexistent")).toBeNull();
  });

  it("getDownload returns the download state after a fetch", async () => {
    await cache.get("https://cdn.example.com/dl.jpg");

    const snap = store.getSnapshot();
    const key = Object.keys(snap.downloads)[0];
    const dl = store.getDownload(key);

    expect(dl).not.toBeNull();
    expect(dl!.status).toBe("complete");
  });

  // ─── Metrics tracking ──────────────────────────────────

  it("tracks hit/miss metrics across events", async () => {
    await cache.get("https://cdn.example.com/m.jpg");
    await cache.get("https://cdn.example.com/m.jpg");

    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBeGreaterThanOrEqual(2);
    expect(snap.metrics.cacheHits).toBeGreaterThanOrEqual(1);
  });

  // ─── Snapshot identity ─────────────────────────────────

  it("produces a new snapshot reference on each event", async () => {
    const before = store.getSnapshot();
    await cache.get("https://cdn.example.com/ref.jpg");
    const after = store.getSnapshot();

    expect(before).not.toBe(after);
  });

  it("getSnapshot returns the same reference when no events fire", () => {
    const a = store.getSnapshot();
    const b = store.getSnapshot();
    expect(a).toBe(b);
  });

  // ─── lastEvent ─────────────────────────────────────────

  it("tracks lastEvent", async () => {
    expect(store.getSnapshot().lastEvent).toBeNull();
    await cache.get("https://cdn.example.com/last.jpg");

    const snap = store.getSnapshot();
    expect(snap.lastEvent).not.toBeNull();
    expect(snap.lastEvent!.type).toBeDefined();
  });

  // ─── Destroy ───────────────────────────────────────────

  it("destroy stops event tracking", async () => {
    const listener = vi.fn();
    store.subscribe(listener);
    store.destroy();

    await cache.get("https://cdn.example.com/x.jpg");

    expect(listener).not.toHaveBeenCalled();
  });

  // ─── Listener error resilience ─────────────────────────

  it("does not break if a subscriber throws", async () => {
    store.subscribe(() => {
      throw new Error("boom");
    });
    const good = vi.fn();
    store.subscribe(good);

    await cache.get("https://cdn.example.com/safe.jpg");

    expect(good).toHaveBeenCalled();
  });

  // ─── Entries (metadata exposure) ──────────────────────

  it("refreshes entries after a download completes", async () => {
    await cache.get("https://cdn.example.com/entry1.jpg");

    // entries refresh happens asynchronously via microtask — give it a tick
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.getSnapshot();
    expect(snap.entries.length).toBeGreaterThanOrEqual(1);
    const found = snap.entries.find((e) => e.url === "https://cdn.example.com/entry1.jpg");
    expect(found).toBeDefined();
    expect(found!.size).toBeGreaterThan(0);
  });

  it("entries update when items are evicted", async () => {
    await cache.get("https://cdn.example.com/evict1.jpg");
    await new Promise((r) => setTimeout(r, 10));

    const before = store.getSnapshot();
    const key = before.entries[0]?.key;
    expect(key).toBeDefined();

    await cache.delete(key!);
    await new Promise((r) => setTimeout(r, 10));

    const after = store.getSnapshot();
    const gone = after.entries.find((e) => e.key === key);
    expect(gone).toBeUndefined();
  });

  it("entries update when cache is cleared", async () => {
    await cache.get("https://cdn.example.com/clear1.jpg");
    await cache.get("https://cdn.example.com/clear2.jpg");
    await new Promise((r) => setTimeout(r, 10));

    expect(store.getSnapshot().entries.length).toBeGreaterThanOrEqual(2);

    await cache.clear();
    await new Promise((r) => setTimeout(r, 10));

    expect(store.getSnapshot().entries.length).toBe(0);
  });

  it("entries array is frozen", async () => {
    await cache.get("https://cdn.example.com/frozen.jpg");
    await new Promise((r) => setTimeout(r, 10));

    const snap = store.getSnapshot();
    expect(Object.isFrozen(snap.entries)).toBe(true);
  });
});
