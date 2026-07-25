/**
 * MetadataStore & IndexAdapter unit tests.
 *
 * Covers: CRUD, persistence, load/persist round-trip, namespace isolation,
 * legacy migration, corrupt JSON, eviction candidates, chunk helpers,
 * tag/pattern matching, createEntry defaults, streaming entry upsert.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MetadataStore } from "../metadata-store.js";
import { createLog, createRecordingLogger } from "../logging/index.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import {
  MemoryIndexAdapter,
  StorageBackedIndexAdapter,
} from "../index-storage.js";
import { createNamespacedIndexAdapter } from "../namespaced-storage.js";
import type { CacheEntry } from "../types.js";

// ─── Helpers ─────────────────────────────────────────────────

function makeStore(opts: { indexStorage?: InstanceType<typeof MemoryIndexAdapter> } = {}) {
  const storage = new MemoryStorageAdapter();
  const indexStorage = opts.indexStorage ?? new MemoryIndexAdapter();
  return {
    store: new MetadataStore(storage, indexStorage),
    indexStorage,
    storage,
  };
}

function makeEntry(key: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    key,
    url: `https://cdn.test/${key}`,
    filename: key,
    size: 100,
    contentType: "application/octet-stream",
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

// ─── IndexAdapter Tests ───────────────────────────────

describe("MemoryIndexAdapter", () => {
  it("getBlob returns null for missing key", async () => {
    const store = new MemoryIndexAdapter();
    expect(await store.getBlob("missing")).toBeNull();
  });

  it("setBlob then getBlob returns value", async () => {
    const store = new MemoryIndexAdapter();
    await store.setBlob("k1", "value1");
    expect(await store.getBlob("k1")).toBe("value1");
  });

  it("deleteBlob removes key", async () => {
    const store = new MemoryIndexAdapter();
    await store.setBlob("k1", "value1");
    await store.deleteBlob("k1");
    expect(await store.getBlob("k1")).toBeNull();
  });

  it("overwrite replaces value", async () => {
    const store = new MemoryIndexAdapter();
    await store.setBlob("k1", "v1");
    await store.setBlob("k1", "v2");
    expect(await store.getBlob("k1")).toBe("v2");
  });
});

describe("StorageBackedIndexAdapter", () => {
  it("round-trips string data through binary storage", async () => {
    const storage = new MemoryStorageAdapter();
    const index = new StorageBackedIndexAdapter(storage);

    await index.setBlob("test-key", "hello world");
    expect(await index.getBlob("test-key")).toBe("hello world");
  });

  it("handles UTF-8 strings", async () => {
    const storage = new MemoryStorageAdapter();
    const index = new StorageBackedIndexAdapter(storage);

    const unicodeStr = "日本語 emoji: 🎉 symbols: €£¥";
    await index.setBlob("unicode", unicodeStr);
    expect(await index.getBlob("unicode")).toBe(unicodeStr);
  });

  it("getBlob returns null for missing key", async () => {
    const storage = new MemoryStorageAdapter();
    const index = new StorageBackedIndexAdapter(storage);
    expect(await index.getBlob("nope")).toBeNull();
  });

  it("deleteBlob removes key from underlying storage", async () => {
    const storage = new MemoryStorageAdapter();
    const index = new StorageBackedIndexAdapter(storage);

    await index.setBlob("rm", "gone");
    await index.deleteBlob("rm");
    expect(await index.getBlob("rm")).toBeNull();
    expect(await storage.read("rm")).toBeNull();
  });
});

// ─── MetadataStore CRUD ──────────────────────────────────────

describe("MetadataStore — CRUD", () => {
  it("get returns null for missing key", () => {
    const { store } = makeStore();
    expect(store.get("x")).toBeNull();
  });

  it("set then get returns entry", () => {
    const { store } = makeStore();
    const entry = makeEntry("a");
    store.set("a", entry);
    expect(store.get("a")).toBe(entry);
  });

  it("has returns true after set", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a"));
    expect(store.has("a")).toBe(true);
  });

  it("has returns false before set", () => {
    const { store } = makeStore();
    expect(store.has("a")).toBe(false);
  });

  it("delete removes entry", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a"));
    store.delete("a");
    expect(store.get("a")).toBeNull();
    expect(store.has("a")).toBe(false);
  });

  it("getAll returns all entries", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a"));
    store.set("b", makeEntry("b"));
    const all = store.getAll();
    expect(all).toHaveLength(2);
    expect(all.map((e) => e.key).sort()).toEqual(["a", "b"]);
  });

  it("size reflects current count", () => {
    const { store } = makeStore();
    expect(store.size).toBe(0);
    store.set("a", makeEntry("a"));
    expect(store.size).toBe(1);
    store.set("b", makeEntry("b"));
    expect(store.size).toBe(2);
    store.delete("a");
    expect(store.size).toBe(1);
  });

  it("clear empties the store", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a"));
    store.set("b", makeEntry("b"));
    store.clear();
    expect(store.size).toBe(0);
    expect(store.getAll()).toEqual([]);
  });
});

// ─── Persistence ─────────────────────────────────────────────

describe("MetadataStore — persist / load", () => {
  it("round-trips entries through persist → load", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const s1 = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    s1.set("x", makeEntry("x", { etag: '"e1"', lastModified: "Mon, 01 Jan 2025 00:00:00 GMT" }));
    await s1.persist();

    const s2 = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    await s2.load();
    const loaded = s2.get("x");
    expect(loaded?.key).toBe("x");
    expect(loaded?.etag).toBe('"e1"');
    expect(loaded?.lastModified).toBe("Mon, 01 Jan 2025 00:00:00 GMT");
  });

  it("persist is a no-op when not dirty", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const spy = vi.spyOn(indexStorage, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    await store.persist();
    expect(spy).not.toHaveBeenCalled();
  });

  it("persist writes after set", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const spy = vi.spyOn(indexStorage, "setBlob");
    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    store.set("a", makeEntry("a"));
    await store.persist();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("persist writes after delete", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    store.set("a", makeEntry("a"));
    await store.persist();

    const spy = vi.spyOn(indexStorage, "setBlob");
    store.delete("a");
    await store.persist();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("persist writes after clear", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    store.set("a", makeEntry("a"));
    await store.persist();

    const spy = vi.spyOn(indexStorage, "setBlob");
    store.clear();
    await store.persist();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("load handles corrupt JSON gracefully (empty store)", async () => {
    const indexStorage = new MemoryIndexAdapter();
    await indexStorage.setBlob("__meta_index__", "NOT VALID JSON!!");

    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    await store.load();
    expect(store.size).toBe(0);
  });

  it("reports a corrupt index rather than resetting it silently", async () => {
    // Recovering here is correct; doing it invisibly is not. Losing an entire
    // index without a word is how a cache appears to "just be slow".
    const indexStorage = new MemoryIndexAdapter();
    await indexStorage.setBlob("__meta_index__", "NOT VALID JSON!!");
    const logger = createRecordingLogger();

    const store = new MetadataStore(
      new MemoryStorageAdapter(),
      indexStorage,
      undefined,
      undefined,
      createLog({ sink: logger, level: "warn" }),
    );
    await store.load();

    const record = logger.first("storage.corrupt");
    expect(record?.level).toBe("warn");
    expect(record?.context?.reason).toBe("index-unparseable");
    expect(record?.context?.error).toBeInstanceOf(Error);
  });

  it("reports an index option it cannot honour", async () => {
    // A blob adapter cannot do read-through, so the option is dropped. Silently
    // dropping it would leave the caller believing they had cross-realm coherence.
    const logger = createRecordingLogger();

    new MetadataStore(
      new MemoryStorageAdapter(),
      new MemoryIndexAdapter(),
      undefined,
      { readThrough: true },
      createLog({ sink: logger, level: "warn" }),
    );

    const record = logger.first("config.option_downgraded");
    expect(record?.context?.field).toBe("indexCoherence.readThrough");
    expect(record?.context?.reason).toBe("adapter-not-granular");
  });

  it("stays silent about all of this at the default level", async () => {
    const indexStorage = new MemoryIndexAdapter();
    await indexStorage.setBlob("__meta_index__", "NOT VALID JSON!!");
    const logger = createRecordingLogger();

    const store = new MetadataStore(
      new MemoryStorageAdapter(),
      indexStorage,
      undefined,
      undefined,
      createLog({ sink: logger, level: "silent" }),
    );
    await store.load();

    expect(logger.records).toHaveLength(0);
  });

  it("load handles empty storage (no data)", async () => {
    const store = new MetadataStore(new MemoryStorageAdapter(), new MemoryIndexAdapter());
    await store.load();
    expect(store.size).toBe(0);
  });

  it("load defaults missing score/accessCount/pinned fields", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const partial = makeEntry("old");
    delete (partial as any).score;
    delete (partial as any).accessCount;
    delete (partial as any).pinned;
    await indexStorage.setBlob("__meta_index__", JSON.stringify([partial]));

    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    await store.load();
    const loaded = store.get("old")!;
    expect(loaded.score).toBe(0);
    expect(loaded.accessCount).toBe(0);
    expect(loaded.pinned).toBe(false);
  });

  it("preserves the packed chunk table through persist/load", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const s1 = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    s1.set(
      "video.mp4",
      makeEntry("video.mp4", { evictionGranularity: "chunk" }),
    );
    s1.upsertChunkMeta("video.mp4", 0, 1024, 111, 60);
    s1.upsertChunkMeta("video.mp4", 1024, 2048, 222);
    await s1.persist();

    const s2 = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    await s2.load();
    const loaded = s2.get("video.mp4")!;
    expect(Object.keys(loaded.chunks ?? {}).sort()).toEqual([
      "0-1024",
      "1024-2048",
    ]);
    expect(loaded.chunks!["0-1024"].ttl).toBe(60);
    expect(loaded.chunks!["0-1024"].offset).toBe(0);
    expect(loaded.chunks!["1024-2048"].length).toBe(1024);
  });

  it("drops legacy per-chunk child rows at load (pre-release clean break)", async () => {
    const indexStorage = new MemoryIndexAdapter();
    const legacyRows = [
      makeEntry("video.mp4", { evictionGranularity: "chunk" }),
      makeEntry("video.mp4:range:0-1024", {
        parentKey: "video.mp4",
        chunkStart: 0,
        chunkEnd: 1024,
      }),
    ];
    await indexStorage.setBlob("__meta_index__", JSON.stringify(legacyRows));

    const store = new MetadataStore(new MemoryStorageAdapter(), indexStorage);
    await store.load();
    expect(store.has("video.mp4")).toBe(true);
    expect(store.has("video.mp4:range:0-1024")).toBe(false);
  });
});

// ─── Namespace Isolation & Legacy Migration ──────────────────

describe("MetadataStore — namespace isolation (adapter-level)", () => {
  // Namespacing moved out of MetadataStore (design §9.2): the store always uses
  // the plain logical index key, and isolation is provided by wrapping the
  // index adapter with `createNamespacedIndexAdapter`.
  it("indexKey is always the plain logical key", () => {
    const { store } = makeStore();
    expect(store.indexKey).toBe("__meta_index__");
  });

  it("namespaced index adapters isolate two stores sharing one backend", async () => {
    const shared = new MemoryIndexAdapter();
    const s1 = new MetadataStore(new MemoryStorageAdapter(), createNamespacedIndexAdapter(shared, "cache-a"));
    const s2 = new MetadataStore(new MemoryStorageAdapter(), createNamespacedIndexAdapter(shared, "cache-b"));

    s1.set("shared-key", makeEntry("shared-key", { size: 111 }));
    await s1.persist();

    s2.set("shared-key", makeEntry("shared-key", { size: 222 }));
    await s2.persist();

    const reloaded1 = new MetadataStore(new MemoryStorageAdapter(), createNamespacedIndexAdapter(shared, "cache-a"));
    await reloaded1.load();
    expect(reloaded1.get("shared-key")?.size).toBe(111);

    const reloaded2 = new MetadataStore(new MemoryStorageAdapter(), createNamespacedIndexAdapter(shared, "cache-b"));
    await reloaded2.load();
    expect(reloaded2.get("shared-key")?.size).toBe(222);

    // Each lands at a distinct prefixed key under the shared backend.
    expect(await shared.getBlob("cache-a::__meta_index__")).not.toBeNull();
    expect(await shared.getBlob("cache-b::__meta_index__")).not.toBeNull();
  });
});

// ─── createEntry ─────────────────────────────────────────────

describe("MetadataStore — createEntry", () => {
  it("sets all default fields", () => {
    const { store } = makeStore();
    const entry = store.createEntry("k", "https://x.com/k", "k.dat");

    expect(entry.key).toBe("k");
    expect(entry.url).toBe("https://x.com/k");
    expect(entry.filename).toBe("k.dat");
    expect(entry.size).toBe(0);
    expect(entry.contentType).toBeNull();
    expect(entry.etag).toBeNull();
    expect(entry.lastModified).toBeNull();
    expect(entry.expiresAt).toBeNull();
    expect(entry.ttl).toBeNull();
    expect(entry.strategy).toBe("cache-first");
    expect(entry.tags).toEqual([]);
    expect(entry.version).toBeNull();
    expect(entry.storedHash).toBeNull();
    expect(entry.headers).toEqual({});
    expect(entry.bytesReceived).toBe(0);
    expect(entry.totalBytes).toBeNull();
    expect(entry.complete).toBe(true);
    expect(entry.stale).toBe(false);
    expect(entry.signedUrlExpiresAt).toBeNull();
    expect(entry.score).toBe(1.0);
    expect(entry.accessCount).toBe(1);
    expect(entry.pinned).toBe(false);
  });

  it("sets TTL and expiresAt from options", () => {
    const { store } = makeStore();
    const before = Date.now();
    const entry = store.createEntry("k", "u", "f", { ttl: 60 });

    expect(entry.ttl).toBe(60);
    expect(entry.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(entry.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("null TTL means no expiration", () => {
    const { store } = makeStore();
    const entry = store.createEntry("k", "u", "f", { ttl: null });
    expect(entry.expiresAt).toBeNull();
    expect(entry.ttl).toBeNull();
  });

  it("applies optional fields", () => {
    const { store } = makeStore();
    const entry = store.createEntry("k", "u", "f", {
      strategy: "network-first",
      tags: ["video", "hd"],
      version: "2.0",
      contentType: "video/mp4",
      size: 5000,
      totalBytes: 10000,
      headers: { "x-custom": "yes" },
      signedUrlExpiresAt: 1234567890,
    });

    expect(entry.strategy).toBe("network-first");
    expect(entry.tags).toEqual(["video", "hd"]);
    expect(entry.version).toBe("2.0");
    expect(entry.contentType).toBe("video/mp4");
    expect(entry.size).toBe(5000);
    expect(entry.bytesReceived).toBe(5000);
    expect(entry.totalBytes).toBe(10000);
    expect(entry.headers).toEqual({ "x-custom": "yes" });
    expect(entry.signedUrlExpiresAt).toBe(1234567890);
  });
});

// ─── markStale / getExpired ──────────────────────────────────

describe("MetadataStore — markStale & getExpired", () => {
  it("markStale sets stale flag", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a", { stale: false }));
    store.markStale("a");
    expect(store.get("a")!.stale).toBe(true);
  });

  it("markStale on missing key is a no-op", () => {
    const { store } = makeStore();
    expect(() => store.markStale("missing")).not.toThrow();
  });

  it("getExpired returns entries past expiresAt", () => {
    const { store } = makeStore();
    const now = Date.now();
    store.set("expired", makeEntry("expired", { expiresAt: now - 1000 }));
    store.set("fresh", makeEntry("fresh", { expiresAt: now + 60_000 }));
    store.set("no-ttl", makeEntry("no-ttl", { expiresAt: null }));

    const expired = store.getExpired(now);
    expect(expired).toHaveLength(1);
    expect(expired[0].key).toBe("expired");
  });

  it("getExpired returns empty when nothing is expired", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a", { expiresAt: Date.now() + 99999 }));
    expect(store.getExpired()).toHaveLength(0);
  });
});

// ─── getByTag / getByPattern ─────────────────────────────────

describe("MetadataStore — getByTag & getByPattern", () => {
  let store: MetadataStore;

  beforeEach(() => {
    ({ store } = makeStore());
    store.set("img1", makeEntry("img1", { tags: ["image", "hd"] }));
    store.set("img2", makeEntry("img2", { tags: ["image"] }));
    store.set("vid1", makeEntry("vid1", { tags: ["video", "hd"] }));
    store.set("doc1", makeEntry("doc1", { tags: [] }));
  });

  it("getByTag returns matching entries", () => {
    expect(store.getByTag("image").map((e) => e.key).sort()).toEqual(["img1", "img2"]);
    expect(store.getByTag("hd").map((e) => e.key).sort()).toEqual(["img1", "vid1"]);
  });

  it("getByTag returns empty for non-existent tag", () => {
    expect(store.getByTag("audio")).toEqual([]);
  });

  it("getByPattern matches keys with wildcard", () => {
    const results = store.getByPattern("img*");
    expect(results.map((e) => e.key).sort()).toEqual(["img1", "img2"]);
  });

  it("getByPattern matches URLs too", () => {
    const results = store.getByPattern("*/vid1");
    expect(results).toHaveLength(1);
    expect(results[0].key).toBe("vid1");
  });

  it("getByPattern with RegExp", () => {
    const results = store.getByPattern(/^vid/);
    expect(results).toHaveLength(1);
    expect(results[0].key).toBe("vid1");
  });
});

