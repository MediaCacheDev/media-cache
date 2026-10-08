import { describe, expect, it } from "vitest";
import { CacheEventEmitter } from "../event-emitter.js";
import { createLog, createRecordingLogger, logBusEvents } from "../logging/index.js";

function setup(level: "silent" | "trace" | "debug" | "warn") {
  const emitter = new CacheEventEmitter();
  const logger = createRecordingLogger();
  const log = createLog({ sink: logger, level });
  const busLog = logBusEvents(emitter, log, { sizeOf: (cacheKey) => (cacheKey === "sized" ? 1234 : undefined) });
  return { emitter, logger, busLog, detach: () => busLog.detach() };
}

describe("bus → log translation", () => {
  it("logs the hit/miss pair with the fields the events already carry", () => {
    const { emitter, logger } = setup("debug");

    emitter.emit({ type: "cacheHit", timestamp: 0, cacheKey: "k1", size: 900, latencyMs: 3 });
    emitter.emit({ type: "cacheMiss", timestamp: 0, cacheKey: "k2" });

    expect(logger.records.map((r) => r.event)).toEqual(["cache.hit", "cache.miss"]);
    expect(logger.records[0]).toMatchObject({
      level: "debug",
      context: { cacheKey: "k1", bytes: 900, durationMs: 3 },
    });
  });

  it("leaves failure reporting to the caller, since the bus event is per-attempt", () => {
    // `strategies.ts` emits `downloadFailed` on every retry. Logging it here
    // would report `error` for downloads that go on to succeed, so the terminal
    // record is emitted by the catch that surfaces the error instead.
    const { emitter, logger } = setup("debug");

    emitter.emit({ type: "downloadFailed", timestamp: 0, cacheKey: "k", url: "https://e.test/a.mp4" });

    expect(logger.records).toEqual([]);
    expect(emitter.hasListenersFor("downloadFailed")).toBe(false);
  });

  it("keeps quiet about lifecycle detail at the default level", () => {
    const { emitter, logger } = setup("warn");

    emitter.emit({ type: "downloadStarted", timestamp: 0, cacheKey: "k", url: "https://e.test/a.mp4" });
    emitter.emit({ type: "cacheHit", timestamp: 0, cacheKey: "k", size: 1, latencyMs: 1 });
    emitter.emit({ type: "cacheEvicted", timestamp: 0, cacheKey: "k", reason: "lru", freedBytes: 1 });
    emitter.emit({ type: "cacheStored", timestamp: 0, cacheKey: "sized" });

    expect(logger.records).toEqual([]);
  });

  it("does not attach a progress listener below trace, so the producer gate stays closed", () => {
    // `strategies.ts` builds and dispatches progress events only when
    // `hasListenersFor("downloadProgress")` is true. A logging listener attached
    // unconditionally would turn that work on for every app, whether or not
    // anyone is reading the logs.
    for (const level of ["warn", "debug"] as const) {
      const { emitter, detach } = setup(level);
      expect(emitter.hasListenersFor("downloadProgress")).toBe(false);
      detach();
    }

    const { emitter, logger } = setup("trace");
    expect(emitter.hasListenersFor("downloadProgress")).toBe(true);

    emitter.emit({
      type: "downloadProgress",
      timestamp: 0,
      cacheKey: "k",
      bytesReceived: 10,
      totalBytes: 100,
      percent: 10,
    });
    expect(logger.records[0]).toMatchObject({
      level: "trace",
      event: "download.progress",
      context: { bytes: 10, totalBytes: 100 },
    });
  });

  it("attaches nothing at all when silenced", () => {
    const { emitter, logger } = setup("silent");

    for (const type of ["cacheHit", "cacheStored", "cacheEvicted"] as const) {
      expect(emitter.hasListenersFor(type)).toBe(false);
    }
    emitter.emit({ type: "cacheHit", timestamp: 0, cacheKey: "k", size: 1, latencyMs: 1 });
    expect(logger.records).toEqual([]);
  });

  it("takes the stored size from the resolver, since the event omits it", () => {
    const { emitter, logger } = setup("debug");

    emitter.emit({ type: "cacheStored", timestamp: 0, cacheKey: "sized" });
    emitter.emit({ type: "cacheStored", timestamp: 0, cacheKey: "unknown" });

    expect(logger.records[0].context).toMatchObject({ cacheKey: "sized", bytes: 1234 });
    expect(logger.records[1].context).not.toHaveProperty("bytes");
  });

  it("describes an invalidation by its mode", () => {
    const { emitter, logger } = setup("debug");

    emitter.emit({ type: "cacheInvalidated", timestamp: 0, cacheKey: "*", mode: "tag", tags: ["hero", "v2"] });

    expect(logger.records[0].context).toMatchObject({ mode: "tag", tag: "hero,v2" });
    expect(logger.records[0].context).not.toHaveProperty("cacheKey");
  });

  it("stops logging once detached", () => {
    const { emitter, logger, detach } = setup("debug");

    detach();
    emitter.emit({ type: "cacheHit", timestamp: 0, cacheKey: "k", size: 1, latencyMs: 1 });

    expect(logger.records).toEqual([]);
    expect(emitter.listenerCount("cacheHit")).toBe(0);
  });
});
