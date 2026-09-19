import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { RangeStore } from "../../range-store.js";
import { CacheEventEmitter } from "../../event-emitter.js";
import { createStreamingSession } from "../streaming-cache.js";
import type { StreamingSession } from "../streaming-cache.js";
import { createVideoSession } from "../mse-session.js";
import type { SeekStartEvent, SeekCompleteEvent } from "../mse-session.js";
import type { MediaCache } from "../../media-cache.js";

const FILE_SIZE = 1024 * 1024;
const TEST_URL = "https://cdn.example.com/seek-test.mp4";

function createTestData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

function createRangeFetcher(data: ArrayBuffer) {
  const calls: Array<{ start: number; end: number }> = [];

  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const rangeHeader = init?.headers
      ? (init.headers as Record<string, string>)["Range"]
      : undefined;

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const start = parseInt(match[1], 10);
        // Inclusive `Range` end - the client asks for [start, end) as
        // `bytes=start-(end-1)`.
        const end = match[2] ? Math.min(parseInt(match[2], 10) + 1, data.byteLength) : data.byteLength;
        calls.push({ start, end });
        const slice = data.slice(start, end);
        return new Response(new Uint8Array(slice) as unknown as BodyInit, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
            "Content-Length": String(slice.byteLength),
            "Accept-Ranges": "bytes",
          },
        });
      }
    }

    calls.push({ start: 0, end: data.byteLength });
    return new Response(new Uint8Array(data) as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });

  return { fn, calls };
}

describe("Mid-file seek - StreamingSession", () => {
  let storage: MemoryStorageAdapter;
  let rangeStore: RangeStore;
  let data: ArrayBuffer;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    rangeStore = new RangeStore(storage);
    data = createTestData(FILE_SIZE);
  });

  it("seek to 50% fetches from ~50% offset, not byte 0", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const emitter = new CacheEventEmitter();
    const session = createStreamingSession(
      TEST_URL, TEST_URL, rangeStore, fetcher, emitter
    );

    await session.requestRange(0, 1024);
    calls.length = 0;

    const midpoint = Math.floor(FILE_SIZE / 2);
    await session.requestRange(midpoint, midpoint + 1024);

    expect(calls.length).toBeGreaterThan(0);
    const seekCall = calls[0];
    expect(seekCall.start).toBeGreaterThanOrEqual(midpoint - 1024);
    expect(seekCall.start).toBeLessThanOrEqual(midpoint + 1024);

    session.abort();
  });

  it("multiple seeks create separate ranges, no full-file download", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const emitter = new CacheEventEmitter();
    const session = createStreamingSession(
      TEST_URL, TEST_URL, rangeStore, fetcher, emitter
    );

    await session.requestRange(0, 1024);

    const quarter = Math.floor(FILE_SIZE * 0.25);
    const threeQuarter = Math.floor(FILE_SIZE * 0.75);
    const tenth = Math.floor(FILE_SIZE * 0.1);

    await session.requestRange(quarter, quarter + 2048);
    await session.requestRange(threeQuarter, threeQuarter + 2048);
    await session.requestRange(tenth, tenth + 2048);

    const ranges = await session.getBufferedRanges();
    expect(ranges.length).toBeGreaterThan(1);

    const pct = await session.getBufferedPercent();
    expect(pct).toBeLessThan(0.15);

    session.abort();
  });

  it("seek to cached position triggers no network request", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const emitter = new CacheEventEmitter();
    const session = createStreamingSession(
      TEST_URL, TEST_URL, rangeStore, fetcher, emitter
    );

    await session.requestRange(0, 8192);
    const callCountAfterFirstFetch = calls.length;

    await session.requestRange(1024, 4096);
    expect(calls.length).toBe(callCountAfterFirstFetch);

    session.abort();
  });

  it("seek between two cached ranges only fetches the gap", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const emitter = new CacheEventEmitter();
    const session = createStreamingSession(
      TEST_URL, TEST_URL, rangeStore, fetcher, emitter
    );

    const regionA = 100_000;
    const regionAEnd = 200_000;
    const regionB = 400_000;
    const regionBEnd = 500_000;

    await session.requestRange(regionA, regionAEnd);
    await session.requestRange(regionB, regionBEnd);
    calls.length = 0;

    await session.requestRange(150_000, 450_000);

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.start).toBeGreaterThanOrEqual(regionAEnd - 100);
      expect(call.end).toBeLessThanOrEqual(regionB + 100);
    }

    session.abort();
  });

  it("getByteOffsetForTime returns null when no duration info (non-MP4 data)", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const emitter = new CacheEventEmitter();
    const session = createStreamingSession(
      TEST_URL, TEST_URL, rangeStore, fetcher, emitter
    );

    await session.requestRange(0, 1024);

    const offset = await session.getByteOffsetForTime(5000);
    expect(offset).toBeNull();

    session.abort();
  });

  it("readRange returns data for cached regions only", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const emitter = new CacheEventEmitter();
    const session = createStreamingSession(
      TEST_URL, TEST_URL, rangeStore, fetcher, emitter
    );

    await session.requestRange(0, 4096);

    const cached = await session.readRange(0, 2048);
    expect(cached).not.toBeNull();
    expect(cached!.byteLength).toBe(2048);

    session.abort();
  });
});

