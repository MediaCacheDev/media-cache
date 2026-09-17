/**
 * A per-call `logLevel` exists so one problematic URL can be traced without
 * turning the level up for everything else the cache is doing - so the tests
 * that matter are the ones showing the *other* requests stay quiet.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLog, createRecordingLogger } from "../logging/index.js";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { LOG_LEVEL_ENV_VAR } from "../logging/index.js";

function setup() {
  const logger = createRecordingLogger();
  const fetcher = vi.fn(
    async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Content-Length": "3" },
      }),
  );
  const cache = createMediaCache({
    storage: new MemoryStorageAdapter(),
    request: fetcher,
    logger,
    // The default: nothing below `warn` is emitted.
    logLevel: "warn",
    // These tests count records exactly, and the automatic startup pass logs a
    // summary at info - unrelated noise that would land between assertions.
    sync: { onStartup: false },
  });
  return { cache, logger };
}

afterEach(() => {
  delete process.env[LOG_LEVEL_ENV_VAR];
});

describe("per-call logLevel", () => {
  it("emits debug records for the one request that asked, and not the others", async () => {
    const { cache, logger } = setup();

    await cache.get("https://e.test/quiet.mp4");
    // Memory storage warns once that it has no `src` to offer; that is a
    // property of the storage, not of this request's log level.
    expect(logger.records.filter((r) => r.event !== "storage.src_unavailable")).toEqual([]);

    await cache.get("https://e.test/loud.mp4", { logLevel: "debug" });

    const events = logger.records.map((r) => r.event);
    expect(events).toContain("cache.miss");
    expect(logger.records.every((r) => r.context?.url !== "https://e.test/quiet.mp4")).toBe(true);

    await cache.destroy();
  });

  it("leaves the cache's own level untouched afterwards", async () => {
    const { cache, logger } = setup();

    await cache.get("https://e.test/loud.mp4", { logLevel: "debug" });
    const afterTraced = logger.records.length;
    expect(afterTraced).toBeGreaterThan(0);

    await cache.get("https://e.test/quiet.mp4");
    expect(logger.records.length).toBe(afterTraced);

    await cache.destroy();
  });

  it("can also quiet a single noisy request", async () => {
    const logger = createRecordingLogger();
    const cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
      logger,
      logLevel: "debug",
      sync: { onStartup: false },
    });

    // `lifecycle.created` is already in there from construction.
    const afterCreate = logger.records.length;

    await cache.get("https://e.test/silent.mp4", { logLevel: "silent" });
    expect(logger.records.length).toBe(afterCreate);

    await cache.get("https://e.test/normal.mp4");
    expect(logger.records.length).toBeGreaterThan(afterCreate);

    await cache.destroy();
  });

  it("puts the producer's progress gate back once the traced request is done", async () => {
    const { cache } = setup();
    const emitter = (cache as unknown as { _emitter: { hasListenersFor(t: string): boolean } })
      ._emitter;

    // At `warn` the lifecycle listeners are not attached at all, which is what
    // keeps producers from building progress events nobody wants.
    expect(emitter.hasListenersFor("downloadProgress")).toBe(false);

    await Promise.all([
      cache.get("https://e.test/a.mp4", { logLevel: "trace" }),
      cache.get("https://e.test/a.mp4", { logLevel: "debug" }),
    ]);

    expect(emitter.hasListenersFor("downloadProgress")).toBe(false);
    await cache.destroy();
  });

  it("cannot hide records from someone debugging with the environment override", async () => {
    process.env[LOG_LEVEL_ENV_VAR] = "debug";
    const logger = createRecordingLogger();
    const cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 })),
      logger,
    });

    await cache.get("https://e.test/a.mp4", { logLevel: "silent" });

    expect(logger.records.length).toBeGreaterThan(0);
    await cache.destroy();
  });
});

describe("Log.at", () => {
  it("shares the sink and bound context, and only changes the threshold", () => {
    const logger = createRecordingLogger();
    const log = createLog({ sink: logger, level: "warn", defaults: { cacheId: "c1" } });

    log.debug("cache.hit", { cacheKey: "k" });
    expect(logger.records).toEqual([]);

    log.at("debug").debug("cache.hit", { cacheKey: "k" });
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "debug",
      event: "cache.hit",
      context: { cacheId: "c1", cacheKey: "k" },
    });
  });

  it("reports a throwing sink once per cache, not once per level", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = createLog({
      sink: {
        log() {
          throw new Error("sink down");
        },
      },
      level: "debug",
    });

    log.warn("cache.miss", { cacheKey: "k" });
    log.at("trace").trace("cache.memory_evicted", { cacheKey: "k" });

    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
