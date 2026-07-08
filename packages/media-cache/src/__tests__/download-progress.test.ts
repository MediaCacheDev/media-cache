import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type {
  CacheDownloadProgressEvent,
  MediaCache,
} from "../types.js";

/**
 * Build a Response whose body is a real ReadableStream emitting `chunks`
 * one at a time. Real streaming behaviour — drives the producer's per-chunk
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

    // Spy on getReader so we can assert the streaming path was skipped.
    let getReaderCalls = 0;
    fetcher = vi.fn(async () => {
      const resp = streamingResponse(chunks, total);
      // Wrap body so we can detect getReader() vs arrayBuffer() consumption.
      const originalBody = resp.body!;
      Object.defineProperty(resp, "body", {
        get() {
          // Returning a wrapped stream lets us count getReader() invocations.
          return new ReadableStream({
            async start(controller) {
              const reader = originalBody.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(value);
              }
              controller.close();
            },
            // Patch getReader on the wrapper so we can spy.
          });
        },
      });
      const proxied = new Proxy(resp, {
        get(target, prop, receiver) {
          if (prop === "body") {
            const real = (target as any).body;
            return new Proxy(real, {
              get(t, p, r) {
                if (p === "getReader") {
                  getReaderCalls++;
                  return t.getReader.bind(t);
                }
                return Reflect.get(t, p, r);
              },
            });
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return proxied;
    });

    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    // No `handle.on("downloadProgress", …)` — gate must short-circuit to
    // arrayBuffer().
    const handle = cache.get(URL_A);
    const result = await handle;

    expect(result.metadata.size).toBe(total);
    // The producer must NOT have invoked getReader() — it took the
    // arrayBuffer() fast path because nobody was listening.
    expect(getReaderCalls).toBe(0);
  });

  // ─── Streaming with listener ────────────────────────────────────────────

  it("streams the body and emits downloadProgress per chunk when a listener is attached", async () => {
    const chunkSizes = [120, 200, 80];
    const total = chunkSizes.reduce((a, b) => a + b, 0);
    const chunks = chunkSizes.map((n) => new Uint8Array(n));

    fetcher = vi.fn(async () => streamingResponse(chunks, total));
    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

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
      expect(e.key).toBeTruthy();
    }
  });

  // ─── Throttling on handle.on() ───────────────────────────────────────────

  it("respects throttling options when attached via handle.on()", async () => {
    // 10 small chunks — enough to exercise the deltaPercent / leading rules.
    const chunkSizes = Array(10).fill(100);
    const total = chunkSizes.reduce((a, b) => a + b, 0);
    const chunks = chunkSizes.map((n) => new Uint8Array(n));

    fetcher = vi.fn(async () => streamingResponse(chunks, total));
    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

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
    cache = createMediaCache({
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
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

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
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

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
    // Response (single Uint8Array body) — exactly what XHR-shimmed adapters
    // do. The cache must short-circuit to arrayBuffer() and not re-emit
    // its own per-chunk events.
    let getReaderCalls = 0;
    fetcher = vi.fn(async (_url, init) => {
      const total = 300;
      // Fire three progress updates synthesised by the adapter.
      init?.onProgress?.({ bytesReceived: 100, totalBytes: total });
      init?.onProgress?.({ bytesReceived: 200, totalBytes: total });
      init?.onProgress?.({ bytesReceived: 300, totalBytes: total });
      const body = new Uint8Array(total);
      const resp = new Response(body, {
        status: 200,
        headers: { "Content-Length": String(total) },
      });
      // Spy that getReader was NOT called by the cache's own stream loop.
      Object.defineProperty(resp, "body", {
        get() {
          // Intentionally return a real stream — but if getReader is hit,
          // we'll know the cache fell back to streaming.
          const original = (resp as any).clone?.();
          if (original) {
            const r = original.body as ReadableStream<Uint8Array>;
            return new Proxy(r, {
              get(t, p, recv) {
                if (p === "getReader") getReaderCalls++;
                return Reflect.get(t, p, recv);
              },
            });
          }
          return null;
        },
      });
      return resp;
    });

    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];
    const handle = cache.get(URL_A);
    handle.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));
    await handle;

    // The three adapter-driven events were forwarded by the cache.
    expect(events.length).toBe(3);
    expect(events.map((e) => e.bytesReceived)).toEqual([100, 200, 300]);
    expect(events[2].percent).toBeCloseTo(1, 5);
    // The cache must NOT have run its own stream reader.
    expect(getReaderCalls).toBe(0);
  });

  it("falls back to streaming when the fetcher ignores init.onProgress", async () => {
    // Adapter accepts init.onProgress but never calls it — equivalent to a
    // plain fetch. The cache must fall back to its own stream reader and
    // emit per-chunk events itself.
    const chunks = [new Uint8Array(40), new Uint8Array(60)];
    fetcher = vi.fn(async (_url, _init) => streamingResponse(chunks, 100));

    // Per-chunk assertions below opt out of the default 100 ms source-side
    // coalescing (a dedicated test covers coalescing separately).
    cache = createMediaCache({ storage, request: fetcher, downloadProgressIntervalMs: 0 });

    const events: CacheDownloadProgressEvent[] = [];
    const handle = cache.get(URL_A);
    handle.on<CacheDownloadProgressEvent>("downloadProgress", (e) => events.push(e));
    await handle;

    expect(events.length).toBe(2);
    expect(events.map((e) => e.bytesReceived)).toEqual([40, 100]);
  });
});
