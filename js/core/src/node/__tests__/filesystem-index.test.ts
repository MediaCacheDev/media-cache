import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readdir, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemIndexAdapter } from "../filesystem-index.js";
import { FilesystemStorageAdapter } from "../filesystem-storage.js";
import type { CacheEntry, ChunkMeta, StorageLayout } from "../../types.js";

function makeEntry(cacheKey: string, overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey, url: `https://cdn.test/${cacheKey}`, filename: cacheKey, size: 100,
    contentType: "application/octet-stream", etag: null, lastModified: null,
    createdAt: Date.now(), lastAccessedAt: Date.now(), expiresAt: null, ttl: null,
    strategy: "cache-first", tags: [], version: null, storedHash: null, headers: {},
    bytesReceived: 100, totalBytes: null, complete: true, stale: false,
    signedUrlExpiresAt: null, swrExpiresAt: null, score: 1.0, accessCount: 1, pinned: false,
    ...overrides,
  };
}

const chunk = (overrides: Partial<ChunkMeta> = {}): ChunkMeta => ({
  offset: 0, length: 10, lastAccessedAt: 1, accessCount: 1, createdAt: 1, ...overrides,
});

describe("FilesystemIndexAdapter", () => {
  let dir: string;
  let index: FilesystemIndexAdapter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-index-"));
    index = new FilesystemIndexAdapter({ directory: dir });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("declares granular capabilities (tier 1 + tier 2)", () => {
    expect(index.capabilities.granularEntries).toBe(true);
    expect(index.capabilities.granularChunks).toBe(true);
  });

  describe("tier 0 - blobs", () => {
    it("round-trips a string", async () => {
      await index.setBlob("k", "hello");
      expect(await index.getBlob("k")).toBe("hello");
    });

    it("returns null for a missing blob", async () => {
      expect(await index.getBlob("nope")).toBeNull();
    });

    it("deletes", async () => {
      await index.setBlob("k", "v");
      await index.deleteBlob("k");
      expect(await index.getBlob("k")).toBeNull();
    });

    it("keeps namespaced keys distinct", async () => {
      await index.setBlob("a::__meta_index__", "A");
      await index.setBlob("b::__meta_index__", "B");
      expect(await index.getBlob("a::__meta_index__")).toBe("A");
      expect(await index.getBlob("b::__meta_index__")).toBe("B");
    });
  });

  describe("tier 1 - entries", () => {
    it("round-trips an entry", async () => {
      const entry = makeEntry("https://cdn.test/a.jpg", { size: 4242 });
      await index.putEntry(entry);
      expect(await index.getEntry("https://cdn.test/a.jpg")).toEqual(entry);
    });

    it("returns null for a missing entry", async () => {
      expect(await index.getEntry("ghost")).toBeNull();
    });

    it("overwrites in place rather than accumulating files", async () => {
      const cacheKey = "https://cdn.test/a.jpg";
      await index.putEntry(makeEntry(cacheKey, { accessCount: 1 }));
      await index.putEntry(makeEntry(cacheKey, { accessCount: 2 }));

      expect((await index.getEntry(cacheKey))!.accessCount).toBe(2);
      expect(await readdir(join(dir, "entries"))).toHaveLength(1);
    });

    it("deletes one entry without touching its neighbours", async () => {
      await index.putEntry(makeEntry("a"));
      await index.putEntry(makeEntry("b"));
      await index.deleteEntry("a");

      expect(await index.getEntry("a")).toBeNull();
      expect(await index.getEntry("b")).not.toBeNull();
    });

    it("iterates every entry", async () => {
      await index.putEntry(makeEntry("https://cdn.test/a.jpg"));
      await index.putEntry(makeEntry("https://cdn.test/b.jpg"));
      await index.putEntry(makeEntry("https://cdn.test/c.jpg"));

      const seen: string[] = [];
      for await (const e of index.iterate()) seen.push(e.cacheKey);

      expect(seen.sort()).toEqual([
        "https://cdn.test/a.jpg",
        "https://cdn.test/b.jpg",
        "https://cdn.test/c.jpg",
      ]);
    });

    it("iterates nothing on a fresh index", async () => {
      const seen: CacheEntry[] = [];
      for await (const e of index.iterate()) seen.push(e);
      expect(seen).toEqual([]);
    });

    it("does not yield blobs or chunks from iterate()", async () => {
      await index.setBlob("some-blob", "not an entry");
      await index.putChunk("parent", "0", chunk());
      await index.putEntry(makeEntry("real"));

      const seen: string[] = [];
      for await (const e of index.iterate()) seen.push(e.cacheKey);
      expect(seen).toEqual(["real"]);
    });

    it("skips a corrupt record instead of failing the whole load", async () => {
      await index.putEntry(makeEntry("good"));
      await mkdir(join(dir, "entries"), { recursive: true });
      await writeFile(join(dir, "entries", "corrupt-record"), "{ not json");

      const seen: string[] = [];
      for await (const e of index.iterate()) seen.push(e.cacheKey);
      expect(seen).toEqual(["good"]);
    });
  });

  describe("tier 2 - chunks", () => {
    it("round-trips chunks for a parent", async () => {
      await index.putChunk("video", "0", chunk({ length: 10 }));
      await index.putChunk("video", "1", chunk({ length: 20 }));

      const chunks = await index.getChunks("video");
      expect(Object.keys(chunks).sort()).toEqual(["0", "1"]);
      expect(chunks["1"].length).toBe(20);
    });

    it("returns an empty table for a parent with no chunks", async () => {
      expect(await index.getChunks("nothing")).toEqual({});
    });

    it("deletes one chunk without disturbing siblings", async () => {
      await index.putChunk("video", "0", chunk());
      await index.putChunk("video", "1", chunk());
      await index.deleteChunk("video", "0");

      expect(Object.keys(await index.getChunks("video"))).toEqual(["1"]);
    });

    it("keeps two parents' chunks apart", async () => {
      await index.putChunk("a", "0", chunk({ length: 1 }));
      await index.putChunk("b", "0", chunk({ length: 2 }));

      expect((await index.getChunks("a"))["0"].length).toBe(1);
      expect((await index.getChunks("b"))["0"].length).toBe(2);
    });

    it("does not round-trip chunkId into the metadata payload", async () => {
      await index.putChunk("video", "7", chunk({ length: 5 }));
      const meta = (await index.getChunks("video"))["7"];
      expect(meta).not.toHaveProperty("chunkId");
    });
  });

  describe("layouts", () => {
    for (const layout of ["mirror", "hashed", "flat"] as StorageLayout[]) {
      it(`round-trips URL keys under ${layout}`, async () => {
        const scoped = new FilesystemIndexAdapter({ directory: join(dir, layout), layout });
        const a = "https://cdn.test/movie/master.m3u8";
        const b = "https://cdn.test/other/master.m3u8";
        await scoped.putEntry(makeEntry(a, { size: 1 }));
        await scoped.putEntry(makeEntry(b, { size: 2 }));

        expect((await scoped.getEntry(a))!.size).toBe(1);
        expect((await scoped.getEntry(b))!.size).toBe(2);
      });
    }

    it("survives a key longer than the filename limit", async () => {
      const scoped = new FilesystemIndexAdapter({ directory: join(dir, "long"), layout: "mirror" });
      const cacheKey = `https://cdn.test/${"x".repeat(400)}.jpg`;
      await scoped.putEntry(makeEntry(cacheKey, { size: 9 }));
      expect((await scoped.getEntry(cacheKey))!.size).toBe(9);
    });
  });

  describe("concurrency", () => {
    it("serialises concurrent writes to one key", async () => {
      const cacheKey = "https://cdn.test/hot.jpg";
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => index.putEntry(makeEntry(cacheKey, { accessCount: i }))),
      );
      // Whichever won, the record must be readable rather than half-written.
      expect(await index.getEntry(cacheKey)).not.toBeNull();
      expect(await readdir(join(dir, "entries"))).toHaveLength(1);
    });

    it("handles concurrent writes to distinct keys", async () => {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => index.putEntry(makeEntry(`key-${i}`))),
      );
      const seen: string[] = [];
      for await (const e of index.iterate()) seen.push(e.cacheKey);
      expect(seen).toHaveLength(20);
    });
  });
});

describe("FilesystemStorageAdapter.createIndexAdapter", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mc-fs-companion-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}-index`, { recursive: true, force: true });
  });

  it("returns a granular index so the core stops rewriting the whole index per flush", () => {
    const storage = new FilesystemStorageAdapter({ directory: dir });
    const index = storage.createIndexAdapter();

    expect(index).toBeInstanceOf(FilesystemIndexAdapter);
    expect(index.capabilities.granularEntries).toBe(true);
    expect(index.capabilities.granularChunks).toBe(true);
  });

  it("keeps index records out of the data directory", async () => {
    const storage = new FilesystemStorageAdapter({ directory: join(dir, "data") });
    const index = storage.createIndexAdapter();

    await storage.write("https://cdn.test/a.jpg", new ArrayBuffer(4));
    await index.putEntry!(makeEntry("https://cdn.test/a.jpg"));

    // The index must not show up as an orphaned payload to sync().
    expect(await storage.listCacheKeys()).toEqual(["https://cdn.test/a.jpg"]);
    expect(await readdir(join(dir, "data-index"))).toContain("entries");
  });
});
