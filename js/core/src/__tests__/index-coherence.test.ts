/**
 * Index coherence (design §9.6 / index-persistence-and-coherence-design.md §5):
 *
 * - `indexCoherence.readThrough` re-reads a key from the backing index on
 *   coherent reads, so another realm's create / update / delete becomes
 *   visible (granular adapters only - disabled + warned on blob).
 * - `staleMs` gates re-read frequency per key.
 * - A locally-dirty (un-flushed) key always wins over the backend copy.
 * - `shared` implies read-through and turns local periodic sweeps OFF.
 * - `indexPersistence.flushOnHidden` flushes coalesced changes on
 *   pagehide / visibilitychange:hidden.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MetadataStore } from "../metadata-store.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { IndexAdapter, IndexCapabilities } from "../index-storage.js";
import { MediaCache } from "../media-cache.js";
import type { CacheEntry, ChunkMeta } from "../types.js";

/** Tier-1 granular adapter shared between two stores = two "realms". */
class Tier1IndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: false,
    query: false,
    append: false,
    atomic: false,
  };
  blobs = new Map<string, string>();
  entries = new Map<string, CacheEntry>();

  async getBlob(k: string) { return this.blobs.get(k) ?? null; }
  async setBlob(k: string, v: string) { this.blobs.set(k, v); }
  async deleteBlob(k: string) { this.blobs.delete(k); }
  async getEntry(k: string) { return this.entries.get(k) ?? null; }
  async putEntry(e: CacheEntry) { this.entries.set(e.cacheKey, structuredClone(e)); }
  async deleteEntry(k: string) { this.entries.delete(k); }
  async *iterate() { for (const e of this.entries.values()) yield structuredClone(e); }
}

function makeEntry(cacheKey: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey,
    url: `https://cdn.test/${cacheKey}`,
    filename: cacheKey,
    size: 100,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: 100,
    totalBytes: null,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
    swrExpiresAt: null,
    score: 1.0,
    accessCount: 1,
    pinned: false,
    ...overrides,
  };
}

const storage = () => new MemoryStorageAdapter();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ─── Read-through: cross-realm visibility ────────────────────

