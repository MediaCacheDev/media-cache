import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createVideoSession } from "../mse-session.js";
import type { VideoSession, CacheProgressEvent } from "../mse-session.js";
import type { MediaCache } from "../../media-cache.js";

const TEST_URL = "https://cdn.example.com/video.webm";
const TEST_MIME = 'video/webm; codecs="vp9"';

function createTestData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

function createRangeFetcher(data: ArrayBuffer) {
  return vi.fn(async (url: string, init?: RequestInit) => {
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

    return new Response(new Uint8Array(data) as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });
}

function mockCache(storage: MemoryStorageAdapter, fetcher?: ReturnType<typeof createRangeFetcher>): MediaCache {
  return { _storage: storage, _fetcher: fetcher ?? null, defaultStrategy: "cache-first", _registerVideoChunk() {} } as any;
}

describe("createVideoSession", () => {
  let storage: MemoryStorageAdapter;
  let data: ArrayBuffer;
  let fetcher: ReturnType<typeof createRangeFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    data = createTestData(1024 * 64);
    fetcher = createRangeFetcher(data);
    cache = mockCache(storage, fetcher);
  });

  it("throws when MediaSource is not available", () => {
    expect(() =>
      createVideoSession(TEST_URL, {
        cache,
        fetcher,
        mimeType: TEST_MIME,
      })
    ).toThrow("MediaSource");
  });

  it("exposes initial state before caching", () => {
    stubMediaSource();
    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: TEST_MIME,
    });

    expect(vs.objectUrl).toBeNull();
    expect(vs.caching).toBe(false);
    expect(vs.attached).toBe(false);
    expect(vs.session).toBeDefined();
    expect(vs.session.totalSize).toBeNull();

    vs.destroy();
    unstubMediaSource();
  });

  it("emits cacheProgress events during caching", async () => {
    stubMediaSource();

    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: TEST_MIME,
      chunkSize: 16 * 1024,
      cacheInterval: 50,
    });

    const events: CacheProgressEvent[] = [];
    vs.on("cacheProgress", (e) => events.push(e));

    vs.startCaching();
    expect(vs.caching).toBe(true);

    await new Promise((r) => setTimeout(r, 500));

    vs.stopCaching();
    expect(vs.caching).toBe(false);
    expect(events.length).toBeGreaterThan(0);

    const last = events[events.length - 1];
    expect(last.totalSize).toBe(data.byteLength);
    expect(last.cachedBytes).toBeGreaterThan(0);
    expect(last.percent).toBeGreaterThan(0);

    vs.destroy();
    unstubMediaSource();
  });

  it("retunes the cacheProgress producer to the subscription cadence gate", async () => {
    stubMediaSource();

    // Needs a file the loop is still working through for the whole window, so
    // the tick count is what limits emits. The shared 64 KB fixture is smaller
    // than one probe: the session would cache it whole on the first tick and
    // then correctly idle, leaving one emit either way and nothing to compare.
    const bigData = createTestData(1024 * 1024 * 2);

    const runFor = async (
      getCacheProgressGateMs: (() => number) | undefined,
    ): Promise<number> => {
      const vs = createVideoSession(TEST_URL, {
        cache: mockCache(new MemoryStorageAdapter(), createRangeFetcher(bigData)),
        fetcher: createRangeFetcher(bigData),
        mimeType: TEST_MIME,
        // Full, so the walker keeps fetching rather than idling on a satisfied
        // buffer window - the gate is what this measures, not the window.
        downloadMode: "full",
        chunkSize: 8 * 1024,
        cacheInterval: 20,
        getCacheProgressGateMs,
      });
      const events: CacheProgressEvent[] = [];
      vs.on("cacheProgress", (e) => events.push(e));
      vs.startCaching();
      await new Promise((r) => setTimeout(r, 300));
      vs.stopCaching();
      vs.destroy();
      return events.length;
    };

    // Baseline: no gate ⇒ the ~20 ms cache loop emits on many ticks.
    const openCount = await runFor(undefined);
    // Coarse gate ⇒ the producer skips the per-tick range walk; only the
    // leading frame lands within the short window (source-side coalescing).
    const gatedCount = await runFor(() => 100_000);

    expect(openCount).toBeGreaterThan(gatedCount);
    expect(gatedCount).toBeGreaterThan(0);
    expect(gatedCount).toBeLessThanOrEqual(2);

    unstubMediaSource();
  });

  it("caches the full file progressively", async () => {
    stubMediaSource();

    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: TEST_MIME,
      chunkSize: 16 * 1024,
      cacheInterval: 30,
    });

    vs.startCaching();

    await vi.waitFor(
      async () => {
        const pct = await vs.session.getBufferedPercent();
        expect(pct).toBeGreaterThanOrEqual(0.99);
      },
      { timeout: 3000, interval: 100 }
    );

    vs.destroy();
    unstubMediaSource();
  });

  it("destroy stops caching and cleans up", async () => {
    stubMediaSource();

    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: TEST_MIME,
      chunkSize: 32 * 1024,
      cacheInterval: 50,
    });

    vs.startCaching();
    await new Promise((r) => setTimeout(r, 100));

    vs.destroy();
    expect(vs.caching).toBe(false);

    unstubMediaSource();
  });

  it("uses custom cacheKey when provided", () => {
    stubMediaSource();

    const vs = createVideoSession(TEST_URL, {
      cache,
      fetcher,
      mimeType: TEST_MIME,
      cacheKey: "custom-key",
    });

    expect(vs.session.key).toBe("custom-key");

    vs.destroy();
    unstubMediaSource();
  });
});

// Minimal MediaSource stub for Node.js test environment
function stubMediaSource() {
  (globalThis as any).MediaSource = class MockMediaSource {
    readyState = "closed";
    static isTypeSupported() {
      return true;
    }
    addSourceBuffer() {
      return {
        updating: false,
        appendBuffer() {},
        remove() {},
        addEventListener() {},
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
