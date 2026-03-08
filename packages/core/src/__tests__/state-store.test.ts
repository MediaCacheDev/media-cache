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

  it("returns an initial snapshot with zero metrics", () => {
    const snap = store.getSnapshot();
    expect(snap.metrics.totalRequests).toBe(0);
    expect(snap.queue.active).toBe(0);
    expect(snap.downloads).toEqual({});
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
});