// ─── updateLastAccess ────────────────────────────────────────

describe("MetadataStore — updateLastAccess", () => {
  it("updates lastAccessedAt and accessCount", () => {
    const { store } = makeStore();
    const entry = makeEntry("a", { lastAccessedAt: 1000, accessCount: 1 });
    store.set("a", entry);

    store.updateLastAccess("a");

    const updated = store.get("a")!;
    expect(updated.lastAccessedAt).toBeGreaterThan(1000);
    expect(updated.accessCount).toBe(2);
  });

  it("propagates access to parent", () => {
    const { store } = makeStore();
    const parent = makeEntry("parent", { lastAccessedAt: 1000 });
    const child = makeEntry("child", { parentKey: "parent", lastAccessedAt: 1000 });
    store.set("parent", parent);
    store.set("child", child);

    store.updateLastAccess("child");

    expect(store.get("parent")!.lastAccessedAt).toBeGreaterThan(1000);
  });

  it("missing key is a no-op", () => {
    const { store } = makeStore();
    expect(() => store.updateLastAccess("missing")).not.toThrow();
  });

  it("uses eviction policy onAccess when policy is set", () => {
    const { store } = makeStore();
    const entry = makeEntry("a");
    store.set("a", entry);

    const mockPolicy = {
      type: "lru" as const,
      onAccess: vi.fn((e: CacheEntry, _now: number) => { e.score = 42; }),
      getEvictionCandidates: vi.fn((all: CacheEntry[]) => all),
    };
    store.setEvictionPolicy(mockPolicy);

    store.updateLastAccess("a");
    expect(mockPolicy.onAccess).toHaveBeenCalledTimes(1);
    expect(store.get("a")!.score).toBe(42);
  });
});

