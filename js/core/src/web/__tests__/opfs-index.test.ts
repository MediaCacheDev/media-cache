// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { OPFSIndexAdapter } from "../storage/opfs-index.js";
import type { CacheEntry, ChunkMeta } from "../../types.js";

/** Minimal in-memory OPFS mock (mirrors opfs-storage.test.ts). */
function createOPFSMock() {
  class MockWritable {
    private buf = new Uint8Array(0);
    private pos = 0;
    constructor(private file: MockFile, keep: boolean) {
      const existing = keep ? file._get() : null;
      this.buf = existing ? new Uint8Array(existing.slice(0)) : new Uint8Array(0);
    }
    async seek(o: number) { this.pos = o; }
    async write(data: ArrayBuffer | Uint8Array | Blob) {
      let inc: Uint8Array;
      if (data instanceof Blob) inc = new Uint8Array(await data.arrayBuffer());
      else if (ArrayBuffer.isView(data)) inc = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      else inc = new Uint8Array(data);
      const end = this.pos + inc.byteLength;
      if (end > this.buf.byteLength) { const g = new Uint8Array(end); g.set(this.buf, 0); this.buf = g; }
      this.buf.set(inc, this.pos);
      this.pos = end;
    }
    async close() { this.file._set(this.buf.buffer as ArrayBuffer); }
  }
  class MockFile {
    kind = "file" as const;
    private data: ArrayBuffer | null = null;
    constructor(public name: string) {}
    _set(d: ArrayBuffer) { this.data = d; }
    _get() { return this.data; }
    async getFile() {
      if (this.data == null) throw new DOMException("nf", "NotFoundError");
      return new File([this.data], this.name);
    }
    async createWritable(o?: { keepExistingData?: boolean }) { return new MockWritable(this, o?.keepExistingData ?? false); }
  }
  class MockDir {
    kind = "directory" as const;
    private children = new Map<string, MockFile | MockDir>();
    constructor(public name: string) {}
    async getFileHandle(name: string, o?: { create?: boolean }) {
      const e = this.children.get(name);
      if (e && e.kind === "file") return e as MockFile;
      if (e) throw new DOMException("type", "TypeMismatchError");
      if (!o?.create) throw new DOMException("nf", "NotFoundError");
      const h = new MockFile(name); this.children.set(name, h); return h;
    }
    async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<MockDir> {
      const e = this.children.get(name);
      if (e && e.kind === "directory") return e as MockDir;
      if (e) throw new DOMException("type", "TypeMismatchError");
      if (!o?.create) throw new DOMException("nf", "NotFoundError");
      const h = new MockDir(name); this.children.set(name, h); return h;
    }
    async removeEntry(name: string) {
      if (!this.children.has(name)) throw new DOMException("nf", "NotFoundError");
      this.children.delete(name);
    }
    async *entries() { for (const e of this.children) yield e as [string, MockFile | MockDir]; }
    async *keys() { for (const k of this.children.keys()) yield k; }
  }
  const root = new MockDir("");
  Object.defineProperty(navigator, "storage", {
    value: { getDirectory: vi.fn().mockResolvedValue(root) },
    writable: true,
    configurable: true,
  });
  return { root };
}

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

