import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type {
  CacheDownloadProgressEvent,
} from "../types.js";

/**
 * Build a Response whose body is a real ReadableStream emitting `chunks`
 * one at a time. Real streaming behaviour - drives the producer's per-chunk
 * `downloadProgress` emit path.
 */
function streamingResponse(
  chunks: Uint8Array[],
  totalBytes: number,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of chunks) {
        controller.enqueue(c);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Length": String(totalBytes),
      "Content-Type": "application/octet-stream",
    },
  });
}

const URL_A = "https://cdn.example.com/big.bin";

describe("downloadProgress streaming producer", () => {
  let cache: MediaCache;
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof vi.fn>;

  // Each test wires its own fetcher to control chunking precisely.
  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  // ─── Listener-gated emission ────────────────────────────────────────────

  it("does NOT consume the stream when no listeners are subscribed", async () => {
    const chunks = [new Uint8Array(100), new Uint8Array(150), new Uint8Array(50)];
    const total = 300;

    // The transport-timeout layer always streams the fetcher's body, so the
    // fast path is observed on the cache-facing Response instead.
    const arrayBuffer = vi.spyOn(Response.prototype, "arrayBuffer");
    fetcher = vi.fn(async () => streamingResponse(chunks, total));

    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    try {
      // No `handle.on("downloadProgress", …)` - gate must short-circuit to
      // arrayBuffer().
      const handle = cache.get(URL_A);
      const result = await handle;

      expect(result.metadata.size).toBe(total);
      // The producer took the arrayBuffer() fast path because nobody was
      // listening, rather than running its own stream reader.
      expect(arrayBuffer).toHaveBeenCalled();
    } finally {
      arrayBuffer.mockRestore();
    }
  });

  // ─── Streaming with listener ────────────────────────────────────────────

  it("streams the body and emits downloadProgress per chunk when a listener is attached", async () => {
    const chunkSizes = [120, 200, 80];
    const total = chunkSizes.reduce((a, b) => a + b, 0);
    const chunks = chunkSizes.map((n) => new Uint8Array(n));

    fetcher = vi.fn(async () => streamingResponse(chunks, total));
    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];

    const handle = cache.get(URL_A);
    handle.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));

    await handle;

    expect(events.length).toBe(chunkSizes.length);
    expect(events[0].bytesReceived).toBe(120);
    expect(events[1].bytesReceived).toBe(320);
    expect(events[2].bytesReceived).toBe(400);
    expect(events[2].percent).toBeCloseTo(1, 5);
    for (const e of events) {
      expect(e.totalBytes).toBe(total);
      expect(e.cacheKey).toBeTruthy();
    }
  });

  // ─── Throttling on handle.on() ───────────────────────────────────────────

  it("respects throttling options when attached via handle.on()", async () => {
    // 10 small chunks - enough to exercise the deltaPercent / leading rules.
    const chunkSizes = Array(10).fill(100);
    const total = chunkSizes.reduce((a, b) => a + b, 0);
    const chunks = chunkSizes.map((n) => new Uint8Array(n));

    fetcher = vi.fn(async () => streamingResponse(chunks, total));
    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];
    const handle = cache.get(URL_A);
    handle.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      (e) => events.push(e),
      // Block on time, but let any 30%-point jump through. With 10 even
      // chunks (10% each), expect: leading (10%) + 40% + 70% + 100% = 4
      // deliveries.
      { everyMs: 9999, deltaPercent: 30, leading: true, trailing: false },
    );

    await handle;

    expect(events.length).toBe(4);
    expect(events.map((e) => Math.round((e.percent ?? 0) * 100))).toEqual([
      10, 40, 70, 100,
    ]);
  });

  // ─── Source-side coalescing (downloadProgressIntervalMs) ────────────────

  it("coalesces per-chunk emits under a wide interval but always flushes terminal", async () => {
    const chunkSizes = Array(8).fill(50);
    const total = chunkSizes.reduce((a, b) => a + b, 0);
    const chunks = chunkSizes.map((n) => new Uint8Array(n));

    fetcher = vi.fn(async () => streamingResponse(chunks, total));
    // Wide interval so all synchronous chunks collapse into leading + terminal.
    cache = new MediaCache({
      storage,
      request: fetcher,
      downloadProgressIntervalMs: 10_000,
    });

    const events: CacheDownloadProgressEvent[] = [];
    const handle = cache.get(URL_A);
    handle.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));
    await handle;

    // Strictly fewer than the 8 raw chunks; terminal always carries the total.
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.length).toBeLessThan(chunkSizes.length);
    expect(events[events.length - 1].bytesReceived).toBe(total);
    expect(events[events.length - 1].percent).toBeCloseTo(1, 5);
  });

  // ─── Cache-level subscribers also keep streaming alive ──────────────────

  it("cache-level cache.on() subscribers also unlock the streaming path", async () => {
    const chunks = [new Uint8Array(50), new Uint8Array(50)];
    fetcher = vi.fn(async () => streamingResponse(chunks, 100));
    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];
    cache.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));

    await cache.get(URL_A);

    expect(events.length).toBe(2);
    expect(events[1].bytesReceived).toBe(100);
  });

  it("cache.on() honours SubscribeOptions throttling (everyMs + deltaPercent)", async () => {
    const chunkSizes = Array(10).fill(100);
    const total = chunkSizes.reduce((a, b) => a + b, 0);
    const chunks = chunkSizes.map((n) => new Uint8Array(n));

    fetcher = vi.fn(async () => streamingResponse(chunks, total));
    // Source-side coalescing off so all 10 chunks reach the cache-level throttle.
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];
    const off = cache.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      (e) => events.push(e),
      { everyMs: 9999, deltaPercent: 30, leading: true, trailing: false },
    );

    await cache.get(URL_A);
    off();

    // Same rule as the handle-level test: leading (10%) + 40% + 70% + 100%.
    expect(events.map((e) => Math.round((e.percent ?? 0) * 100))).toEqual([
      10, 40, 70, 100,
    ]);
  });

  // ─── Adapter-driven progress (init.onProgress) ──────────────────────────

  it("uses init.onProgress when the fetcher invokes it (skips internal stream loop)", async () => {
    // Simulate a progress-aware adapter (XHR / RN bridge): fires onProgress
    // a few times during the fetch, then resolves with a non-streaming
    // Response (single Uint8Array body) - exactly what XHR-shimmed adapters
    // do. The cache must short-circuit to arrayBuffer() and not re-emit
    // its own per-chunk events.
    // The transport-timeout layer always streams the fetcher's body, so the
    // fast path is observed on the cache-facing Response instead.
    const arrayBuffer = vi.spyOn(Response.prototype, "arrayBuffer");
    fetcher = vi.fn(async (_url, init) => {
      const total = 300;
      // Fire three progress updates synthesised by the adapter.
      init?.onProgress?.({ bytesReceived: 100, totalBytes: total });
      init?.onProgress?.({ bytesReceived: 200, totalBytes: total });
      init?.onProgress?.({ bytesReceived: 300, totalBytes: total });
      return new Response(new Uint8Array(total), {
        status: 200,
        headers: { "Content-Length": String(total) },
      });
    });

    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    try {
      const events: CacheDownloadProgressEvent[] = [];
      const handle = cache.get(URL_A);
      handle.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));
      await handle;

      // The three adapter-driven events were forwarded by the cache, and
      // nothing more: the cache did not run its own stream reader.
      expect(events.length).toBe(3);
      expect(events.map((e) => e.bytesReceived)).toEqual([100, 200, 300]);
      expect(events[2].percent).toBeCloseTo(1, 5);
      expect(arrayBuffer).toHaveBeenCalled();
    } finally {
      arrayBuffer.mockRestore();
    }
  });

  it("falls back to streaming when the fetcher ignores init.onProgress", async () => {
    // Adapter accepts init.onProgress but never calls it - equivalent to a
    // plain fetch. The cache must fall back to its own stream reader and
    // emit per-chunk events itself.
    const chunks = [new Uint8Array(40), new Uint8Array(60)];
    fetcher = vi.fn(async (_url, _init) => streamingResponse(chunks, 100));

    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = new MediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];
    const handle = cache.get(URL_A);
    handle.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));
    await handle;

    expect(events.length).toBe(2);
    expect(events.map((e) => e.bytesReceived)).toEqual([40, 100]);
  });
});
