import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createVideoSession } from "../mse-session.js";
import type {
  PrefetchReadyEvent,
  PhaseChangeEvent,
  CacheProgressEvent,
  VideoSessionPhase,
} from "../mse-session.js";
import type { MediaCache } from "../../types.js";

const TEST_URL = "https://cdn.example.com/adaptive.mp4";
const FILE_SIZE = 512 * 1024;
const INITIAL_CHUNK = 64 * 1024;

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
        const end = match[2] ? parseInt(match[2], 10) : data.byteLength;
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

function mockCache(storage: MemoryStorageAdapter, fetcher?: Function, config?: Record<string, any>): MediaCache {
  return { _storage: storage, _fetcher: fetcher ?? null, defaultStrategy: "cache-first", _registerVideoChunk() {}, _config: config ?? {} } as any;
}

describe("Adaptive prefetch", () => {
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

  it("with initialChunkSize, only prefetches that amount before stopping", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      initialChunkSize: INITIAL_CHUNK,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");

    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    expect(readyEvents[0].cachedBytes).toBeLessThanOrEqual(INITIAL_CHUNK);
    expect(readyEvents[0].totalSize).toBe(FILE_SIZE);

    const pct = await vs.session.getBufferedPercent();
    expect(pct).toBeLessThan(0.3);

    vs.destroy();
  });

  it("emits prefetchReady event with correct data", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      initialChunkSize: INITIAL_CHUNK,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();

    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    expect(readyEvents[0].type).toBe("prefetchReady");
    expect(readyEvents[0].totalSize).toBe(FILE_SIZE);

    vs.destroy();
  });

  it("onPlay() transitions from prefetching/idle to streaming", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      initialChunkSize: INITIAL_CHUNK,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const phases: Array<{ from: VideoSessionPhase; to: VideoSessionPhase }> = [];
    vs.on("phaseChange", (e) => phases.push({ from: e.from, to: e.to }));

    vs.startCaching();

    await vi.waitFor(() => {
      return vs.phase === "prefetching" || phases.some((p) => p.to === "prefetching");
    }, { timeout: 1000 });

    vs.onPlay();
    expect(vs.phase).toBe("streaming");

    await new Promise((r) => setTimeout(r, 300));

    const pct = await vs.session.getBufferedPercent();
    expect(pct).toBeGreaterThan(0.12);

    vs.destroy();
  });

  it("onPause() with pauseOnPause=true stops downloads", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      pauseOnPause: true,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();
    await new Promise((r) => setTimeout(r, 150));

    vs.onPlay();
    await new Promise((r) => setTimeout(r, 150));

    const callsBefore = calls.length;

    vs.onPause();
    expect(vs.phase).toBe("paused");

    await new Promise((r) => setTimeout(r, 200));
    const callsAfter = calls.length;

    expect(callsAfter - callsBefore).toBeLessThanOrEqual(1);

    vs.destroy();
  });

  it("onPause() without pauseOnPause continues background downloading", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      pauseOnPause: false,
      downloadMode: "full",
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();
    vs.onPlay();
    await new Promise((r) => setTimeout(r, 150));

    const callsBefore = calls.length;
    vs.onPause();
    expect(vs.phase).toBe("streaming");

    await new Promise((r) => setTimeout(r, 200));
    const callsAfter = calls.length;

    expect(callsAfter).toBeGreaterThan(callsBefore);

    vs.destroy();
  });

  it("without initialChunkSize, goes straight to streaming phase", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();
    expect(vs.phase).toBe("streaming");

    await new Promise((r) => setTimeout(r, 200));

    const pct = await vs.session.getBufferedPercent();
    expect(pct).toBeGreaterThan(0);

    vs.destroy();
  });

  it("prefetchBytes works the same as initialChunkSize", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchBytes: INITIAL_CHUNK,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");

    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    expect(readyEvents[0].cachedBytes).toBeLessThanOrEqual(INITIAL_CHUNK);
    expect(readyEvents[0].totalSize).toBe(FILE_SIZE);

    vs.destroy();
  });

  it("prefetchBytes takes precedence over initialChunkSize", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchBytes: INITIAL_CHUNK,
      initialChunkSize: INITIAL_CHUNK * 4,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();

    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    expect(readyEvents[0].cachedBytes).toBeLessThanOrEqual(INITIAL_CHUNK);

    vs.destroy();
  });

  it("cache-level videoPrefetch.prefetchBytes is used as fallback", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { prefetchBytes: INITIAL_CHUNK },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");

    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    expect(readyEvents[0].cachedBytes).toBeLessThanOrEqual(INITIAL_CHUNK);

    vs.destroy();
  });

  it("session-level prefetchBytes overrides cache-level videoPrefetch.prefetchBytes", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { prefetchBytes: INITIAL_CHUNK * 4 },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      prefetchBytes: INITIAL_CHUNK,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();

    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    expect(readyEvents[0].cachedBytes).toBeLessThanOrEqual(INITIAL_CHUNK);

    vs.destroy();
  });

  it("downloadMode 'full' starts streaming immediately and downloads entire file", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "full",
      chunkSize: 128 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();
    expect(vs.phase).toBe("streaming");

    await vi.waitFor(async () => {
      const pct = await vs.session.getBufferedPercent();
      expect(pct).toBeGreaterThanOrEqual(0.9);
    }, { timeout: 5000 });

    vs.destroy();
  });

  it("progressive mode limits downloads to the buffer window", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "progressive",
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();
    expect(vs.phase).toBe("streaming");

    // Let the loop run long enough to fill the buffer window.
    // Without track metadata, windowBytes falls back to chunkSize * 4 = 64 KB.
    // The 512 KB file should NOT be fully downloaded.
    await new Promise((r) => setTimeout(r, 600));

    const pct = await vs.session.getBufferedPercent();
    // Progressive should have downloaded far less than the full file
    expect(pct).toBeGreaterThan(0);
    expect(pct).toBeLessThan(0.5);

    vs.destroy();
  });

  it("progressive mode idles once the buffer window is cached", async () => {
    const { fn: fetcher, calls } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "progressive",
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();

    // Wait for the window to fill
    await new Promise((r) => setTimeout(r, 400));
    const callsAfterFill = calls.length;

    // Wait more — calls should NOT increase (loop is idling)
    await new Promise((r) => setTimeout(r, 300));
    const callsAfterIdle = calls.length;

    expect(callsAfterIdle - callsAfterFill).toBeLessThanOrEqual(1);

    vs.destroy();
  });

  it("full mode continues downloading after prefetchBytes completes", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "full",
      prefetchBytes: INITIAL_CHUNK,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const readyEvents: PrefetchReadyEvent[] = [];
    vs.on("prefetchReady", (e) => readyEvents.push(e));

    vs.startCaching();
    expect(vs.phase).toBe("prefetching");

    // Wait for prefetch to complete and cache loop to start
    await vi.waitFor(() => {
      expect(readyEvents.length).toBe(1);
    }, { timeout: 2000 });

    // Phase should transition to streaming after prefetch
    expect(vs.phase).toBe("streaming");

    // The full download should eventually complete the file
    await vi.waitFor(async () => {
      const pct = await vs.session.getBufferedPercent();
      expect(pct).toBeGreaterThanOrEqual(0.9);
    }, { timeout: 5000 });

    vs.destroy();
  });

  it("progressive downloads less than full mode in the same time window", async () => {
    const progressiveStorage = new MemoryStorageAdapter();
    const { fn: progressiveFetcher } = createRangeFetcher(data);
    const progressiveCache = mockCache(progressiveStorage, progressiveFetcher);
    const vsProgressive = createVideoSession(TEST_URL, {
      cache: progressiveCache,
      fetcher: progressiveFetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "progressive",
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const fullStorage = new MemoryStorageAdapter();
    const { fn: fullFetcher } = createRangeFetcher(data);
    const fullCache = mockCache(fullStorage, fullFetcher);
    const vsFull = createVideoSession(TEST_URL, {
      cache: fullCache,
      fetcher: fullFetcher,
      mimeType: 'video/webm; codecs="vp9"',
      downloadMode: "full",
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vsProgressive.startCaching();
    vsFull.startCaching();

    await new Promise((r) => setTimeout(r, 600));

    const progressivePct = await vsProgressive.session.getBufferedPercent();
    const fullPct = await vsFull.session.getBufferedPercent();

    expect(fullPct).toBeGreaterThan(progressivePct);

    vsProgressive.destroy();
    vsFull.destroy();
  });

  it("cache-level videoPrefetch.bufferAheadMs is passed to streaming session", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher, {
      videoPrefetch: { bufferAheadMs: 5_000 },
    });
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();
    expect(vs.phase).toBe("streaming");

    await new Promise((r) => setTimeout(r, 100));
    expect(fetcher).toHaveBeenCalled();

    vs.destroy();
  });

  it("phase transitions are tracked via phaseChange events", async () => {
    const { fn: fetcher } = createRangeFetcher(data);
    const cache = mockCache(storage, fetcher);
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: 'video/webm; codecs="vp9"',
      pauseOnPause: true,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    const phases: Array<{ from: string; to: string }> = [];
    vs.on("phaseChange", (e) => phases.push({ from: e.from, to: e.to }));

    vs.startCaching();
    await new Promise((r) => setTimeout(r, 100));

    vs.onPlay();
    await new Promise((r) => setTimeout(r, 50));

    vs.onPause();
    await new Promise((r) => setTimeout(r, 50));

    expect(phases.some((p) => p.to === "streaming")).toBe(true);
    expect(phases.some((p) => p.to === "paused")).toBe(true);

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