describe("OPFSIndexAdapter", () => {
  let index: OPFSIndexAdapter;

  beforeEach(() => {
    createOPFSMock();
    index = new OPFSIndexAdapter({ directoryName: `idx-${Date.now()}-${Math.random()}` });
  });

  it("declares granular capabilities (tier 1 + tier 2)", () => {
    expect(index.capabilities.granularEntries).toBe(true);
    expect(index.capabilities.granularChunks).toBe(true);
  });

  // ── Tier 0 ──
  it("blob round-trips and handles arbitrary (namespaced/URL) keys", async () => {
    expect(await index.getBlob("v::https://cdn/x:signed-urls")).toBeNull();
    await index.setBlob("v::https://cdn/x:signed-urls", '{"a":1}');
    expect(await index.getBlob("v::https://cdn/x:signed-urls")).toBe('{"a":1}');
    await index.deleteBlob("v::https://cdn/x:signed-urls");
    expect(await index.getBlob("v::https://cdn/x:signed-urls")).toBeNull();
  });

  // ── Tier 1 ──
  it("putEntry / getEntry round-trips one record per key", async () => {
    await index.putEntry(makeEntry("a", { size: 42 }));
    const got = await index.getEntry("a");
    expect(got?.size).toBe(42);
    expect(got?.cacheKey).toBe("a");
  });

  it("putEntry overwrites in place (one file per key)", async () => {
    await index.putEntry(makeEntry("a", { size: 1 }));
    await index.putEntry(makeEntry("a", { size: 2 }));
    expect((await index.getEntry("a"))?.size).toBe(2);
    const all: CacheEntry[] = [];
    for await (const e of index.iterate()) all.push(e);
    expect(all.filter((e) => e.cacheKey === "a")).toHaveLength(1);
  });

  it("deleteEntry removes the record", async () => {
    await index.putEntry(makeEntry("a"));
    await index.deleteEntry("a");
    expect(await index.getEntry("a")).toBeNull();
  });

  it("iterate yields all entries with logical keys", async () => {
    await index.putEntry(makeEntry("https://a.com/x"));
    await index.putEntry(makeEntry("https://b.com/y"));
    const cacheKeys: string[] = [];
    for await (const e of index.iterate()) cacheKeys.push(e.cacheKey);
    expect(cacheKeys.sort()).toEqual(["https://a.com/x", "https://b.com/y"]);
  });

  it("iterate on an empty index yields nothing", async () => {
    const cacheKeys: string[] = [];
    for await (const e of index.iterate()) cacheKeys.push(e.cacheKey);
    expect(cacheKeys).toEqual([]);
  });

  // ── Tier 2 ──
  it("putChunk / getChunks / deleteChunk keyed per parent", async () => {
    const meta: ChunkMeta = { offset: 0, length: 10, lastAccessedAt: 1000, accessCount: 1, createdAt: 1000 };
    await index.putChunk("video", "0-10", meta);
    await index.putChunk("video", "10-20", { ...meta, offset: 10 });
    await index.putChunk("other", "0-10", meta);

    const chunks = await index.getChunks("video");
    expect(Object.keys(chunks).sort()).toEqual(["0-10", "10-20"]);
    expect(chunks["0-10"].length).toBe(10);
    expect((chunks as Record<string, unknown>)["chunkId"]).toBeUndefined();

    await index.deleteChunk("video", "0-10");
    expect(Object.keys(await index.getChunks("video"))).toEqual(["10-20"]);
    expect(Object.keys(await index.getChunks("other"))).toEqual(["0-10"]);
  });

  it("getChunks for an unknown parent returns {}", async () => {
    expect(await index.getChunks("nope")).toEqual({});
  });
});

// ── Layout option (hashed default; mirror/flat opt-in) ──
async function findFile(dir: any, name: string): Promise<boolean> {
  const subdirs: any[] = [];
  for await (const [n, h] of dir.entries()) {
    if (h.kind === "file") { if (n === name) return true; }
    else subdirs.push(h);
  }
  for (const sd of subdirs) if (await findFile(sd, name)) return true;
  return false;
}

describe.each(["hashed", "mirror", "flat"] as const)("OPFSIndexAdapter layout=%s", (layout) => {
  beforeEach(() => { createOPFSMock(); });

  it("entry + chunk round-trip", async () => {
    const idx = new OPFSIndexAdapter({ directoryName: `idx-${layout}-${Math.random()}`, layout });
    const cacheKey = "https://cdn.example.com/movie/master.m3u8";
    await idx.putEntry(makeEntry(cacheKey, { size: 7 }));
    expect((await idx.getEntry(cacheKey))?.size).toBe(7);

    const cacheKeys: string[] = [];
    for await (const e of idx.iterate()) cacheKeys.push(e.cacheKey);
    expect(cacheKeys).toContain(cacheKey);

    const meta: ChunkMeta = { offset: 0, length: 10, lastAccessedAt: 1, accessCount: 1, createdAt: 1 };
    await idx.putChunk("https://cdn.example.com/movie/video.mp4", "0-10", meta);
    expect(Object.keys(await idx.getChunks("https://cdn.example.com/movie/video.mp4"))).toEqual(["0-10"]);

    await idx.deleteEntry(cacheKey);
    expect(await idx.getEntry(cacheKey)).toBeNull();
  });
});

describe("OPFSIndexAdapter - mirror layout is human-readable on disk", () => {
  beforeEach(() => { createOPFSMock(); });

  it("writes entries under the sanitized URL path with the real basename", async () => {
    const dirName = `idx-mirror-${Math.random()}`;
    const idx = new OPFSIndexAdapter({ directoryName: dirName, layout: "mirror" });
    await idx.putEntry(makeEntry("https://cdn.example.com/movie/master.m3u8"));

    const root = await navigator.storage.getDirectory();
    const base = await (root as any).getDirectoryHandle(dirName);
    const entries = await base.getDirectoryHandle("entries");
    // The leaf file keeps the readable basename (not a hash).
    expect(await findFile(entries, "master.m3u8")).toBe(true);
  });
});
