import { describe, it, expect, vi, beforeEach } from "vitest";
import { createStreamingAdapter } from "../streaming-adapter.js";
import { CacheEventEmitter } from "../../event-emitter.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import type { Fetcher, ByteRange } from "../../types.js";
import type { AdapterBufferProgressEvent, AdapterSeekReadyEvent, AdapterStreamReadyEvent } from "../adapter-events.js";

const FILE_SIZE = 1_000_000;
const CHUNK_SIZE = 128 * 1024;

function createRangeFetcher(): Fetcher {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const rangeHeader = init?.headers
      ? (init.headers as Record<string, string>)["Range"] ?? new Headers(init.headers).get("Range")
      : null;

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const start = parseInt(match[1]);
        const end = match[2] ? parseInt(match[2]) : Math.min(start + CHUNK_SIZE - 1, FILE_SIZE - 1);
        const len = end - start + 1;
        return new Response(new Uint8Array(len) as unknown as BodyInit, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-${end}/${FILE_SIZE}`,
            "Content-Length": String(len),
            "Content-Type": "video/mp4",
            "Accept-Ranges": "bytes",
          },
        });
      }
    }

    return new Response(new Uint8Array(CHUNK_SIZE) as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(FILE_SIZE),
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
      },
    });
  };
}

describe("StreamingPlayerAdapter", () => {
  let adapter: ReturnType<typeof createStreamingAdapter>;
  let storage: MemoryStorageAdapter;
  let emitter: CacheEventEmitter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    emitter = new CacheEventEmitter();
    adapter = createStreamingAdapter(
      "test-video",
      "https://cdn.example.com/video.mp4",
      storage,
      createRangeFetcher(),
      emitter,
      { prefetchWindowMs: 5000, pauseDownloadOnPause: true }
    );
  });

  it("returns the stream URL via getStreamUri()", () => {
    expect(adapter.getStreamUri()).toBe("https://cdn.example.com/video.mp4");
  });

  it("starts with empty buffered ranges", async () => {
    const ranges = await adapter.getBufferedRanges();
    expect(ranges).toEqual([]);
  });

  it("starts with 0% buffered", async () => {
    const percent = await adapter.getBufferedPercent();
    expect(percent).toBe(0);
  });

  it("emits bufferProgress on seek", async () => {
    const events: AdapterBufferProgressEvent[] = [];
    adapter.on("bufferProgress", (e: AdapterBufferProgressEvent) => events.push(e));

    await adapter.onSeek(0);

    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toHaveProperty("bufferedRanges");
    expect(events[0]).toHaveProperty("bufferedPercent");
    expect(events[0]).toHaveProperty("totalSize");
  });

  it("emits seekReady when data around seek target is available", async () => {
    const events: AdapterSeekReadyEvent[] = [];
    adapter.on("seekReady", (e: AdapterSeekReadyEvent) => events.push(e));

    await adapter.onSeek(5000);

    expect(events.length).toBe(1);
    expect(events[0].timeMs).toBe(5000);
  });

  it("emits streamReady on first data availability", async () => {
    const events: AdapterStreamReadyEvent[] = [];
    adapter.on("streamReady", (e: AdapterStreamReadyEvent) => events.push(e));

    await adapter.onSeek(0);

    expect(events.length).toBe(1);
    expect(events[0].uri).toBe("https://cdn.example.com/video.mp4");
  });

  it("onBufferRequest fetches the requested range", async () => {
    const events: AdapterBufferProgressEvent[] = [];
    adapter.on("bufferProgress", (e: AdapterBufferProgressEvent) => events.push(e));

    await adapter.onBufferRequest({ fromBytes: 0, toBytes: 65535 });

    expect(events.length).toBeGreaterThan(0);
    const ranges = await adapter.getBufferedRanges();
    expect(ranges.length).toBeGreaterThan(0);
    expect(ranges[0].fromBytes).toBe(0);
  });

  it("onPause with pauseDownloadOnPause stops prefetching", () => {
    adapter.onPlay(0);
    adapter.onPause();
    // No crash, prefetch timer cleared
  });

  it("onPlaybackEnd stops prefetching", () => {
    adapter.onPlay(0);
    adapter.onPlaybackEnd();
    // No crash, prefetch timer cleared
  });

  it("destroy cleans up", () => {
    adapter.onPlay(0);
    adapter.destroy();
    // No crash
  });

  it("exposes the underlying session", () => {
    expect(adapter.session).toBeTruthy();
    expect(adapter.session).toHaveProperty("abort");
    expect(adapter.session).toHaveProperty("getBufferedRanges");
  });

  it("bidirectional flow: player events cause adapter events", async () => {
    const bufferEvents: any[] = [];
    const seekEvents: any[] = [];
    const streamEvents: any[] = [];

    adapter.on("bufferProgress", (e: any) => bufferEvents.push(e));
    adapter.on("seekReady", (e: any) => seekEvents.push(e));
    adapter.on("streamReady", (e: any) => streamEvents.push(e));

    // Player seeks to beginning
    await adapter.onSeek(0);
    expect(seekEvents.length).toBe(1);
    expect(streamEvents.length).toBe(1);
    expect(bufferEvents.length).toBeGreaterThan(0);

    // Player starts playing
    adapter.onPlay(0);

    // Player seeks to middle
    await adapter.onSeek(500_000);
    expect(seekEvents.length).toBe(2);
    expect(seekEvents[1].timeMs).toBe(500_000);

    // Player pauses
    adapter.onPause();

    // Player ends
    adapter.onPlaybackEnd();

    adapter.destroy();
  });
});