// ─── upsertStreamingEntry ────────────────────────────────────

describe("MetadataStore — upsertStreamingEntry", () => {
  it("creates new entry when key does not exist", () => {
    const { store } = makeStore();
    store.upsertStreamingEntry("video.mp4", "https://cdn.test/video.mp4", 10_000_000);

    const entry = store.get("video.mp4")!;
    expect(entry.key).toBe("video.mp4");
    expect(entry.totalBytes).toBe(10_000_000);
    expect(entry.size).toBe(0);
  });

  it("updates totalBytes on existing entry", () => {
    const { store } = makeStore();
    store.upsertStreamingEntry("v", "u", null);
    store.upsertStreamingEntry("v", "u", 5000);

    expect(store.get("v")!.totalBytes).toBe(5000);
  });

  it("does not overwrite totalBytes with null", () => {
    const { store } = makeStore();
    store.upsertStreamingEntry("v", "u", 5000);
    store.upsertStreamingEntry("v", "u", null);

    expect(store.get("v")!.totalBytes).toBe(5000);
  });

  it("sets evictionGranularity and chunkType on new entry", () => {
    const { store } = makeStore();
    store.upsertStreamingEntry("v", "u", null, {
      evictionGranularity: "chunk",
      chunkType: "progressive",
    });

    const entry = store.get("v")!;
    expect(entry.evictionGranularity).toBe("chunk");
    expect(entry.chunkType).toBe("progressive");
  });

  it("does not overwrite existing evictionGranularity", () => {
    const { store } = makeStore();
    store.upsertStreamingEntry("v", "u", null, { evictionGranularity: "chunk" });
    store.upsertStreamingEntry("v", "u", null, { evictionGranularity: "video" });

    expect(store.get("v")!.evictionGranularity).toBe("chunk");
  });
});

