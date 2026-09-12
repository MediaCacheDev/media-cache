import { describe, it, expect, vi, beforeEach } from "vitest";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { RangeStore } from "../range-store.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { createStreamingSession } from "../video/streaming-cache.js";

const FILE_SIZE = 256 * 1024;

function createTestData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

function createRangeFetcher(data: ArrayBuffer) {
  const calls: Array<{ fromBytes: number; toBytes: number }> = [];

  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const rangeHeader = init?.headers
      ? (init.headers as Record<string, string>)["Range"]
      : undefined;

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const fromBytes = parseInt(match[1], 10);
        const toBytes = match[2] ? parseInt(match[2], 10) : data.byteLength;
        calls.push({ fromBytes, toBytes });
        const slice = data.slice(fromBytes, toBytes);
        return new Response(new Uint8Array(slice) as unknown as BodyInit, {
          status: 206,
          headers: {
            "Content-Range": `bytes -/`,
            "Content-Length": String(slice.byteLength),
            "Accept-Ranges": "bytes",
          },
        });
      }
    }

    calls.push({ fromBytes: 0, toBytes: data.byteLength });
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

const URL_BASE = "https://cdn.example.com/";

const MEDIA_TYPES = [
  { name: "MP4 video",  ext: "video.mp4" },
  { name: "WebM video", ext: "video.webm" },
  { name: "JPEG image", ext: "photo.jpg" },
  { name: "PNG image",  ext: "screenshot.png" },
  { name: "MP3 audio",  ext: "track.mp3" },
  { name: "PDF document", ext: "doc.pdf" },
  { name: "Binary blob", ext: "data.bin" },
];

describe("Resumable downloads", () => {
  let storage: MemoryStorageAdapter;
  let rangeStore: RangeStore;
  let data: ArrayBuffer;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    rangeStore = new RangeStore(storage);
    data = createTestData(FILE_SIZE);
  });

  describe("Resume from partial cache", () => {
    for (const media of MEDIA_TYPES) {
      it(`${media.name}: resumes from pre-existing partial data`, async () => {
        const url = URL_BASE + media.ext;
        const partialEnd = Math.floor(FILE_SIZE * 0.4);

        await rangeStore.writeRange(url, 0, data.slice(0, partialEnd));

        const rangesBefore = (await rangeStore.getRangeMap(url)).getAll();
        expect(rangesBefore.length).toBe(1);
        expect(rangesBefore[0].toBytes).toBe(partialEnd);

        const { fn: fetcher, calls } = createRangeFetcher(data);
        const emitter = new CacheEventEmitter();
        const session = createStreamingSession(
          url, url, rangeStore, fetcher, emitter
        );

        await session.requestRange(0, FILE_SIZE);

        expect(calls.length).toBeGreaterThan(0);
        const firstRangeCall = calls.find((c) => c.fromBytes > 0);
        expect(firstRangeCall).toBeDefined();
        if (firstRangeCall) {
          expect(firstRangeCall.fromBytes).toBeGreaterThanOrEqual(partialEnd - 1024);
        }

        const pct = await session.getBufferedPercent();
        expect(pct).toBeGreaterThanOrEqual(0.99);

        session.abort();
      });
    }
  });

  describe("No redundant fetch for cached ranges", () => {
    it("requesting a fully cached range triggers no fetch", async () => {
      const url = URL_BASE + "cached-chunk.mp4";
      const { fn: fetcher, calls } = createRangeFetcher(data);
      const emitter = new CacheEventEmitter();
      const session = createStreamingSession(
        url, url, rangeStore, fetcher, emitter
      );

      await session.requestRange(0, 50_000);
      const callsAfterInit = calls.length;

      await session.requestRange(1024, 30_000);
      expect(calls.length).toBe(callsAfterInit);

      session.abort();
    });
  });

  describe("Gap filling", () => {
    it("only fetches missing bytes between cached regions", async () => {
      const url = URL_BASE + "gapped.mp4";

      await rangeStore.writeRange(url, 0, data.slice(0, 50_000));
      await rangeStore.writeRange(url, 150_000, data.slice(150_000, 200_000));

      const { fn: fetcher, calls } = createRangeFetcher(data);
      const emitter = new CacheEventEmitter();
      const session = createStreamingSession(
        url, url, rangeStore, fetcher, emitter
      );

      await session.requestRange(0, 200_000);

      const gapCalls = calls.filter((c) => c.fromBytes >= 32_000);
      expect(gapCalls.length).toBeGreaterThan(0);
      for (const call of gapCalls) {
        expect(call.fromBytes).toBeGreaterThanOrEqual(49_000);
        expect(call.toBytes).toBeLessThanOrEqual(151_000);
      }

      session.abort();
    });
  });

  describe("Sparse cache from multiple seeks", () => {
    it("tracks non-contiguous ranges correctly", async () => {
      const url = URL_BASE + "sparse.mp4";
      const { fn: fetcher } = createRangeFetcher(data);
      const emitter = new CacheEventEmitter();
      const session = createStreamingSession(
        url, url, rangeStore, fetcher, emitter
      );

      await session.requestRange(0, 10_000);
      await session.requestRange(100_000, 110_000);
      await session.requestRange(200_000, 210_000);

      const ranges = await session.getBufferedRanges();
      expect(ranges.length).toBe(3);

      const totalCached = ranges.reduce((s, r) => s + (r.toBytes - r.fromBytes), 0);
      expect(totalCached).toBeLessThan(FILE_SIZE * 0.25);

      session.abort();
    });
  });

  describe("Abort preserves partial data", () => {
    it("data survives abort, new session resumes from it", async () => {
      const url = URL_BASE + "abort-resume.mp4";
      const { fn: fetcher, calls } = createRangeFetcher(data);
      const emitter1 = new CacheEventEmitter();
      const session1 = createStreamingSession(
        url, url, rangeStore, fetcher, emitter1
      );

      await session1.requestRange(0, 80_000);
      session1.abort();

      const rangesAfterAbort = (await rangeStore.getRangeMap(url)).getAll();
      expect(rangesAfterAbort.length).toBeGreaterThan(0);

      calls.length = 0;
      const emitter2 = new CacheEventEmitter();
      const session2 = createStreamingSession(
        url, url, rangeStore, fetcher, emitter2
      );

      await session2.requestRange(0, 80_000);

      const beyondCachedCalls = calls.filter((c) => c.fromBytes >= 80_000);
      expect(beyondCachedCalls.length).toBe(0);

      const ranges = await session2.getBufferedRanges();
      const totalCached = ranges.reduce((s, r) => s + (r.toBytes - r.fromBytes), 0);
      expect(totalCached).toBeGreaterThanOrEqual(79_000);

      session2.abort();
    });
  });

  describe("Complete file detection", () => {
    it("isComplete() reports true once full file is cached", async () => {
      const url = URL_BASE + "complete-check.mp4";

      await rangeStore.writeRange(url, 0, data);

      const { fn: fetcher } = createRangeFetcher(data);
      const emitter = new CacheEventEmitter();
      const session = createStreamingSession(
        url, url, rangeStore, fetcher, emitter
      );

      await session.requestRange(0, 1024);

      const complete = await session.isComplete();
      expect(complete).toBe(true);

      session.abort();
    });
  });
});