describe("indexCoherence.readThrough - cross-realm visibility", () => {
  it("sees another realm's create", async () => {
    const adapter = new Tier1IndexAdapter();
    const realmA = new MetadataStore(storage(), adapter);
    const realmB = new MetadataStore(storage(), adapter, undefined, { readThrough: true });
    await realmB.load(); // starts empty

    realmA.set("song", makeEntry("song"));
    await realmA.persist();

    expect(realmB.get("song")).toBeNull(); // plain get is memory-only
    const coherent = await realmB.getCoherent("song");
    expect(coherent?.cacheKey).toBe("song");
    expect(realmB.get("song")?.cacheKey).toBe("song"); // adopted locally
  });

  it("sees another realm's update", async () => {
    const adapter = new Tier1IndexAdapter();
    const realmA = new MetadataStore(storage(), adapter);
    const realmB = new MetadataStore(storage(), adapter, undefined, { readThrough: true });

    realmA.set("song", makeEntry("song", { pinned: false }));
    await realmA.persist();
    await realmB.load();
    expect(realmB.get("song")?.pinned).toBe(false);

    const updated = realmA.get("song")!;
    updated.pinned = true;
    realmA.set("song", updated);
    await realmA.persist();

    expect((await realmB.getCoherent("song"))?.pinned).toBe(true);
  });

  it("sees another realm's delete and drops the local copy", async () => {
    const adapter = new Tier1IndexAdapter();
    const realmA = new MetadataStore(storage(), adapter);
    const realmB = new MetadataStore(storage(), adapter, undefined, { readThrough: true });

    realmA.set("song", makeEntry("song"));
    await realmA.persist();
    await realmB.load();
    expect(realmB.get("song")).not.toBeNull();

    realmA.delete("song");
    await realmA.persist();

    expect(await realmB.getCoherent("song")).toBeNull();
    expect(realmB.get("song")).toBeNull();
    // The drop must not be re-persisted as a local removal (the other realm
    // already deleted the record) - no pending work.
    await realmB.persist();
    expect(adapter.entries.has("song")).toBe(false);
  });

  it("a locally-dirty key wins over the backend copy", async () => {
    const adapter = new Tier1IndexAdapter();
    const realmA = new MetadataStore(storage(), adapter);
    const realmB = new MetadataStore(storage(), adapter, undefined, { readThrough: true });

    realmA.set("song", makeEntry("song", { version: "old" }));
    await realmA.persist();
    await realmB.load();

    // Local un-flushed write is newer than the store - must not be clobbered.
    const mine = realmB.get("song")!;
    mine.version = "mine";
    realmB.set("song", mine);

    expect((await realmB.getCoherent("song"))?.version).toBe("mine");
  });

  it("adopting a backend parent preserves the LOCAL packed chunk table (per-chunk coherence deferred)", async () => {
    const adapter = new Tier1IndexAdapter();
    const realmA = new MetadataStore(storage(), adapter);
    const realmB = new MetadataStore(storage(), adapter, undefined, { readThrough: true });

    realmA.set("video", makeEntry("video", { videoEvictionMode: "chunk" }));
    await realmA.persist();
    await realmB.load();

    realmB.upsertChunkMeta("video", 0, 100);
    await realmB.persist();
    const localChunks = realmB.get("video")!.chunks!;
    expect(Object.keys(localChunks)).toHaveLength(1);

    // Realm A bumps the parent (no chunks in its copy of the record matters
    // not - B keeps its own table).
    const bumped = realmA.get("video")!;
    bumped.accessCount = 42;
    realmA.set("video", bumped);
    await realmA.persist();

    const adopted = await realmB.getCoherent("video");
    expect(adopted?.accessCount).toBe(42);
    expect(adopted?.chunks).toEqual(localChunks);
  });
});

// ─── staleMs gating ──────────────────────────────────────────

describe("indexCoherence.staleMs", () => {
  it("staleMs=0 consults the backend on every coherent read", async () => {
    const adapter = new Tier1IndexAdapter();
    const getEntry = vi.spyOn(adapter, "getEntry");
    const store = new MetadataStore(storage(), adapter, undefined, { readThrough: true });

    await store.getCoherent("k");
    await store.getCoherent("k");
    await store.getCoherent("k");
    expect(getEntry).toHaveBeenCalledTimes(3);
  });

  it("staleMs>0 re-reads only once the local copy is older than staleMs", async () => {
    vi.useFakeTimers();
    const adapter = new Tier1IndexAdapter();
    const getEntry = vi.spyOn(adapter, "getEntry");
    const store = new MetadataStore(storage(), adapter, undefined, {
      readThrough: true,
      staleMs: 5_000,
    });

    await store.getCoherent("k");
    await store.getCoherent("k"); // fresh - skipped
    expect(getEntry).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(6_000);
    await store.getCoherent("k"); // stale - re-read
    expect(getEntry).toHaveBeenCalledTimes(2);
  });
});

// ─── Capability gate + shared defaults ───────────────────────

describe("coherence capability gate & shared defaults", () => {
  it("readThrough on a blob backend is disabled (whole-index reparse per read)", () => {
    const store = new MetadataStore(storage(), undefined, undefined, { readThrough: true });
    expect(store.isReadThrough).toBe(false);
  });

  it("shared implies readThrough on a granular backend", () => {
    const store = new MetadataStore(storage(), new Tier1IndexAdapter(), undefined, {
      shared: true,
    });
    expect(store.isShared).toBe(true);
    expect(store.isReadThrough).toBe(true);
  });

  it("shared with an explicit readThrough:false stays memory-only on reads", () => {
    const store = new MetadataStore(storage(), new Tier1IndexAdapter(), undefined, {
      shared: true,
      readThrough: false,
    });
    expect(store.isShared).toBe(true);
    expect(store.isReadThrough).toBe(false);
  });
});