// ─── Chunk Helpers ───────────────────────────────────────────

describe("MetadataStore — chunk helpers (packed table, §9)", () => {
  let store: MetadataStore;

  beforeEach(() => {
    ({ store } = makeStore());
    store.set("video", makeEntry("video", { evictionGranularity: "chunk" }));
    // Packed table is the single source of truth — no per-chunk child rows.
    store.upsertChunkMeta("video", 0, 100);
    store.upsertChunkMeta("video", 100, 300);
    store.upsertChunkMeta("video", 300, 600);
    store.set("other", makeEntry("other"));
  });

  it("getChunks synthesizes rows from the packed table sorted by offset", () => {
    const chunks = store.getChunks("video");
    expect(chunks.map((c) => c.key)).toEqual([
      "video:range:0-100",
      "video:range:100-300",
      "video:range:300-600",
    ]);
    expect(chunks.map((c) => c.size)).toEqual([100, 200, 300]);
    expect(chunks.every((c) => c.parentKey === "video")).toBe(true);
    expect(chunks[1].chunkStart).toBe(100);
    expect(chunks[1].chunkEnd).toBe(300);
  });

  it("getChunks returns empty for non-parent", () => {
    expect(store.getChunks("other")).toEqual([]);
  });

  it("synthesized chunk rows do NOT live in the index map", () => {
    expect(store.has("video:range:0-100")).toBe(false);
    expect(store.size).toBe(2); // video + other only
  });

  it("removeChunks drops the whole packed table", () => {
    store.removeChunks("video");
    expect(store.getChunks("video")).toEqual([]);
    expect(store.get("video")!.chunks).toBeUndefined();
    expect(store.has("video")).toBe(true);
  });

  it("getAllTopLevel / getTopLevelCount see one entry per video", () => {
    const top = store.getAllTopLevel();
    expect(top.map((e) => e.key).sort()).toEqual(["other", "video"]);
    expect(store.getTopLevelCount()).toBe(2);
  });
});

