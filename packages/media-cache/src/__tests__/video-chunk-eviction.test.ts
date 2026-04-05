import { describe, it, expect, beforeEach } from "vitest";
import { MetadataStore } from "../metadata-store.js";
import { EvictionManager } from "../eviction.js";
import { RangeStore } from "../range-store.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { PluginRunner } from "../plugin-runner.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { CacheEntryMetadata } from "../types.js";

/**
 * Integration tests for the RangeStore ↔ MetadataStore bridge.
 *
 * Verifies that video byte-range fragments written via RangeStore are
 * tracked as MetadataStore chunk entries, enabling chunk-level eviction
 * to act on real video data.
 */

const RANGE_PREFIX = ":range:";

function makeChunkKey(parentKey: string, start: number, end: number): string {
  return `${parentKey}${RANGE_PREFIX}${start}-${end}`;
}

function createChunkEntry(
  parentKey: string,
  start: number,
  end: number,
  chunkIndex: number
): CacheEntryMetadata {
  const key = makeChunkKey(parentKey, start, end);
  const now = Date.now();
  return {
    key,
    url: parentKey,
    filename: key,
    size: end - start,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: now,
    lastAccessedAt: now,
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    integrity: null,
    storedHash: null,
    headers: {},
    bytesReceived: end - start,
    totalBytes: null,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
    score: 1.0,
    accessCount: 1,
    pinned: false,
    parentKey,
    chunkIndex,
    chunkStart: start,
    chunkEnd: end,
  };
}

function createParentEntry(
  key: string,
  totalSize: number | null
): CacheEntryMetadata {
  const now = Date.now();
  return {
    key,
    url: key,
    filename: key,
    size: 0,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: now,
    lastAccessedAt: now,
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    integrity: null,
    storedHash: null,
    headers: {},
    bytesReceived: 0,
    totalBytes: totalSize,
    complete: false,
    stale: false,
    signedUrlExpiresAt: null,
    score: 1.0,
    accessCount: 1,
    pinned: false,
    evictionGranularity: "chunk",
    chunkType: "progressive",
  };
}