// ─── flushOnHidden ───────────────────────────────────────────

describe("indexPersistence.flushOnHidden", () => {
  function stubPage(visibilityState: "visible" | "hidden") {
    const docListeners = new Map<string, Set<() => void>>();
    const doc = {
      visibilityState,
      addEventListener: (t: string, fn: () => void) => {
        const set = docListeners.get(t) ?? new Set();
        set.add(fn);
        docListeners.set(t, set);
      },
      removeEventListener: (t: string, fn: () => void) => {
        docListeners.get(t)?.delete(fn);
      },
    };
    vi.stubGlobal("document", doc);
    return {
      doc,
      fire: (t: string) => { for (const fn of docListeners.get(t) ?? []) fn(); },
      count: (t: string) => docListeners.get(t)?.size ?? 0,
    };
  }

  it("hides ⇒ pending coalesced changes are flushed", async () => {
    const page = stubPage("visible");
    const adapter = new Tier1IndexAdapter();
    const store = new MetadataStore(storage(), adapter);

    store.set("song", makeEntry("song"));
    store.schedulePersist(); // coalesced - not yet in the adapter
    expect(adapter.entries.has("song")).toBe(false);

    (page.doc as { visibilityState: string }).visibilityState = "hidden";
    page.fire("visibilitychange");
    await vi.waitFor(() => expect(adapter.entries.has("song")).toBe(true));
    await store.dispose();
  });

  it("flushOnHidden:false installs no listener; dispose removes an installed one", async () => {
    const page = stubPage("visible");
    const off = new MetadataStore(storage(), new Tier1IndexAdapter(), { flushOnHidden: false });
    expect(page.count("visibilitychange")).toBe(0);
    await off.dispose();

    const on = new MetadataStore(storage(), new Tier1IndexAdapter());
    expect(page.count("visibilitychange")).toBe(1);
    await on.dispose();
    expect(page.count("visibilitychange")).toBe(0);
  });
});

// ─── MediaCache wiring ───────────────────────────────────────

describe("MediaCache coherence wiring", () => {
  it("has() reflects a cross-realm create via read-through", async () => {
    const adapter = new Tier1IndexAdapter();
    const sharedData = new MemoryStorageAdapter();
    const realmA = new MediaCache({ storage: sharedData, indexStorage: adapter });
    const realmB = new MediaCache({
      storage: sharedData,
      indexStorage: adapter,
      name: "b", // distinct namespace registration on the shared adapter
      indexCoherence: { readThrough: true },
    });

    try {
      // Namespaces isolate the two caches' keys, so emulate the other realm
      // by writing realm B's namespaced record straight to the shared index.
      await realmB.has("warmup"); // force init/load
      await adapter.putEntry(makeEntry("b::https://cdn.test/x", { url: "https://cdn.test/x" }));
      expect(await realmB.has("https://cdn.test/x")).toBe(true);
    } finally {
      realmA.destroy();
      realmB.destroy();
    }
  });

  it("shared:true turns local periodic sweeps off by default", async () => {
    const off = new MediaCache({
      storage: new MemoryStorageAdapter(),
      indexStorage: new Tier1IndexAdapter(),
      indexCoherence: { shared: true },
    });
    const on = new MediaCache({
      storage: new MemoryStorageAdapter(),
      indexStorage: new Tier1IndexAdapter(),
      name: "plain",
    });
    try {
      await off.has("x"); // force init
      await on.has("x");
      expect((off as any)._eviction.cleanupTimer).toBeNull();
      expect((on as any)._eviction.cleanupTimer).not.toBeNull();
    } finally {
      off.destroy();
      on.destroy();
    }
  });
});