// ─── aggregateParent ─────────────────────────────────────────

describe("MetadataStore — aggregateParent (packed table)", () => {
  it("aggregates chunk sizes into parent", () => {
    const { store } = makeStore();
    const video = makeEntry("video", { totalBytes: 600, evictionGranularity: "chunk" });
    video.chunks = {
      "0-200": { offset: 0, length: 200, lastAccessedAt: 1, accessCount: 2, score: 1, createdAt: 1 },
      "200-600": { offset: 200, length: 400, lastAccessedAt: 1, accessCount: 3, score: 2, createdAt: 1 },
    };
    store.set("video", video);

    const agg = store.aggregateParent("video")!;
    expect(agg.size).toBe(600);
    expect(agg.bytesReceived).toBe(600);
    expect(agg.complete).toBe(true);
    expect(agg.accessCount).toBe(5);
    expect(agg.score).toBe(3);
  });

  it("returns null for missing parent", () => {
    const { store } = makeStore();
    expect(store.aggregateParent("missing")).toBeNull();
  });

  it("reports incomplete when totalBytes not reached", () => {
    const { store } = makeStore();
    store.set("video", makeEntry("video", { totalBytes: 1000 }));
    store.upsertChunkMeta("video", 0, 300);

    const agg = store.aggregateParent("video")!;
    expect(agg.complete).toBe(false);
    expect(agg.size).toBe(300);
  });

  it("reports incomplete when totalBytes is null", () => {
    const { store } = makeStore();
    store.set("video", makeEntry("video", { totalBytes: null }));
    store.upsertChunkMeta("video", 0, 300);

    const agg = store.aggregateParent("video")!;
    expect(agg.complete).toBe(false);
  });

  it("uses max lastAccessedAt from parent and chunks", () => {
    const { store } = makeStore();
    store.set("video", makeEntry("video", { lastAccessedAt: 100 }));
    store.upsertChunkMeta("video", 0, 10, 50);
    store.upsertChunkMeta("video", 10, 20, 200);

    const agg = store.aggregateParent("video")!;
    expect(agg.lastAccessedAt).toBe(200);
  });
});

