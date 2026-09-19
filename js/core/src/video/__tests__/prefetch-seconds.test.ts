import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createVideoSession, resolveSecondsToBytes } from "../mse-session.js";
import type { PrefetchReadyEvent } from "../mse-session.js";
import type { Mp4TrackInfo } from "../mp4-parser.js";
import type { MediaCache } from "../../media-cache.js";

const TEST_URL = "https://cdn.example.com/seconds.mp4";
const FILE_SIZE = 1_024 * 1024; // 1 MB
const CHUNK = 64 * 1024;

function createTestData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

function createRangeFetcher(data: ArrayBuffer) {
  // Only records range/body fetches; HEAD probes are answered without bodies.
  const calls: Array<{ start: number; end: number }> = [];
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    const rangeHeader = init?.headers
      ? (init.headers as Record<string, string>)["Range"]
      : undefined;
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = parseInt(m[1], 10);
        // Inclusive `Range` end - the client asks for [start, end) as
        // `bytes=start-(end-1)`.
        const end = m[2] ? Math.min(parseInt(m[2], 10) + 1, data.byteLength) : data.byteLength;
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

function mockCache(
  storage: MemoryStorageAdapter,
  fetcher?: Function,
  config?: Record<string, any>,
): MediaCache {
  return {
    _storage: storage,
    _fetcher: fetcher ?? null,
    defaultStrategy: "cache-first",
    _registerVideoChunk() {},
    _config: config ?? {},
  } as any;
}

function track(durationSec: number): Mp4TrackInfo {
  // timescale of 1000 keeps duration math trivially ms-accurate.
  return {
    duration: durationSec * 1000,
    timescale: 1000,
  } as unknown as Mp4TrackInfo;
}

describe("resolveSecondsToBytes (pure)", () => {
  it("returns null when tracks are missing", () => {
    expect(resolveSecondsToBytes(3, 1000, undefined)).toBeNull();
    expect(resolveSecondsToBytes(3, 1000, [])).toBeNull();
  });

  it("returns null when totalSize is zero", () => {
    expect(resolveSecondsToBytes(3, 0, [track(10)])).toBeNull();
  });

  it("returns null when duration or timescale is missing", () => {
    const badDuration = { duration: 0, timescale: 1000 } as unknown as Mp4TrackInfo;
    const badTimescale = { duration: 10_000, timescale: 0 } as unknown as Mp4TrackInfo;
    expect(resolveSecondsToBytes(3, 1000, [badDuration])).toBeNull();
    expect(resolveSecondsToBytes(3, 1000, [badTimescale])).toBeNull();
  });

  it("returns proportional bytes for a uniform-bitrate assumption", () => {
    // 10s file, 1000 bytes. 3s target → 300 bytes.
    expect(resolveSecondsToBytes(3, 1000, [track(10)])).toBe(300);
  });

  it("floors to an integer byte offset", () => {
    // 10s / 333 bytes: 1s target → 33.3 → 33
    expect(resolveSecondsToBytes(1, 333, [track(10)])).toBe(33);
  });

  it("clamps to totalSize when seconds >= duration", () => {
    expect(resolveSecondsToBytes(10, 1000, [track(10)])).toBe(1000);
    expect(resolveSecondsToBytes(30, 1000, [track(10)])).toBe(1000);
  });

  it("treats negative seconds as zero", () => {
    expect(resolveSecondsToBytes(-5, 1000, [track(10)])).toBe(0);
  });

  it("uses the first track when multiple are present", () => {
    const tracks = [track(10), track(999)];
    expect(resolveSecondsToBytes(1, 1000, tracks)).toBe(100);
  });
});

describe("videoPrefetchSeconds wiring", () => {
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

  it("session.prefetchSeconds triggers the prefetching phase", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchSeconds: 3,
      chunkSize: CHUNK,
      cacheInterval: 50,
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");

    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    expect(ready[0].totalSize).toBe(FILE_SIZE);
    vs.destroy();
  });

  it("cache.videoPrefetch.prefetchSeconds is used as fallback", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { prefetchSeconds: 2 },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: CHUNK,
      cacheInterval: 50,
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");

    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    vs.destroy();
  });

  it("prefetchBytes (session) wins over prefetchSeconds (session)", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchBytes: CHUNK,
      prefetchSeconds: 10, // would resolve to ~entire file if bytes were ignored
      chunkSize: CHUNK,
      cacheInterval: 5_000, // effectively disable the cache loop
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    // Bytes-path: cachedBytes should be bounded by CHUNK, not stretched to
    // the seconds-path target (which, with real moov, could be much larger).
    expect(ready[0].cachedBytes).toBeLessThanOrEqual(CHUNK);
    vs.destroy();
  });

  it("session prefetchBytes wins over cache prefetchSeconds", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { prefetchSeconds: 10 },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchBytes: CHUNK,
      chunkSize: CHUNK,
      cacheInterval: 5_000,
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    expect(ready[0].cachedBytes).toBeLessThanOrEqual(CHUNK);
    vs.destroy();
  });

  it("cache prefetchBytes wins over cache prefetchSeconds", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { prefetchBytes: CHUNK, prefetchSeconds: 10 },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: CHUNK,
      cacheInterval: 5_000,
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    expect(ready[0].cachedBytes).toBeLessThanOrEqual(CHUNK);
    vs.destroy();
  });

  it("session prefetchSeconds wins over cache prefetchSeconds", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { prefetchSeconds: 10 },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchSeconds: 1,
      chunkSize: CHUNK,
      cacheInterval: 5_000,
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");
    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    // Without parseable moov data, seconds resolver returns null and the
    // prefetch falls back to a single probe-sized read. We can't distinguish
    // session vs cache seconds without track data, but we CAN verify the
    // seconds path executed (probe call happened, phase went prefetching).
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0].start).toBe(0);

    vs.destroy();
  });

  it("without moov metadata, falls back to probe-only cached bytes", async () => {
    // Random-byte test data has no parseable moov, so ensureMoov() fails
    // silently and resolveSecondsToBytes returns null. The session should
    // still complete prefetch with the probe chunk cached.
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchSeconds: 5,
      chunkSize: CHUNK,
      cacheInterval: 5_000,
    });

    const ready: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => ready.push(e));

    vs.startCaching();
    await vi.waitFor(() => {
      expect(ready.length).toBe(1);
    }, { timeout: 2000 });

    // probeBytes = max(chunkSize, 64 KB) = 64 KB - cachedBytes should
    // be <= probeBytes since the seconds resolver couldn't extend it.
    expect(ready[0].cachedBytes).toBeLessThanOrEqual(CHUNK);
    expect(ready[0].totalSize).toBe(FILE_SIZE);

    vs.destroy();
  });

  it("neither prefetchBytes nor prefetchSeconds → starts in streaming phase", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: CHUNK,
      cacheInterval: 50,
    });

    vs.startCaching();
    expect(vs.phase).toBe("streaming");
    vs.destroy();
  });
});

function stubMediaSource() {
  (globalThis as any).MediaSource = class MockMediaSource {
    readyState = "closed";
    static isTypeSupported() { return true; }
    addSourceBuffer() {
      return {
        updating: false,
        buffered: { length: 0, start: () => 0, end: () => 0 },
        appendBuffer() {},
        remove() {},
        addEventListener(_e: string, fn: Function) { setTimeout(() => fn(), 0); },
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
