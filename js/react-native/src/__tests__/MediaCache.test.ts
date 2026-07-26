/**
 * Tests for serializeConfig and MediaCache TS wrapper.
 *
 * react-native is aliased to __mocks__/react-native.ts via vitest.config.ts
 * to avoid Flow syntax parsing issues.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { serializeConfig, attachBodyMethods } from "../MediaCache";

describe("serializeConfig", () => {
  it("applies all defaults from config", () => {
    const result = serializeConfig({ name: "test" });
    expect(result.name).toBe("test");
    expect(result.location).toBe("cache");
    expect(result.maxSizeBytes).toBe(500 * 1024 * 1024);
    expect(result.defaultStrategy).toBe(0);
    expect(result.defaultTTL).toBe(-1);
    expect(result.maxConcurrentDownloads).toBe(0); // 0 == unlimited
    expect(result.logLevel).toBe("warn");
    expect(result.forwardLogs).toBe(false);
    expect(result.forwardTrace).toBe(false);
    expect(result.redactUrls).toBe(true);
    expect(result.retryConfigJson).toBeNull();
    expect(result.evictionPolicy).toBe("decay");
    expect(result.proactiveSweepEnabled).toBe(false);
    expect(result.idleDecayEnabled).toBe(false);
    expect(result.videoChunkingEnabled).toBe(false);
  });

  it("maps strategy strings to numbers", () => {
    expect(serializeConfig({ name: "t", defaultStrategy: "network-first" }).defaultStrategy).toBe(1);
    expect(serializeConfig({ name: "t", defaultStrategy: "stale-while-revalidate" }).defaultStrategy).toBe(2);
    expect(serializeConfig({ name: "t", defaultStrategy: "cache-only" }).defaultStrategy).toBe(3);
    expect(serializeConfig({ name: "t", defaultStrategy: "network-only" }).defaultStrategy).toBe(4);
  });

  it("serialises the two-lane RetryConfig as a JSON string", () => {
    const result = serializeConfig({
      name: "t",
      retry: {
        http: {
          enabled: true,
          maxRetries: 4,
          backoff: "exponential",
          backoffDelayMs: 500,
          maxBackoffDelayMs: 30_000,
          backoffJitter: 0.2,
          perStatusCode: {
            429: { retry: true, backoffMs: 1000, maxRetries: 3 },
            500: { retry: false },
          },
        },
        transport: {
          enabled: true,
          maxRetries: 2,
          waitForReconnect: true,
          reconnectWaitMs: -1,
        },
      },
    });
    expect(result.retryConfigJson).toBeTypeOf("string");
    const parsed = JSON.parse(result.retryConfigJson!);
    expect(parsed).toEqual({
      http: {
        enabled: true,
        maxRetries: 4,
        backoff: "exponential",
        backoffDelayMs: 500,
        maxBackoffDelayMs: 30_000,
        backoffJitter: 0.2,
        perStatusCode: {
          429: { retry: true, backoffMs: 1000, maxRetries: 3 },
          500: { retry: false },
        },
      },
      transport: {
        enabled: true,
        maxRetries: 2,
        waitForReconnect: true,
        reconnectWaitMs: -1,
      },
    });
  });

  it("serializes proactive sweep config", () => {
    const result = serializeConfig({
      name: "t",
      proactiveSweep: { enabled: true, targetPercent: 80, intervalHours: 6 },
    });
    expect(result.proactiveSweepEnabled).toBe(true);
    expect(result.proactiveSweepTargetPct).toBe(80);
    expect(result.proactiveSweepIntervalHours).toBe(6);
  });

  it("serializes idle cache decay config", () => {
    const result = serializeConfig({
      name: "t",
      idleCacheDecay: { enabled: true, halfLifeDays: 14, minBudgetBytes: 1000, sweepIntervalHours: 12 },
    });
    expect(result.idleDecayEnabled).toBe(true);
    expect(result.idleDecayHalfLifeDays).toBe(14);
    expect(result.idleDecayMinBudgetBytes).toBe(1000);
    expect(result.idleDecaySweepIntervalHours).toBe(12);
  });

  it("serializes video chunking config", () => {
    const result = serializeConfig({
      name: "t",
      videoChunking: { enabled: true, chunkSizeBytes: 4 * 1024 * 1024, defaultEvictionGranularity: "chunk" },
    });
    expect(result.videoChunkingEnabled).toBe(true);
    expect(result.videoChunkSizeBytes).toBe(4 * 1024 * 1024);
    expect(result.videoChunkDefaultEvictionGranularity).toBe("chunk");
  });

  it("serializes cache-level videoPrefetch defaults", () => {
    const result = serializeConfig({
      name: "t",
      videoPrefetch: {
        downloadMode: "full",
        prefetchBytes: 1024,
        prefetchSeconds: 3,
        fetchAheadSeconds: 8,
      },
    });
    expect(result.videoDefaultDownloadMode).toBe("full");
    expect(result.videoPrefetchBytes).toBe(1024);
    expect(result.videoPrefetchSeconds).toBe(3);
    expect(result.videoFetchAheadSeconds).toBe(8);
  });

  it("defaults videoPrefetch fields when omitted", () => {
    const result = serializeConfig({ name: "t" });
    expect(result.videoDefaultDownloadMode).toBe("progressive");
    expect(result.videoPrefetchBytes).toBe(0);
    expect(result.videoFetchAheadSeconds).toBe(0);
  });

  it("serializes all boolean/string options", () => {
    const result = serializeConfig({
      name: "t",
      location: "files",
      basePath: "/custom/path",
      logLevel: "debug",
      redactUrls: false,
      evictionPolicy: "lru",
      ignoreServerHeaders: true,
    });
    expect(result.location).toBe("files");
    expect(result.basePath).toBe("/custom/path");
    expect(result.logLevel).toBe("debug");
    expect(result.redactUrls).toBe(false);
    expect(result.evictionPolicy).toBe("lru");
    expect(result.ignoreServerHeaders).toBe(true);
  });

  it("serializes cache plugins: string shorthand, object form, filters non-scalar values", () => {
    const result = serializeConfig({
      name: "t",
      plugins: [
        "simple-plugin",
        { type: "encrypt", key: 42, mode: "xor", verbose: true },
        // Non-scalar values should be stripped — no bridge crossings for large data.
        { type: "hash", payload: { nested: "stuff" } as unknown as string, scalar: "ok" },
      ],
    });
    expect(result.plugins).toHaveLength(3);
    expect(result.plugins[0]).toEqual({ type: "simple-plugin" });
    expect(result.plugins[1]).toEqual({ type: "encrypt", key: 42, mode: "xor", verbose: true });
    expect(result.plugins[2]).toEqual({ type: "hash", scalar: "ok" });
  });

  it("defaults plugins to empty array when not set", () => {
    const result = serializeConfig({ name: "t" });
    expect(result.plugins).toEqual([]);
  });
});

// Mock-based MediaCache tests removed — these are covered by Detox device
// integration tests which exercise the real native bridge.
// Only serializeConfig tests (above) are kept as they test pure function logic.

describe("attachBodyMethods", () => {
  let originalFetch: typeof fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    // Make sure each test starts with a clean JSI install state and no
    // host fn installed, so the fetch-fallback path is exercised by default.
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes;
  });

  const wire = {
    src: "file:///cache/photo.jpg",
    fromCache: true,
    sizeBytes: 1024,
    key: "https://cdn.example.com/photo.jpg",
  };

  const utf8 = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

  it("preserves wire fields verbatim", () => {
    const result = attachBodyMethods(wire);
    expect(result.src).toBe(wire.src);
    expect(result.fromCache).toBe(wire.fromCache);
    expect(result.sizeBytes).toBe(wire.sizeBytes);
    expect(result.key).toBe(wire.key);
  });

  describe("fetch fallback (no JSI binding installed)", () => {
    it("data() reads bytes from src via fetch and returns ArrayBuffer", async () => {
      const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(buffer),
      });
      const got = await attachBodyMethods(wire).data();
      expect(fetchMock).toHaveBeenCalledWith(wire.src);
      expect(got).toBe(buffer);
    });

    it("text() decodes UTF-8 bytes locally (single fetch, no .text() round-trip)", async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(utf8("hello world")),
      });
      const result = attachBodyMethods(wire);
      expect(await result.text()).toBe("hello world");
      expect(fetchMock).toHaveBeenCalledWith(wire.src);
    });

    it("json() parses bytes locally and is generic over T", async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(utf8(JSON.stringify({ a: 1, b: "two" }))),
      });
      const parsed = await attachBodyMethods(wire).json<{ a: number; b: string }>();
      expect(parsed).toEqual({ a: 1, b: "two" });
    });

    it("body methods throw a descriptive error on non-2xx fetch", async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
      const result = attachBodyMethods(wire);
      await expect(result.data()).rejects.toThrow(/Failed to read cached body.*key.*photo\.jpg.*500/);
    });
  });

  describe("JSI fast path (globalThis.__mc_readBytes installed)", () => {
    it("data() bypasses fetch and reads via the host function", async () => {
      const bytes = new Uint8Array([9, 8, 7]).buffer;
      const readBytes = vi.fn((path: string) => {
        expect(path).toBe("/cache/photo.jpg"); // file:// stripped
        return bytes;
      });
      (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes = readBytes;

      const got = await attachBodyMethods(wire).data();
      expect(got).toBe(bytes);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readBytes).toHaveBeenCalledTimes(1);
    });

    it("text() decodes JSI bytes via TextDecoder", async () => {
      (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes = () => utf8("résumé"); // multibyte
      expect(await attachBodyMethods(wire).text()).toBe("résumé");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("json() parses JSI bytes", async () => {
      (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes = () =>
        utf8('{"a":1,"b":"two"}');
      const parsed = await attachBodyMethods(wire).json<{ a: number; b: string }>();
      expect(parsed).toEqual({ a: 1, b: "two" });
    });

    it("does NOT swallow JSI host fn errors (caller sees real failure)", async () => {
      (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes = () => {
        throw new Error("ENOENT: no such file");
      };
      await expect(attachBodyMethods(wire).data()).rejects.toThrow(/ENOENT/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("native bridge fallback (nm.readBytes)", () => {
    // Tier 2 of the readCachedBytes() dispatch chain: when the JSI host
    // fn isn't available, body methods route through a bound bridge
    // reader that returns base64 over the standard RN bridge. JS decodes
    // the base64 to an ArrayBuffer locally.

    const b64 = (s: string): string =>
      typeof Buffer !== "undefined"
        ? Buffer.from(s, "utf-8").toString("base64")
        : globalThis.btoa(unescape(encodeURIComponent(s)));

    const b64Bytes = (bytes: Uint8Array): string => {
      if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
      let s = "";
      for (const b of bytes) s += String.fromCharCode(b);
      return globalThis.btoa(s);
    };

    it("data() routes through bridgeReader when JSI is absent", async () => {
      const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      const reader = vi.fn(async (key: string) => {
        expect(key).toBe(wire.key);
        return b64Bytes(bytes);
      });
      const got = await attachBodyMethods(wire, reader).data();
      expect(reader).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(new Uint8Array(got)).toEqual(bytes);
    });

    it("text() decodes base64 → UTF-8 (incl. multibyte)", async () => {
      const reader = vi.fn(async () => b64("hello, 世界"));
      const got = await attachBodyMethods(wire, reader).text();
      expect(got).toBe("hello, 世界");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("json<T>() parses base64 payload", async () => {
      const reader = vi.fn(async () => b64(JSON.stringify({ a: 1, b: "two" })));
      const parsed = await attachBodyMethods(wire, reader).json<{ a: number; b: string }>();
      expect(parsed).toEqual({ a: 1, b: "two" });
    });

    it("JSI takes priority over bridgeReader when both are available", async () => {
      // Real-world ordering: install runs once on first body call. After
      // that, JSI must always win — we should never pay the bridge cost
      // when the host fn is present.
      const bytes = new Uint8Array([1, 1, 1]).buffer;
      (globalThis as { __mc_readBytes?: unknown }).__mc_readBytes = () => bytes;
      const reader = vi.fn(async () => b64("never reached"));
      const got = await attachBodyMethods(wire, reader).data();
      expect(got).toBe(bytes);
      expect(reader).not.toHaveBeenCalled();
    });

    it("propagates bridgeReader rejections (caller sees real failure)", async () => {
      const reader = vi.fn(async () => {
        throw new Error("READ_BYTES_NOT_FOUND: …");
      });
      await expect(attachBodyMethods(wire, reader).data()).rejects.toThrow(/READ_BYTES_NOT_FOUND/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("base64ToArrayBuffer", () => {
  // Direct unit tests for the decoder used by the bridge fallback. These
  // run on the native `atob` path under vitest (Node provides atob).
  it("decodes empty input", async () => {
    const { base64ToArrayBuffer } = await import("../jsi-bridge");
    expect(base64ToArrayBuffer("").byteLength).toBe(0);
  });

  it("decodes ASCII", async () => {
    const { base64ToArrayBuffer } = await import("../jsi-bridge");
    const buf = base64ToArrayBuffer("SGVsbG8="); // "Hello"
    expect(new Uint8Array(buf)).toEqual(new Uint8Array([72, 101, 108, 108, 111]));
  });

  it("decodes binary fixture", async () => {
    const { base64ToArrayBuffer } = await import("../jsi-bridge");
    const expected = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x10]);
    const b64 = Buffer.from(expected).toString("base64");
    expect(new Uint8Array(base64ToArrayBuffer(b64))).toEqual(expected);
  });

  it("round-trips multibyte UTF-8", async () => {
    const { base64ToArrayBuffer } = await import("../jsi-bridge");
    const utf8 = new TextEncoder().encode("hello, 世界");
    const b64 = Buffer.from(utf8).toString("base64");
    expect(new Uint8Array(base64ToArrayBuffer(b64))).toEqual(utf8);
  });
});