// ─── getEvictionCandidates ───────────────────────────────────

describe("MetadataStore — getEvictionCandidates", () => {
  it("excludes pinned entries", () => {
    const { store } = makeStore();
    store.set("pinned", makeEntry("pinned", { pinned: true, lastAccessedAt: 1 }));
    store.set("normal", makeEntry("normal", { lastAccessedAt: 1 }));

    const candidates = store.getEvictionCandidates(10);
    expect(candidates.map((e) => e.key)).toEqual(["normal"]);
  });

  it("excludes chunk-mode parents (packed-table chunks are candidates instead)", () => {
    const { store } = makeStore();
    store.set("video", makeEntry("video", { evictionGranularity: "chunk", lastAccessedAt: 1 }));
    store.upsertChunkMeta("video", 0, 100, 1);

    const candidates = store.getEvictionCandidates(10);
    expect(candidates.map((e) => e.key)).toEqual(["video:range:0-100"]);
    expect(candidates[0].parentKey).toBe("video");
  });

  it("excludes chunks when parent is pinned", () => {
    const { store } = makeStore();
    store.set("video", makeEntry("video", { evictionGranularity: "chunk", pinned: true }));
    store.upsertChunkMeta("video", 0, 100);

    expect(store.getEvictionCandidates(10)).toEqual([]);
  });

  it("excludes chunks when parent is protected (in-flight)", () => {
    const { store } = makeStore();
    store.set("video", makeEntry("video", { evictionGranularity: "chunk" }));
    store.upsertChunkMeta("video", 0, 100);

    expect(store.getEvictionCandidates(10, (k) => k === "video")).toEqual([]);
  });

  it("sorts by lastAccessedAt (LRU) by default", () => {
    const { store } = makeStore();
    store.set("old", makeEntry("old", { lastAccessedAt: 100 }));
    store.set("new", makeEntry("new", { lastAccessedAt: 300 }));
    store.set("mid", makeEntry("mid", { lastAccessedAt: 200 }));

    const candidates = store.getEvictionCandidates(10);
    expect(candidates.map((e) => e.key)).toEqual(["old", "mid", "new"]);
  });

  it("respects count limit", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a", { lastAccessedAt: 1 }));
    store.set("b", makeEntry("b", { lastAccessedAt: 2 }));
    store.set("c", makeEntry("c", { lastAccessedAt: 3 }));

    expect(store.getEvictionCandidates(2)).toHaveLength(2);
  });

  it("delegates to eviction policy when set", () => {
    const { store } = makeStore();
    store.set("a", makeEntry("a"));
    store.set("b", makeEntry("b"));

    const mockPolicy = {
      type: "lru" as const,
      onAccess: vi.fn(),
      getEvictionCandidates: vi.fn((all: CacheEntry[]) =>
        [...all].reverse(),
      ),
    };
    store.setEvictionPolicy(mockPolicy);

    const candidates = store.getEvictionCandidates(10);
    expect(mockPolicy.getEvictionCandidates).toHaveBeenCalledTimes(1);
    expect(candidates).toHaveLength(2);
  });
});
