import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { CacheDownloadProgressEvent, MediaCache } from "../types.js";

/**
 * Subscription-driven producer cadence — end-to-end through the real facade.
 *
 * The unit tests in `event-emitter.test.ts` assert the cadence *registry*
 * (min-aggregation / relax). These tests instead drive a **real streaming
 * download** through the public `cache.get(...).on(...)` facade and prove the
 * *producer itself* retunes: a coarse cache-wide default is tightened by a
 * fine `handle.on(..., { everyMs })` subscription, and the effect is observed
 * by a **raw, unthrottled sibling listener that requested no cadence at all**.
 *
 * Because the sibling has no throttle of its own, any change in how many
 * events it receives can only come from the source emit rate — i.e. the
 * producer, not consumer-side filtering. This mirrors the C++ core suite
 * `test_download_progress.cpp` (`PerKeyCadence_MakesInFlightProducerFiner` /
 * `ClearCadence_RelaxesBackToDefault`) at the JS SDK boundary.
 */

const URL_A = "https://cdn.example.com/cadence-a.bin";
const URL_B = "https://cdn.example.com/cadence-b.bin";

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * A Response whose body streams `count` equal chunks spaced `gapMs` apart in
 * real time, so a time-based producer interval has something to coalesce.
 */
function timedStreamingResponse(
  count: number,
  chunkSize: number,
  gapMs: number,
): Response {
  const total = count * chunkSize;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < count; i++) {
        controller.enqueue(new Uint8Array(chunkSize));
        // Space chunks so wall-clock time advances between producer ticks.
        if (i < count - 1) await delay(gapMs);
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Length": String(total),
      "Content-Type": "application/octet-stream",
    },
  });
}

describe("downloadProgress subscription-driven producer cadence (e2e)", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof vi.fn>;

  const CHUNKS = 10;
  const CHUNK = 4 * 1024;
  const GAP_MS = 25; // ~225 ms total download

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = vi.fn(async () => timedStreamingResponse(CHUNKS, CHUNK, GAP_MS));
  });

  it("a fine handle.on({ everyMs }) retunes the producer finer — a raw sibling observer sees the extra ticks", async () => {
    // Wide cache-wide default: on its own the producer collapses to
    // leading + terminal for the whole ~225 ms download.
    const cache: MediaCache = createMediaCache({
      storage,
      request: fetcher,
      downloadProgressIntervalMs: 10_000,
    });

    const handle = cache.get(URL_A);

    // Raw, unthrottled, cadence-less observer — a pure window into the
    // producer's emit rate. It registers NO everyMs, so it cannot filter.
    const rawEvents: CacheDownloadProgressEvent[] = [];
    const offRaw = cache.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      (e) => rawEvents.push(e),
    );

    // Fine subscriber on the SAME key — this is what tightens the producer.
    const offFine = handle.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      () => {},
      { everyMs: 5 },
    );

    await handle;
    offFine();
    offRaw();

    // With the producer retuned to ~5 ms (finer than the 25 ms chunk gap),
    // the raw sibling sees roughly one tick per chunk — far more than the
    // leading+terminal pair it would get at the 10 s default.
    expect(rawEvents.length).toBeGreaterThanOrEqual(6);
    // Terminal is always flushed with the final byte count / 100%.
    expect(rawEvents[rawEvents.length - 1].bytesReceived).toBe(CHUNKS * CHUNK);
    expect(rawEvents[rawEvents.length - 1].percent).toBeCloseTo(1, 5);
  });

  it("without any fine subscriber the raw observer only sees the coarse default (leading + terminal)", async () => {
    const cache: MediaCache = createMediaCache({
      storage,
      request: fetcher,
      downloadProgressIntervalMs: 10_000,
    });

    const handle = cache.get(URL_A);
    const rawEvents: CacheDownloadProgressEvent[] = [];
    const offRaw = cache.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      (e) => rawEvents.push(e),
    );

    await handle;
    offRaw();

    // No cadence request anywhere → producer stays at the 10 s default:
    // leading emit + terminal flush, nothing in between.
    expect(rawEvents.length).toBeLessThanOrEqual(3);
    expect(rawEvents[rawEvents.length - 1].bytesReceived).toBe(CHUNKS * CHUNK);
  });

  it("the producer relaxes back to the default once the fine subscriber unsubscribes", async () => {
    const cache: MediaCache = createMediaCache({
      storage,
      request: fetcher,
      downloadProgressIntervalMs: 10_000,
    });

    // Phase 1: a fine subscriber is live for a first download → producer fine.
    const h1 = cache.get(URL_A);
    const fineEvents: CacheDownloadProgressEvent[] = [];
    const offFine = h1.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      (e) => fineEvents.push(e),
      { everyMs: 5 },
    );
    await h1;
    offFine(); // fine observer leaves → its cadence request is withdrawn

    expect(fineEvents.length).toBeGreaterThanOrEqual(6);

    // Phase 2: fresh key, only a raw observer. The registry has relaxed, so
    // the producer is back at the coarse 10 s default.
    const h2 = cache.get(URL_B);
    const rawEvents: CacheDownloadProgressEvent[] = [];
    const offRaw = cache.on<CacheDownloadProgressEvent>(
      "downloadProgress",
      (e) => rawEvents.push(e),
    );
    await h2;
    offRaw();

    expect(rawEvents.length).toBeLessThanOrEqual(3);
    expect(rawEvents[rawEvents.length - 1].bytesReceived).toBe(CHUNKS * CHUNK);
  });
});
