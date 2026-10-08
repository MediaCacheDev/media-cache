/**
 * Config and request options on the JS engine, asserted by what a caller sees.
 *
 * Real engine, real storage, no mocks of the cache: what is asserted here is
 * the behaviour a caller sees, not that the adapter passed a particular
 * argument.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "media-cache";

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "web", isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

import { JsMediaCache, type JsMediaCacheConfig } from "../js-media-cache";

const ASSET = new Uint8Array(512).map((_, i) => i % 256);
const URL_Q = "https://cdn.test/clip.mp4?token=abc&v=2";
const URL_PLAIN = "https://cdn.test/clip.mp4";

/** Records every request so a test can assert what the server was asked for. */
function recordingFetch() {
  const calls: {
    url: string;
    range: string | null;
    method: string;
    credentials: RequestCredentials | undefined;
  }[] = [];
  const fn = vi.fn(async (input: string | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    const headers = new Headers(init?.headers ?? (input as Request).headers);
    const range = headers.get("Range");
    calls.push({ url, range, method: init?.method ?? "GET", credentials: init?.credentials });
    if (init?.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(ASSET.byteLength),
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
        },
      });
    }
    if (range) {
      const m = /bytes=(\d+)-(\d+)?/.exec(range)!;
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) + 1 : ASSET.byteLength;
      return new Response(ASSET.slice(start, end), {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end - 1}/${ASSET.byteLength}`,
          "Content-Length": String(end - start),
          "Content-Type": "video/mp4",
        },
      });
    }
    return new Response(ASSET, {
      status: 200,
      headers: {
        "Content-Length": String(ASSET.byteLength),
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
      },
    });
  });
  return Object.assign(fn, { calls });
}

describe("JsMediaCache - config and request options", () => {
  let storage: MemoryStorageAdapter;
  let fetchSpy: ReturnType<typeof recordingFetch>;
  let cache: JsMediaCache | undefined;

  function create(extra?: Partial<JsMediaCacheConfig>): Promise<JsMediaCache> {
    return JsMediaCache.create({ name: "cfg-cache", maxSizeBytes: 200_000, storage, ...extra }).then(
      (c) => (cache = c),
    );
  }

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetchSpy = recordingFetch();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(async () => {
    await cache?.destroy().catch(() => {});
    cache = undefined;
    vi.unstubAllGlobals();
  });

  describe("includeQueryString", () => {
    it("false → the key the adapter reports is the key the engine stored under", async () => {
      const c = await create({ includeQueryString: false });
      await c.get(URL_Q);

      const cacheKey = await c.resolveCacheKey(URL_Q);
      expect(cacheKey).not.toContain("token=abc");
      expect(await c.has(cacheKey)).toBe(true);
      expect((await c.listAll()).map((e) => e.cacheKey)).toContain(cacheKey);
    });

    it("false → two URLs differing only in query share one entry", async () => {
      const c = await create({ includeQueryString: false });
      await c.get(URL_Q);
      const after = fetchSpy.calls.length;
      const second = await c.get(`${URL_PLAIN}?token=zzz&v=9`);

      expect(second?.fromCache).toBe(true);
      expect(fetchSpy.calls.length).toBe(after);
    });

    it("default (unset) keeps the query in the key", async () => {
      const c = await create();
      expect(await c.resolveCacheKey(URL_Q)).toContain("token=abc");
    });

    it("a per-call override still beats the cache default", async () => {
      const c = await create({ includeQueryString: false });
      expect(await c.resolveCacheKey(URL_Q, { includeQueryString: true })).toContain("token=abc");
    });
  });

  describe("staleIfError", () => {
    it("false → an expired entry is not served after the refetch fails", async () => {
      const c = await create({ staleIfError: false });
      // ttl 0 ⇒ expired the moment it lands, so the next read must revalidate.
      await c.get(URL_PLAIN, { ttl: 0 });
      fetchSpy.mockRejectedValue(new Error("Network failure (offline)"));

      await expect(c.get(URL_PLAIN, { strategy: "cache-first" })).rejects.toThrow(/Network failure/);
    });

    it("unset → the default window still serves the expired bytes", async () => {
      const c = await create();
      await c.get(URL_PLAIN, { ttl: 0 });
      fetchSpy.mockRejectedValue(new Error("Network failure (offline)"));

      const result = await c.get(URL_PLAIN, { strategy: "cache-first" });
      expect(result?.fromCache).toBe(true);
    });
  });

  describe("resetMetrics", () => {
    it("zeroes the counters, so the next read describes only what followed", async () => {
      const c = await create();
      await c.get(URL_PLAIN);
      await c.get(URL_PLAIN);
      expect((await c.metrics()).totalRequests).toBe(2);

      await c.resetMetrics();
      const cleared = await c.metrics();
      expect(cleared.totalRequests).toBe(0);
      expect(cleared.cacheHits).toBe(0);
      expect(cleared.cacheMisses).toBe(0);
      expect(cleared.totalBytesServedFromCache).toBe(0);
      expect(cleared.avgCacheLatencyMs).toBe(0);

      await c.get(URL_PLAIN);
      const after = await c.metrics();
      expect(after.totalRequests).toBe(1);
      expect(after.cacheHits).toBe(1);
    });

    it("leaves the live gauges alone", async () => {
      const c = await create();
      await c.get(URL_PLAIN);
      await c.resetMetrics();
      expect((await c.metrics()).activeDownloads).toBe(0);
    });
  });

  describe("byte range", () => {
    it("get() asks the server for exactly the requested window", async () => {
      const c = await create();
      await c.get(URL_PLAIN, { range: { fromBytes: 100, toBytes: 200 } });
      // `{ fromBytes, toBytes }` is half-open, so the wire form is
      // `bytes=start-(end-1)`.
      expect(fetchSpy.calls.map((call) => call.range)).toContain("bytes=100-199");
    });

    it("get() reports the window's byte count", async () => {
      const c = await create();
      const res = await c.get(URL_PLAIN, { range: { fromBytes: 0, toBytes: 64 } });
      expect(res).not.toBeNull();
      expect(res!.sizeBytes).toBe(64);
    });

    it("a seconds window resolves against the asset rather than being sent raw", async () => {
      const c = await create();
      await c.get(URL_PLAIN, { range: { fromSeconds: 0, toSeconds: 1 } });
      const ranged = fetchSpy.calls.filter((call) => call.range);
      expect(ranged.length).toBeGreaterThan(0);
      expect(ranged.every((call) => /^bytes=\d+-\d*$/.test(call.range!))).toBe(true);
    });

    it("the streaming path takes a byte range without misreading it", async () => {
      const c = await create();
      await c.prefetchStream(URL_PLAIN, { range: { fromBytes: 100, toBytes: 200 } });
      // Documents today's engine behaviour rather than asking for a window:
      // the streaming path warms by `prefetchBytes` / `prefetchSeconds` and
      // does not read `range`, so this warms the head.
      expect(fetchSpy.calls.some((call) => call.range?.startsWith("bytes=0-"))).toBe(true);
    });
  });

  /**
   * `credentials` is the JS engine's name for what the native engine calls
   * `cookies`.
   */
  describe("credentials", () => {
    it("include → requests are credentialed", async () => {
      const c = await create({ credentials: "include" });
      await c.get(URL_PLAIN);
      expect(fetchSpy.calls.length).toBeGreaterThan(0);
      expect(fetchSpy.calls.every((call) => call.credentials === "include")).toBe(true);
    });

    it("omit → no credentials", async () => {
      const c = await create({ credentials: "omit" });
      await c.get(URL_PLAIN);
      expect(fetchSpy.calls.every((call) => call.credentials === "omit")).toBe(true);
    });

    it("unset → fetch's own default, not the native default of on", async () => {
      // A credentialed request is rejected outright by the browser when the
      // origin answers `Access-Control-Allow-Origin: *`, so defaulting to on
      // would break every wildcard-CORS CDN.
      const c = await create();
      await c.get(URL_PLAIN);
      expect(fetchSpy.calls.every((call) => call.credentials === undefined)).toBe(true);
    });
  });

  describe("plugins", () => {
    /** The JS twin of the demo `hook-counter` plugin the device suites use. */
    function counterPlugin() {
      const counts: Record<string, number> = {};
      const bump = (hook: string) => {
        counts[hook] = (counts[hook] ?? 0) + 1;
      };
      return {
        counts,
        plugin: {
          type: "hook-counter",
          requestWillStart: () => bump("requestWillStart"),
          cacheKeyWillResolve: (_c: unknown, cacheKey: string) => {
            bump("cacheKeyWillResolve");
            return cacheKey;
          },
          cacheWillRead: (_c: unknown, data: ArrayBuffer) => {
            bump("cacheWillRead");
            return data;
          },
          cacheWillWrite: (_c: unknown, data: ArrayBuffer) => {
            bump("cacheWillWrite");
            return data;
          },
        },
      };
    }

    it("runs the hooks, on the same cadence the C++ plugin runs them", async () => {
      const { counts, plugin } = counterPlugin();
      const c = await create({ plugins: [plugin] });

      await c.get(URL_PLAIN);
      expect(counts.cacheWillWrite).toBe(1);
      // Not on the miss - there were no cached bytes to hand back.
      expect(counts.cacheWillRead ?? 0).toBe(0);

      await c.get(URL_PLAIN);
      expect(counts.cacheWillRead).toBe(1);
      expect(counts.requestWillStart).toBe(2);
    });

    it("transforms the bytes at rest, which is what an encrypting plugin is for", async () => {
      const xor = (data: ArrayBuffer) => {
        const out = new Uint8Array(data.byteLength);
        const src = new Uint8Array(data);
        for (let i = 0; i < src.length; i++) out[i] = src[i] ^ 0x42;
        return out.buffer;
      };
      const c = await create({
        plugins: [{ type: "xor-encrypt", cacheWillWrite: (_c, d) => xor(d), cacheWillRead: (_c, d) => xor(d) }],
      });

      const media = await c.get(URL_PLAIN);

      // `${cache name}::${cacheKey}` is how the adapter namespaces an entry's bytes.
      const stored = new Uint8Array((await storage.read(`cfg-cache::${media!.cacheKey}`))!);
      expect(stored.length).toBe(ASSET.length);
      expect(Array.from(stored.slice(0, 8))).toEqual(Array.from(ASSET.slice(0, 8)).map((b) => b ^ 0x42));
      // A cache hit reads back as plaintext.
      const hit = await c.get(URL_PLAIN);
      expect(new Uint8Array(await hit!.data()).slice(0, 8)).toEqual(ASSET.slice(0, 8));
    });

    it("a key rewriter changes the key the adapter reports back", async () => {
      const c = await create({
        plugins: [{ type: "key-prefix", cacheKeyWillResolve: (_c, cacheKey: string) => `demo/${cacheKey}` }],
      });

      const media = await c.get(URL_PLAIN);
      expect(media?.cacheKey.startsWith("demo/")).toBe(true);
      expect(await c.has(media!.cacheKey)).toBe(true);
    });
  });
});
