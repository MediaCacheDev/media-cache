import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RangeStore } from "../range-store.js";
import { RangeMap } from "../range-map.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { createStreamingSession } from "../video/streaming-cache.js";
import type { StreamingSession } from "../video/streaming-cache.js";
import type { Fetcher } from "../types.js";

// ─── Test Fixtures ──────────────────────────────────────────

const TOTAL_SIZE = 10_000;

function generateData(size: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = i % 256;
  return data;
}

const FULL_FILE = generateData(TOTAL_SIZE);

function createRangeFetcher() {
  const calls: { method: string; url: string; rangeHeader?: string }[] = [];

  const fetcher: Fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = init?.headers as Record<string, string> | undefined;
    const rangeHeader = headers?.Range ?? headers?.range;

    calls.push({ method, url, rangeHeader });

    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": String(TOTAL_SIZE),
        },
      });
    }

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d+)/);
      if (match) {
        const start = parseInt(match[1], 10);
        const end = parseInt(match[2], 10) + 1;
        const slice = FULL_FILE.slice(start, end);

        return new Response(new Uint8Array(slice).buffer as ArrayBuffer, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end - 1}/${TOTAL_SIZE}`,
            "Content-Length": String(slice.byteLength),
            "Accept-Ranges": "bytes",
          },
        });
      }
    }

    return new Response(new Uint8Array(FULL_FILE).buffer.slice(0) as ArrayBuffer, {
      status: 200,
      headers: {
        "Content-Length": String(TOTAL_SIZE),
        "Accept-Ranges": "bytes",
      },
    });
  });

  return { fetcher, calls, mock: fetcher as ReturnType<typeof vi.fn> };
}

function networkCallCount(calls: { method: string }[]): number {
  return calls.filter((c) => c.method === "GET").length;
}

// ─── RangeStore Integration ─────────────────────────────────

describe("RangeStore integration", () => {
  let storage: MemoryStorageAdapter;
  let store: RangeStore;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    store = new RangeStore(storage);
  });

  it("writes disjoint ranges and detects gaps between them", async () => {
    const a = new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer;
    const b = new Uint8Array([11, 12, 13, 14, 15]).buffer as ArrayBuffer;

    await store.writeRange("f", 0, a);
    await store.writeRange("f", 100, b);

    const missing = await store.getMissing("f", 0, 105);
    expect(missing).toEqual([{ fromBytes: 5, toBytes: 100 }]);
  });

  it("writes overlapping ranges and merges them", async () => {
    await store.writeRange("f", 0, new ArrayBuffer(100));
    await store.writeRange("f", 50, new ArrayBuffer(100));

    const map = await store.getRangeMap("f");
    expect(map.getAll()).toEqual([{ fromBytes: 0, toBytes: 150 }]);
  });

  it("reads back assembled data correctly across multiple writes", async () => {
    const p1 = new Uint8Array([10, 20, 30]).buffer as ArrayBuffer;
    const p2 = new Uint8Array([40, 50, 60]).buffer as ArrayBuffer;
    const p3 = new Uint8Array([70, 80]).buffer as ArrayBuffer;

    await store.writeRange("f", 0, p1);
    await store.writeRange("f", 3, p2);
    await store.writeRange("f", 6, p3);

    const result = await store.readRange("f", 0, 8);
    expect(result).not.toBeNull();
    expect(new Uint8Array(result!)).toEqual(
      new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80])
    );
  });

  it("isComplete returns true only when all bytes are present", async () => {
    await store.writeRange("f", 0, new ArrayBuffer(50));
    expect(await store.isComplete("f", 100)).toBe(false);

    await store.writeRange("f", 50, new ArrayBuffer(50));
    expect(await store.isComplete("f", 100)).toBe(true);
  });

  it("persists across new RangeStore instances on same storage", async () => {
    await store.writeRange("f", 0, new ArrayBuffer(100));
    await store.writeRange("f", 200, new ArrayBuffer(100));

    const store2 = new RangeStore(storage);
    const map = await store2.getRangeMap("f");
    expect(map.getAll()).toEqual([
      { fromBytes: 0, toBytes: 100 },
      { fromBytes: 200, toBytes: 300 },
    ]);

    const data = await store2.readRange("f", 0, 100);
    expect(data).not.toBeNull();
    expect(data!.byteLength).toBe(100);
  });

  it("getCachedBytes tracks total across all ranges", async () => {
    await store.writeRange("f", 0, new ArrayBuffer(100));
    await store.writeRange("f", 500, new ArrayBuffer(200));
    await store.writeRange("f", 1000, new ArrayBuffer(50));

    expect(await store.getCachedBytes("f")).toBe(350);
  });

  it("deleteAll wipes everything for a key", async () => {
    await store.writeRange("f", 0, new ArrayBuffer(100));
    await store.writeRange("f", 200, new ArrayBuffer(100));
    await store.deleteAll("f");

    const map = await store.getRangeMap("f");
    expect(map.isEmpty()).toBe(true);
    expect(await store.readRange("f", 0, 100)).toBeNull();
  });
});

// ─── StreamingSession Integration ───────────────────────────

describe("StreamingSession integration", () => {
  let storage: MemoryStorageAdapter;
  let rangeStore: RangeStore;
  let emitter: CacheEventEmitter;
  let session: StreamingSession;
  let calls: { method: string; url: string; rangeHeader?: string }[];
  let fetcher: Fetcher;

  const URL = "https://cdn.test/video.mp4";
  const KEY = "video.mp4";

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    rangeStore = new RangeStore(storage);
    emitter = new CacheEventEmitter();
    const rf = createRangeFetcher();
    fetcher = rf.fetcher;
    calls = rf.calls;
    session = createStreamingSession(KEY, URL, rangeStore, fetcher, emitter, {
      probeSize: 1000,
    });
  });

  afterEach(() => session.abort());

  it("probes range support and total size", async () => {
    await session.requestRange(0, 100);

    expect(session.supportsRanges).toBe(true);
    expect(session.totalSize).toBe(TOTAL_SIZE);
    expect(calls[0].method).toBe("HEAD");
  });

  it("first requestRange fetches from network, stores in cache", async () => {
    await session.requestRange(0, 1000);

    const cached = await session.hasRange(0, 1000);
    expect(cached).toBe(true);

    const data = await session.readRange(0, 1000);
    expect(data).not.toBeNull();
    expect(data!.byteLength).toBe(1000);
  });

  it("second requestRange for same range does NOT hit network", async () => {
    await session.requestRange(0, 1000);
    const getCallsBefore = networkCallCount(calls);

    await session.requestRange(0, 1000);
    const getCallsAfter = networkCallCount(calls);

    expect(getCallsAfter).toBe(getCallsBefore);
  });

  it("overlapping requestRange fetches only the gap", async () => {
    await session.requestRange(0, 1000);
    const callsBefore = networkCallCount(calls);

    await session.requestRange(500, 1500);
    const callsAfter = networkCallCount(calls);

    expect(callsAfter).toBe(callsBefore + 1);

    const lastGet = calls.filter((c) => c.method === "GET").pop()!;
    const match = lastGet.rangeHeader!.match(/bytes=(\d+)-(\d+)/);
    expect(match).not.toBeNull();
    const fetchedStart = parseInt(match![1], 10);
    expect(fetchedStart).toBeGreaterThanOrEqual(1000);
  });

  it("seek to uncached position fetches the new range", async () => {
    await session.requestRange(0, 1000);
    const callsBefore = networkCallCount(calls);

    await session.requestRange(5000, 6000);
    const callsAfter = networkCallCount(calls);

    expect(callsAfter).toBeGreaterThan(callsBefore);
    expect(await session.hasRange(5000, 6000)).toBe(true);
  });

  it("isComplete after fetching all ranges", async () => {
    expect(await session.isComplete()).toBe(false);

    await session.requestRange(0, TOTAL_SIZE);
    expect(await session.isComplete()).toBe(true);
  });

  it("getBufferedRanges reflects cached state", async () => {
    await session.requestRange(0, 1000);
    await session.requestRange(5000, 6000);

    const ranges = await session.getBufferedRanges();
    expect(ranges.length).toBe(2);
    expect(ranges[0]).toEqual(expect.objectContaining({ fromBytes: 0 }));
    expect(ranges[1]).toEqual(expect.objectContaining({ fromBytes: 5000 }));
  });

  it("getBufferedPercent is accurate", async () => {
    await session.requestRange(0, 2500);

    const percent = await session.getBufferedPercent();
    expect(percent).toBeCloseTo(0.25, 2);
  });

  it("abort stops in-flight requests", async () => {
    const slowFetcher: Fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "Accept-Ranges": "bytes", "Content-Length": String(TOTAL_SIZE) },
        });
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "AbortError"));
        });
      });
    });

    const s = createStreamingSession(
      "abort-key", "https://cdn.test/abort.mp4",
      new RangeStore(new MemoryStorageAdapter()),
      slowFetcher, new CacheEventEmitter(),
      { probeSize: 1000 },
    );

    const promise = s.requestRange(0, 1000);
    await new Promise((r) => setTimeout(r, 50));
    s.abort();

    await expect(promise).rejects.toThrow();
  });
});

// ─── Cache-While-Play Simulation ────────────────────────────

describe("Cache-while-play simulation", () => {
  let storage: MemoryStorageAdapter;
  let rangeStore: RangeStore;
  let emitter: CacheEventEmitter;
  let session: StreamingSession;
  let calls: { method: string; url: string; rangeHeader?: string }[];

  const URL = "https://cdn.test/stream.mp4";
  const KEY = "stream.mp4";
  const CHUNK = 1000;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    rangeStore = new RangeStore(storage);
    emitter = new CacheEventEmitter();
    const rf = createRangeFetcher();
    calls = rf.calls;
    session = createStreamingSession(KEY, URL, rangeStore, rf.fetcher, emitter, {
      probeSize: CHUNK,
    });
  });

  afterEach(() => session.abort());

  it("sequential play: each chunk fetches only uncached portion", async () => {
    for (let pos = 0; pos < 5000; pos += CHUNK) {
      await session.requestRange(pos, pos + CHUNK);
    }

    expect(await session.hasRange(0, 5000)).toBe(true);

    const getCount = networkCallCount(calls);
    // HEAD probe + initial probe fetch + 4 more chunk fetches = 6
    // (first requestRange triggers probe which fetches 0-1000, then 1000-2000, 2000-3000, 3000-4000, 4000-5000)
    expect(getCount).toBeGreaterThanOrEqual(5);
  });

  it("rewind to cached position: zero additional network calls", async () => {
    for (let pos = 0; pos < 3000; pos += CHUNK) {
      await session.requestRange(pos, pos + CHUNK);
    }

    const callsBefore = networkCallCount(calls);

    await session.requestRange(0, CHUNK);
    await session.requestRange(CHUNK, 2 * CHUNK);

    const callsAfter = networkCallCount(calls);
    expect(callsAfter).toBe(callsBefore);
  });

  it("seek to uncached position mid-stream fetches exactly the gap", async () => {
    for (let pos = 0; pos < 2000; pos += CHUNK) {
      await session.requestRange(pos, pos + CHUNK);
    }

    const callsBefore = networkCallCount(calls);

    await session.requestRange(7000, 8000);

    const callsAfter = networkCallCount(calls);
    expect(callsAfter).toBe(callsBefore + 1);
    expect(await session.hasRange(7000, 8000)).toBe(true);

    expect(await session.hasRange(2000, 7000)).toBe(false);
  });

  it("resume after partial download fetches only remaining ranges", async () => {
    await session.requestRange(0, 3000);
    await session.requestRange(7000, TOTAL_SIZE);

    const callsBefore = networkCallCount(calls);

    await session.requestRange(0, TOTAL_SIZE);

    const callsAfter = networkCallCount(calls);
    expect(callsAfter).toBe(callsBefore + 1);

    expect(await session.isComplete()).toBe(true);
  });

  it("second full play: entire file from cache, zero network", async () => {
    await session.requestRange(0, TOTAL_SIZE);
    const callsBefore = networkCallCount(calls);

    await session.requestRange(0, TOTAL_SIZE);

    expect(networkCallCount(calls)).toBe(callsBefore);
    expect(await session.isComplete()).toBe(true);
  });

  it("data integrity: cached bytes match original file", async () => {
    await session.requestRange(0, TOTAL_SIZE);

    const data = await session.readRange(0, TOTAL_SIZE);
    expect(data).not.toBeNull();
    expect(new Uint8Array(data!)).toEqual(FULL_FILE);
  });

  it("buffered ranges are sorted and non-overlapping", async () => {
    await session.requestRange(5000, 6000);
    await session.requestRange(0, 2000);
    await session.requestRange(3000, 4000);

    const ranges = await session.getBufferedRanges();

    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i].fromBytes).toBeGreaterThanOrEqual(ranges[i - 1].toBytes);
    }
  });

  it("multiple sessions on same storage share cached ranges", async () => {
    await session.requestRange(0, 5000);

    const session2 = createStreamingSession(
      KEY, URL, rangeStore,
      createRangeFetcher().fetcher, emitter,
      { probeSize: CHUNK }
    );

    const range = await rangeStore.getRangeMap(KEY);
    expect(range.contains(0, 5000)).toBe(true);

    session2.abort();
  });
});

// ─── Cache-only strategy ────────────────────────────────────

describe("StreamingSession cache-only strategy", () => {
  it("does not issue network fetches for missing ranges", async () => {
    const storage = new MemoryStorageAdapter();
    const rangeStore = new RangeStore(storage);
    const emitter = new CacheEventEmitter();
    const { fetcher, calls } = createRangeFetcher();

    const session = createStreamingSession(
      "cache-only-key",
      "https://example.com/video.mp4",
      rangeStore,
      fetcher,
      emitter,
      { strategy: "cache-only", probeSize: 1024 }
    );

    await session.requestRange(0, 5000);

    expect(calls).toHaveLength(0);
  });

  it("returns cached data when available in cache-only mode", async () => {
    const storage = new MemoryStorageAdapter();
    const rangeStore = new RangeStore(storage);
    const emitter = new CacheEventEmitter();
    const { fetcher } = createRangeFetcher();

    await rangeStore.writeRange("co-key", 0, new Uint8Array([1, 2, 3, 4, 5]).buffer as ArrayBuffer);

    const session = createStreamingSession(
      "co-key",
      "https://example.com/video.mp4",
      rangeStore,
      fetcher,
      emitter,
      { strategy: "cache-only" }
    );

    const data = await session.readRange(0, 5);
    expect(data).not.toBeNull();
    expect(new Uint8Array(data!)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  });
});
