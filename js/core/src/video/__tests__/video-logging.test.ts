/**
 * Logging coverage for the streaming path.
 *
 * The questions these records exist to answer: did the probe find range support,
 * where is the metadata box, why did playback stop, and is the player
 * integration actually engaged.
 */
import { describe, expect, it, vi } from "vitest";
import { createLog, createRecordingLogger } from "../../logging/index.js";
import { CacheEventEmitter } from "../../event-emitter.js";
import { RangeStore } from "../../range-store.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import { createStreamingSession } from "../streaming-cache.js";

function session(level: "debug" | "warn", fetcher: typeof fetch) {
  const logger = createRecordingLogger();
  const storage = new MemoryStorageAdapter();
  const s = createStreamingSession(
    "k",
    "https://e.test/a.mp4",
    new RangeStore(storage),
    fetcher as never,
    new CacheEventEmitter(),
    { log: createLog({ sink: logger, level }) },
  );
  return { session: s, logger };
}

/**
 * A fetcher whose HEAD reports the size, and whose GET either honours the range
 * (206) or ignores it and returns the whole body (200) — the latter being how a
 * server without range support actually behaves, and what the session treats as
 * the definitive answer.
 */
function rangeFetcher(options: { ranges?: boolean; totalSize?: number } = {}) {
  const total = options.totalSize ?? 2048;
  const ranges = options.ranges !== false;
  return vi.fn(async (_url: string, init?: { method?: string }) => {
    if (init?.method === "HEAD") {
      const headers: Record<string, string> = { "Content-Length": String(total) };
      if (ranges) headers["Accept-Ranges"] = "bytes";
      return new Response(null, { status: 200, headers });
    }
    if (!ranges) {
      return new Response(new ArrayBuffer(total), {
        status: 200,
        headers: { "Content-Length": String(total) },
      });
    }
    return new Response(new ArrayBuffer(total), {
      status: 206,
      headers: { "Content-Range": `bytes 0-${total - 1}/${total}`, "Content-Length": String(total) },
    });
  });
}

describe("streaming session logging", () => {
  it("records what the opening probe established", async () => {
    const { session: s, logger } = session("debug", rangeFetcher({ totalSize: 4096 }) as never);

    await s.requestRange(0, 15);

    const probe = logger.records.find((r) => r.event === "video.probe_resolved");
    expect(probe).toMatchObject({
      level: "debug",
      context: { cacheKey: "k", reason: "network", totalBytes: 4096 },
    });
  });

  it("distinguishes a server without range support", async () => {
    const { session: s, logger } = session("debug", rangeFetcher({ ranges: false }) as never);

    await s.requestRange(0, 15).catch(() => {});

    // Two records tell the story: the probe said no, and the session noted it.
    expect(logger.records.some((r) => r.event === "http.range_unsupported")).toBe(true);
    expect(logger.records.find((r) => r.event === "video.probe_resolved")?.context).toMatchObject({
      reason: "network-no-ranges",
    });
  });

  it("reports holes in a cache-only read, which the player experiences as a stall", async () => {
    const logger = createRecordingLogger();
    const storage = new MemoryStorageAdapter();
    const s = createStreamingSession(
      "k",
      "https://e.test/a.mp4",
      new RangeStore(storage),
      rangeFetcher() as never,
      new CacheEventEmitter(),
      { log: createLog({ sink: logger, level: "warn" }), strategy: "cache-only" },
    );

    await s.requestRange(0, 99);

    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "video.gap_served",
      context: { cacheKey: "k", count: 1, rangeStart: 0, rangeLength: 100 },
    });
  });

  it("keeps a healthy session silent at the default level", async () => {
    const { session: s, logger } = session("warn", rangeFetcher() as never);

    await s.requestRange(0, 15);

    expect(logger.records).toEqual([]);
  });
});
