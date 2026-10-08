/**
 * Tests for paths that used to fail, degrade or recover in silence.
 *
 * These assert *that we say something, at the right level*, rather than pinning
 * exact wording. Each case corresponds to a real question someone would ask of a
 * misbehaving cache: why is this being downloaded twice, why are my ranges
 * ignored, why did my signed URL stop working.
 */
import { describe, expect, it, vi } from "vitest";
import { createCompositeManager } from "../composite.js";
import { resolveCacheKey } from "../cache-key.js";
import { createLog, createRecordingLogger } from "../logging/index.js";
import { probeRangeSupport } from "../range-fetch.js";
import { resolveSignedUrl } from "../signed-url.js";
import { MemoryReadCache } from "../memory-read-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { TeeBuffer } from "../tee-buffer.js";

function recording(level: "trace" | "debug" | "warn" = "debug") {
  const logger = createRecordingLogger();
  return { logger, log: createLog({ sink: logger, level }) };
}

describe("logging coverage for silent paths", () => {
  it("flags a body-carrying request whose key can only see the URL", () => {
    const { logger, log } = recording("warn");

    const cacheKey = resolveCacheKey("https://e.test/api", { method: "POST" }, undefined, log);

    expect(cacheKey).toBeTruthy();
    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "api.misuse",
      context: { method: "POST", reason: "derived-key-for-body-request" },
    });
  });

  it("says nothing for a GET, which cannot collide this way", () => {
    const { logger, log } = recording("warn");
    resolveCacheKey("https://e.test/a.mp4", { method: "GET" }, undefined, log);
    expect(logger.records).toEqual([]);
  });

  describe("range probe", () => {
    const headResponse = (init: { ok: boolean; headers?: Record<string, string> }) =>
      vi.fn(async () => new Response(null, { status: init.ok ? 200 : 404, headers: init.headers }));

    it("reports a server that answers but does not do ranges", async () => {
      const { logger, log } = recording();

      const result = await probeRangeSupport("https://e.test/a.mp4", headResponse({ ok: true }), undefined, { log });

      expect(result.supportsRanges).toBe(false);
      expect(logger.records[0]).toMatchObject({
        level: "debug",
        event: "http.range_unsupported",
        context: { reason: "no-accept-ranges-header" },
      });
    });

    it("says nothing when ranges are supported", async () => {
      const { logger, log } = recording();
      const fetcher = headResponse({ ok: true, headers: { "Accept-Ranges": "bytes", "Content-Length": "10" } });

      const result = await probeRangeSupport("https://e.test/a.mp4", fetcher, undefined, { log });

      expect(result).toEqual({ supportsRanges: true, totalSize: 10 });
      expect(logger.records).toEqual([]);
    });

    it("distinguishes a rejected probe from a thrown one", async () => {
      const { logger, log } = recording();

      await probeRangeSupport("https://e.test/a.mp4", headResponse({ ok: false }), undefined, { log });
      await probeRangeSupport(
        "https://e.test/a.mp4",
        vi.fn(async () => {
          throw new Error("dns");
        }),
        undefined,
        { log },
      );

      expect(logger.records.map((r) => r.context?.reason)).toEqual(["probe-rejected", "probe-failed"]);
      expect(logger.records[0].context).toMatchObject({ httpStatus: 404 });
      expect(logger.records[1].context?.error).toBeInstanceOf(Error);
    });
  });

  describe("signed URLs", () => {
    it("times the resolver and names why it ran", async () => {
      const { logger, log } = recording();

      await resolveSignedUrl("k", async () => ({ url: "https://e.test/a.mp4?sig=abc" }), null, null, log);

      expect(logger.records[0]).toMatchObject({
        level: "debug",
        event: "signed_url.resolved",
        context: { cacheKey: "k", reason: "no-cached-url" },
      });
      expect(logger.records[0].context?.durationMs).toBeTypeOf("number");
    });

    it("reports a resolver that throws, and still propagates it", async () => {
      const { logger, log } = recording("warn");
      const boom = new Error("no credentials");

      await expect(
        resolveSignedUrl(
          "k",
          async () => {
            throw boom;
          },
          null,
          null,
          log,
        ),
      ).rejects.toThrow("no credentials");

      expect(logger.records).toHaveLength(1);
      expect(logger.records[0]).toMatchObject({
        level: "warn",
        event: "signed_url.resolve_failed",
        context: { cacheKey: "k", error: boom },
      });
    });

    it("reports a resolver that hands back an already-expired URL", async () => {
      const { logger, log } = recording("warn");
      const expiresAt = Date.now() - 60_000;

      await resolveSignedUrl("k", async () => ({ url: "https://e.test/a.mp4", expiresAt }), null, null, log);

      expect(logger.records).toHaveLength(1);
      expect(logger.records[0]).toMatchObject({
        level: "warn",
        event: "signed_url.expired",
        context: { cacheKey: "k", reason: "resolver-returned-expired" },
      });
      expect(logger.records[0].context?.ageMs).toBeGreaterThan(0);
    });

    it("does not re-resolve, or report, a URL that is still good", async () => {
      const { logger, log } = recording();
      const resolver = vi.fn();

      const result = await resolveSignedUrl("k", resolver, "https://e.test/a.mp4", Date.now() + 600_000, log);

      expect(result.url).toBe("https://e.test/a.mp4");
      expect(resolver).not.toHaveBeenCalled();
      expect(logger.records).toEqual([]);
    });
  });

  it("reports a corrupt composite member map as recovered data loss", async () => {
    const { logger, log } = recording("warn");
    const storage = new MemoryStorageAdapter();
    await storage.write("parent:members", new TextEncoder().encode("{not json").buffer as ArrayBuffer);
    const manager = createCompositeManager({ storage, log });

    // Any read of the map goes through loadMemberMap.
    await manager.composite("parent").members().list();

    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "storage.corrupt",
      context: { cacheKey: "parent", reason: "member-map-unreadable" },
    });
  });

  it("keeps memory-cache eviction at trace, where routine detail belongs", () => {
    const { logger: quiet, log: debugLog } = recording("debug");
    const small = new MemoryReadCache({ maxBytes: 100 }, debugLog);
    small.write("a", new ArrayBuffer(80));
    small.write("b", new ArrayBuffer(80));
    expect(quiet.records).toEqual([]);

    const { logger, log } = recording("trace");
    const traced = new MemoryReadCache({ maxBytes: 100 }, log);
    traced.write("a", new ArrayBuffer(80));
    traced.write("b", new ArrayBuffer(80));

    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "trace",
      event: "cache.memory_evicted",
      context: { cacheKey: "a", bytes: 80 },
    });
  });

  it("reports a tee capacity that cannot be honoured", () => {
    const { logger, log } = recording("warn");

    new TeeBuffer({}, log).resize("k", 1);

    expect(logger.records).toHaveLength(1);
    expect(logger.records[0]).toMatchObject({
      level: "warn",
      event: "config.option_downgraded",
      context: { field: "teeBuffer.capacity", reason: "below-minimum" },
    });
  });
});