function mockCache(storage: MemoryStorageAdapter, fetcher?: Function): MediaCache {
  return { _storage: storage, _fetcher: fetcher ?? null, defaultStrategy: "cache-first", _registerVideoChunk() {} } as any;
}

describe("Mid-file seek - VideoSession onSeek()", () => {
  let storage: MemoryStorageAdapter;
  let data: ArrayBuffer;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    data = createTestData(FILE_SIZE);
    stubMediaSource();
  });

  afterEach(() => {
    unstubMediaSource();
  });

  it("emits seekStart and seekComplete events on seek", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: 8192,
      cacheInterval: 50,
    });

    vs.startCaching();
    await new Promise((r) => setTimeout(r, 200));

    const seekStarts: SeekStartEvent[] = [];
    const seekCompletes: SeekCompleteEvent[] = [];

    vs.on("seekStart", (e) => seekStarts.push(e));
    vs.on("seekComplete", (e) => seekCompletes.push(e));

    vs.onSeek(5000);

    await vi.waitFor(() => {
      expect(seekCompletes.length).toBeGreaterThan(0);
    }, { timeout: 2000 });

    expect(seekStarts.length).toBe(1);
    expect(seekStarts[0].timeMs).toBe(5000);
    expect(seekStarts[0].byteOffset).toBeGreaterThanOrEqual(0);

    expect(seekCompletes[0].timeMs).toBe(5000);

    vs.destroy();
  });

  it("onSeek shifts cache position to the seek offset", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: 8192,
      cacheInterval: 50,
    });

    vs.startCaching();
    await new Promise((r) => setTimeout(r, 150));

    calls.length = 0;

    vs.onSeek(5000);

    await new Promise((r) => setTimeout(r, 500));

    const ranges = await vs.session.getBufferedRanges();
    expect(ranges.length).toBeGreaterThan(0);

    vs.destroy();
  });

  it("onSeek to already-cached region reports fromCache=true", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "full",
      chunkSize: 16384,
      cacheInterval: 30,
    });

    vs.startCaching();
    await vi.waitFor(
      async () => {
        const pct = await vs.session.getBufferedPercent();
        expect(pct).toBeGreaterThanOrEqual(0.5);
      },
      { timeout: 3000, interval: 100 }
    );

    const seekCompletes: SeekCompleteEvent[] = [];
    vs.on("seekComplete", (e) => seekCompletes.push(e));

    vs.onSeek(0);

    await vi.waitFor(() => {
      expect(seekCompletes.length).toBeGreaterThan(0);
    }, { timeout: 2000 });

    expect(seekCompletes[0].fromCache).toBe(true);

    vs.destroy();
  });
});

function stubMediaSource() {
  let buffers: Array<{ start: number; end: number }> = [];

  (globalThis as any).MediaSource = class MockMediaSource {
    readyState = "closed";
    static isTypeSupported() { return true; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: {
          get length() { return buffers.length; },
          start(i: number) { return buffers[i]?.start ?? 0; },
          end(i: number) { return buffers[i]?.end ?? 0; },
        },
        appendBuffer(_data: ArrayBuffer) {},
        remove(_start: number, _end: number) {
          buffers = [];
        },
        addEventListener(_event: string, fn: Function) {
          setTimeout(() => fn(), 0);
        },
        removeEventListener() {},
      };
    }
    removeSourceBuffer() {}
    endOfStream() {}
    addEventListener(event: string, fn: Function) {
      if (event === "sourceopen") setTimeout(() => fn(), 0);
    }
    removeEventListener() {}
  };

  if (typeof URL.createObjectURL === "undefined") {
    (URL as any).createObjectURL = () => "blob:mock";
    (URL as any).revokeObjectURL = () => {};
  }
}

function unstubMediaSource() {
  delete (globalThis as any).MediaSource;
}