describe("Video chunk eviction — RangeStore ↔ MetadataStore bridge", () => {
  let storage: MemoryStorageAdapter;
  let metadata: MetadataStore;
  let rangeStore: RangeStore;
  let emitter: CacheEventEmitter;
  let plugins: PluginRunner;
  let eviction: EvictionManager;

  const VIDEO_KEY = "https://cdn.example.com/video.mp4";
  const TOTAL_SIZE = 4 * 1024 * 1024; // 4MB
  const CHUNK_SIZE = 1024 * 1024; // 1MB

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    metadata = new MetadataStore(storage);
    rangeStore = new RangeStore(storage);
    emitter = new CacheEventEmitter();
    plugins = new PluginRunner([]);
    eviction = new EvictionManager(
      storage,
      metadata,
      emitter,
      plugins,
      TOTAL_SIZE * 2,
      null,
      "lru",
      undefined,
      undefined,
      undefined,
      async (parentKey, chunkStart, chunkEnd) => {
        await rangeStore.deleteRange(parentKey, chunkStart, chunkEnd);
      },
    );
  });

  async function writeVideoChunks(count: number): Promise<void> {
    const parent = createParentEntry(VIDEO_KEY, TOTAL_SIZE);
    metadata.set(VIDEO_KEY, parent);

    for (let i = 0; i < count; i++) {
      const start = i * CHUNK_SIZE;
      const end = start + CHUNK_SIZE;
      const data = new ArrayBuffer(CHUNK_SIZE);
      new Uint8Array(data).fill(i + 1);

      await rangeStore.writeRange(VIDEO_KEY, start, data);

      const chunk = createChunkEntry(VIDEO_KEY, start, end, i);
      metadata.set(chunk.key, chunk);
    }

    // Update parent size to reflect total stored bytes (mirrors aggregateParent)
    const p = metadata.get(VIDEO_KEY)!;
    p.size = count * CHUNK_SIZE;
    p.bytesReceived = p.size;
    p.complete = p.totalBytes != null && p.size >= p.totalBytes;
    metadata.set(VIDEO_KEY, p);
  }

  // ─── Chunk metadata entries ────────────────────────────────

  it("chunk metadata entries have correct parentKey and byte ranges", async () => {
    await writeVideoChunks(4);

    const chunks = metadata.getChunks(VIDEO_KEY);
    expect(chunks).toHaveLength(4);

    for (let i = 0; i < 4; i++) {
      expect(chunks[i].parentKey).toBe(VIDEO_KEY);
      expect(chunks[i].chunkIndex).toBe(i);
      expect(chunks[i].chunkStart).toBe(i * CHUNK_SIZE);
      expect(chunks[i].chunkEnd).toBe((i + 1) * CHUNK_SIZE);
      expect(chunks[i].size).toBe(CHUNK_SIZE);
    }
  });

  it("chunk metadata key matches RangeStore storage key format", async () => {
    await writeVideoChunks(2);

    const chunks = metadata.getChunks(VIDEO_KEY);
    expect(chunks[0].key).toBe(`${VIDEO_KEY}:range:0-${CHUNK_SIZE}`);
    expect(chunks[1].key).toBe(`${VIDEO_KEY}:range:${CHUNK_SIZE}-${2 * CHUNK_SIZE}`);
  });

  it("parent entry has evictionGranularity=chunk", async () => {
    await writeVideoChunks(1);

    const parent = metadata.get(VIDEO_KEY);
    expect(parent).not.toBeNull();
    expect(parent!.evictionGranularity).toBe("chunk");
    expect(parent!.chunkType).toBe("progressive");
  });

  it("parent is excluded from eviction candidates; chunks are candidates", async () => {
    await writeVideoChunks(4);

    const candidates = metadata.getEvictionCandidates(10);
    const candidateKeys = candidates.map((c) => c.key);
    expect(candidateKeys).not.toContain(VIDEO_KEY);
    expect(candidates).toHaveLength(4);
    for (const c of candidates) {
      expect(c.parentKey).toBe(VIDEO_KEY);
    }
  });

  it("aggregateParent computes total size from chunks", async () => {
    await writeVideoChunks(4);

    const agg = metadata.aggregateParent(VIDEO_KEY);
    expect(agg).not.toBeNull();
    expect(agg!.size).toBe(4 * CHUNK_SIZE);
    expect(agg!.complete).toBe(true);
  });

  // ─── Single chunk eviction ────────────────────────────────

  it("evicting a single chunk deletes storage blob and updates rangemap", async () => {
    await writeVideoChunks(4);

    const chunkKey = makeChunkKey(VIDEO_KEY, 0, CHUNK_SIZE);
    await eviction.evict(chunkKey, "test");

    // Metadata removed
    expect(metadata.get(chunkKey)).toBeNull();
    expect(metadata.getChunks(VIDEO_KEY)).toHaveLength(3);

    // Storage blob removed
    const rangeKey = `${VIDEO_KEY}:range:0-${CHUNK_SIZE}`;
    const data = await storage.read(rangeKey);
    expect(data).toBeNull();

    // Rangemap updated (bytes 0-CHUNK_SIZE no longer tracked)
    const map = await rangeStore.getRangeMap(VIDEO_KEY);
    expect(map.contains(0, CHUNK_SIZE)).toBe(false);
    expect(map.contains(CHUNK_SIZE, 2 * CHUNK_SIZE)).toBe(true);
  });

  it("evicting a chunk updates parent size", async () => {
    await writeVideoChunks(4);

    const chunkKey = makeChunkKey(VIDEO_KEY, 0, CHUNK_SIZE);
    await eviction.evict(chunkKey, "test");

    const parent = metadata.get(VIDEO_KEY);
    expect(parent).not.toBeNull();
    expect(parent!.size).toBe(3 * CHUNK_SIZE);
    expect(parent!.complete).toBe(false);
  });

  // ─── Evict all chunks ─────────────────────────────────────

  it("evicting all chunks removes the parent entry too", async () => {
    await writeVideoChunks(2);

    const chunk0 = makeChunkKey(VIDEO_KEY, 0, CHUNK_SIZE);
    const chunk1 = makeChunkKey(VIDEO_KEY, CHUNK_SIZE, 2 * CHUNK_SIZE);

    await eviction.evict(chunk0, "test");
    await eviction.evict(chunk1, "test");

    expect(metadata.get(VIDEO_KEY)).toBeNull();
    expect(metadata.getChunks(VIDEO_KEY)).toHaveLength(0);
  });

  // ─── Evict parent directly ────────────────────────────────

  it("evicting the parent removes all chunks and their storage", async () => {
    await writeVideoChunks(3);

    await eviction.evict(VIDEO_KEY, "test");

    expect(metadata.get(VIDEO_KEY)).toBeNull();
    expect(metadata.getChunks(VIDEO_KEY)).toHaveLength(0);

    // All storage blobs removed
    for (let i = 0; i < 3; i++) {
      const rangeKey = `${VIDEO_KEY}:range:${i * CHUNK_SIZE}-${(i + 1) * CHUNK_SIZE}`;
      const data = await storage.read(rangeKey);
      expect(data).toBeNull();
    }

    // Rangemap is empty
    const map = await rangeStore.getRangeMap(VIDEO_KEY);
    expect(map.isEmpty()).toBe(true);
  });

  // ─── RangeStore.deleteRange ───────────────────────────────

  it("RangeStore.deleteRange removes blob and updates rangemap", async () => {
    const data = new ArrayBuffer(100);
    await rangeStore.writeRange("key", 0, data);
    await rangeStore.writeRange("key", 100, data);

    let map = await rangeStore.getRangeMap("key");
    expect(map.contains(0, 200)).toBe(true);

    await rangeStore.deleteRange("key", 0, 100);

    map = await rangeStore.getRangeMap("key");
    expect(map.contains(0, 100)).toBe(false);
    expect(map.contains(100, 200)).toBe(true);

    const blob = await storage.read("key:range:0-100");
    expect(blob).toBeNull();
  });

  // ─── _registerVideoChunk via MediaCache ───────────────────

  it("_registerVideoChunk creates parent with evictionGranularity and chunk entry", async () => {
    const { createMediaCache } = await import("../media-cache.js");
    const cache = createMediaCache({ storage: new MemoryStorageAdapter() });

    cache._registerVideoChunk("vid.mp4", "https://cdn.example.com/vid.mp4", 0, 32768, 0);
    cache._registerVideoChunk("vid.mp4", "https://cdn.example.com/vid.mp4", 32768, 65536, 1);

    // Access internal metadata via the non-enumerable _metadata property
    const md = (cache as any)._metadata as MetadataStore;
    expect(md).toBeDefined();

    const parent = md.get("vid.mp4");
    expect(parent).not.toBeNull();
    expect(parent!.evictionGranularity).toBe("chunk");
    expect(parent!.chunkType).toBe("progressive");

    const chunks = md.getChunks("vid.mp4");
    expect(chunks).toHaveLength(2);
    expect(chunks[0].key).toBe("vid.mp4:range:0-32768");
    expect(chunks[0].chunkStart).toBe(0);
    expect(chunks[0].chunkEnd).toBe(32768);
    expect(chunks[0].size).toBe(32768);
    expect(chunks[1].key).toBe("vid.mp4:range:32768-65536");
    expect(chunks[1].chunkIndex).toBe(1);

    await cache.destroy();
  });

  // ─── upsertStreamingEntry with evictionGranularity ────────

  it("upsertStreamingEntry sets evictionGranularity on new entry", () => {
    metadata.upsertStreamingEntry("vid.mp4", "https://cdn/vid.mp4", 1000, {
      evictionGranularity: "chunk",
      chunkType: "progressive",
    });

    const entry = metadata.get("vid.mp4");
    expect(entry).not.toBeNull();
    expect(entry!.evictionGranularity).toBe("chunk");
    expect(entry!.chunkType).toBe("progressive");
    expect(entry!.totalBytes).toBe(1000);
  });

  it("upsertStreamingEntry does not overwrite existing evictionGranularity", () => {
    metadata.upsertStreamingEntry("vid.mp4", "https://cdn/vid.mp4", null, {
      evictionGranularity: "chunk",
      chunkType: "progressive",
    });
    metadata.upsertStreamingEntry("vid.mp4", "https://cdn/vid.mp4", 5000, {
      evictionGranularity: "video",
      chunkType: "hls",
    });

    const entry = metadata.get("vid.mp4");
    expect(entry!.evictionGranularity).toBe("chunk");
    expect(entry!.chunkType).toBe("progressive");
    expect(entry!.totalBytes).toBe(5000);
  });
});
