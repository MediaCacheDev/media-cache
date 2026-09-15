/**
 * Settings and options the web shim accepted and then dropped.
 *
 * All four cases here shared one enabler: the shim held the engine as `any`, so
 * a read of a field the engine does not have, or a write of a shape it does not
 * take, type-checked cleanly and resolved to the fallback. Nothing threw and
 * nothing logged — the setting simply had no effect.
 *
 * Real engine, real storage, no mocks of the cache: what is asserted here is
 * the behaviour a caller sees, not that the shim passed a particular argument.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCacheWeb } from "../web";
import { MemoryStorageAdapter } from "media-cache";
import type { CacheConfig } from "../definitions";

vi.mock("@capacitor/core", () => ({
  WebPlugin: class WebPlugin {
    notifyListeners(_name: string, _data: any) {}
  },
}));

const ASSET = new Uint8Array(512).map((_, i) => i % 256);
const URL_Q = "https://cdn.test/clip.mp4?token=abc&v=2";
const URL_PLAIN = "https://cdn.test/clip.mp4";

function baseConfig(storage: MemoryStorageAdapter, extra?: Partial<CacheConfig>): CacheConfig {
  return { name: "cfg-cache", maxSizeBytes: 200_000, web: { storage }, ...extra };
}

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
    calls.push({
      url,
      range,
      method: init?.method ?? "GET",
      credentials: init?.credentials,
    });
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

describe("web shim — config the engine takes but the shim dropped", () => {
  let plugin: MediaCacheWeb;
  let storage: MemoryStorageAdapter;
  let fetchSpy: ReturnType<typeof recordingFetch>;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetchSpy = recordingFetch();
    vi.stubGlobal("fetch", fetchSpy);
    plugin = new MediaCacheWeb();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("includeQueryString", () => {
    it("false → the key the shim reports is the key the engine stored under", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { includeQueryString: false }),
      });
      await plugin.get({ cacheId, url: URL_Q });

      const { key } = await plugin.resolveCacheKey({ cacheId, url: URL_Q });
      // The point of the fix: the reported key has to be the stored one.
      // Previously the engine stripped the query (config honoured internally
      // once forwarded) while the shim reported it included, so this lookup
      // missed and per-key listener filtering silently matched nothing.
      expect(key).not.toContain("token=abc");
      expect(await plugin.has({ cacheId, key })).toEqual({ value: true });

      const { entries } = await plugin.listAll({ cacheId });
      expect(entries.map((e) => e.key)).toContain(key);
      await plugin.destroy({ cacheId });
    });

    it("false → two URLs differing only in query share one entry", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { includeQueryString: false }),
      });
      await plugin.get({ cacheId, url: URL_Q });
      const after = fetchSpy.calls.length;
      // A re-signed URL for the same asset is the case this setting exists for.
      const second = await plugin.get({ cacheId, url: `${URL_PLAIN}?token=zzz&v=9` });

      expect(second?.fromCache).toBe(true);
      expect(fetchSpy.calls.length).toBe(after);
      await plugin.destroy({ cacheId });
    });

    it("default (unset) keeps the query in the key", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      const { key } = await plugin.resolveCacheKey({ cacheId, url: URL_Q });
      expect(key).toContain("token=abc");
      await plugin.destroy({ cacheId });
    });

    it("a per-call override still beats the cache default", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { includeQueryString: false }),
      });
      const { key } = await plugin.resolveCacheKey({
        cacheId,
        url: URL_Q,
        includeQueryString: true,
      });
      expect(key).toContain("token=abc");
      await plugin.destroy({ cacheId });
    });
  });

  describe("staleIfError", () => {
    it("false → an expired entry is not served after the refetch fails", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { staleIfError: false }),
      });
      // ttl 0 ⇒ expired the moment it lands, so the next read must revalidate.
      await plugin.get({ cacheId, url: URL_PLAIN, options: { ttl: 0 } });
      fetchSpy.mockRejectedValue(new Error("Network failure (offline)"));

      await expect(
        plugin.get({ cacheId, url: URL_PLAIN, options: { strategy: "cache-first" } }),
      ).rejects.toThrow(/Network failure/);
      await plugin.destroy({ cacheId });
    });

    it("unset → the default window still serves the expired bytes", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.get({ cacheId, url: URL_PLAIN, options: { ttl: 0 } });
      fetchSpy.mockRejectedValue(new Error("Network failure (offline)"));

      const result = await plugin.get({
        cacheId,
        url: URL_PLAIN,
        options: { strategy: "cache-first" },
      });
      expect(result?.fromCache).toBe(true);
      await plugin.destroy({ cacheId });
    });
  });

  describe("resetMetrics", () => {
    it("zeroes the counters, so the next read describes only what followed", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.get({ cacheId, url: URL_PLAIN });
      await plugin.get({ cacheId, url: URL_PLAIN });
      const before = await plugin.getMetrics({ cacheId });
      expect(before.totalRequests).toBe(2);

      await plugin.resetMetrics({ cacheId });
      const cleared = await plugin.getMetrics({ cacheId });
      // Exact, not `>=`: the op that exercises this in the e2e suites asserts
      // `>= 2`, which a reset that does nothing at all satisfies just as well.
      expect(cleared.totalRequests).toBe(0);
      expect(cleared.cacheHits).toBe(0);
      expect(cleared.cacheMisses).toBe(0);
      expect(cleared.totalBytesServedFromCache).toBe(0);
      expect(cleared.avgCacheLatencyMs).toBe(0);

      await plugin.get({ cacheId, url: URL_PLAIN });
      const after = await plugin.getMetrics({ cacheId });
      expect(after.totalRequests).toBe(1);
      expect(after.cacheHits).toBe(1);
      await plugin.destroy({ cacheId });
    });

    it("leaves the live gauges alone", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.get({ cacheId, url: URL_PLAIN });
      await plugin.resetMetrics({ cacheId });
      const m = await plugin.getMetrics({ cacheId });
      // Read from the queue rather than counted, so a reset has nothing to
      // clear — and must not claim an in-flight download is absent.
      expect(m.activeDownloads).toBe(0);
      await plugin.destroy({ cacheId });
    });
  });

  /**
   * `range` is a documented option on `get()` and reaches the streaming
   * bundles by inheritance. Neither test app exercises it on any platform,
   * which is why a shape mismatch on the stream path could sit there unseen.
   */
  describe("byte range", () => {
    it("get() asks the server for exactly the requested window", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.get({ cacheId, url: URL_PLAIN, options: { range: { fromBytes: 100, toBytes: 200 } } });

      // This facade's `{ fromBytes, toBytes }` is half-open, so the wire form is
      // `bytes=start-(end-1)`.
      expect(fetchSpy.calls.map((c) => c.range)).toContain("bytes=100-199");
      await plugin.destroy({ cacheId });
    });

    it("get() reports the window's byte count", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      const res = await plugin.get({
        cacheId,
        url: URL_PLAIN,
        options: { range: { fromBytes: 0, toBytes: 64 } },
      });
      expect(res).not.toBeNull();
      // Was 0 for every ranged read: a window's bytes live in the packed chunk
      // table, and this was the one read path in the engine still reporting the
      // raw parent row.
      expect(res!.sizeBytes).toBe(64);
      await plugin.destroy({ cacheId });
    });

    it("a seconds window resolves against the asset rather than being sent raw", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.get({
        cacheId,
        url: URL_PLAIN,
        options: { range: { fromSeconds: 0, toSeconds: 1 } },
      });
      const ranged = fetchSpy.calls.filter((c) => c.range);
      expect(ranged.length).toBeGreaterThan(0);
      expect(ranged.every((c) => /^bytes=\d+-\d*$/.test(c.range!))).toBe(true);
      await plugin.destroy({ cacheId });
    });

    it("the streaming path takes a byte range without misreading it", async () => {
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.prefetchStream({
        cacheId,
        url: URL_PLAIN,
        options: { range: { fromBytes: 100, toBytes: 200 } },
      });
      // Documents today's engine behaviour rather than asking for a window:
      // the streaming path warms by `prefetchBytes` / `prefetchSeconds` and
      // does not read `range`, so this warms the head. If that changes, this
      // assertion fails and the conversion above is what makes the new
      // behaviour correct instead of silently absent.
      expect(fetchSpy.calls.some((c) => c.range?.startsWith("bytes=0-"))).toBe(true);
      await plugin.destroy({ cacheId });
    });
  });

  /**
   * `cookies` was the widest drop of the family: declared on `CacheConfig`,
   * documented at length, honoured by both native plugins — and never read by
   * the web shim. And `get()` has no per-request way to say it either
   * (`credentials` lives on `PutOptions`), so a Capacitor web app had no way at
   * all to make cache requests present the app's session.
   */
  describe("cookies", () => {
    it("true → requests are credentialed, so the browser attaches the store", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { cookies: true }),
      });
      await plugin.get({ cacheId, url: URL_PLAIN });

      expect(fetchSpy.calls.length).toBeGreaterThan(0);
      expect(fetchSpy.calls.every((c) => c.credentials === "include")).toBe(true);
      await plugin.destroy({ cacheId });
    });

    it("false → omit, which is the whole point of turning it off", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { cookies: false }),
      });
      await plugin.get({ cacheId, url: URL_PLAIN });

      expect(fetchSpy.calls.every((c) => c.credentials === "omit")).toBe(true);
      await plugin.destroy({ cacheId });
    });

    it("unset → fetch's own default, not the native default of on", async () => {
      // The one case where web deliberately disagrees with native. A
      // credentialed request is rejected outright by the browser when the
      // origin answers `Access-Control-Allow-Origin: *`, so honouring the
      // native default here would break every wildcard-CORS CDN. Unset still
      // carries same-origin cookies, which needs no opt-in from anyone.
      const { cacheId } = await plugin.create({ config: baseConfig(storage) });
      await plugin.get({ cacheId, url: URL_PLAIN });

      expect(fetchSpy.calls.every((c) => c.credentials === undefined)).toBe(true);
      await plugin.destroy({ cacheId });
    });
  });

  /**
   * Plugins, which until now had no web half at all: the top-level `plugins`
   * field carries factory names for the C++ registry, and the shim — having
   * nothing to resolve them against — ignored it, with no other way to pass a
   * plugin in. `web.plugins` takes the objects, the way `web.storage` takes an
   * adapter and `web.evictionPolicy` takes a policy.
   */
  describe("web.plugins", () => {
    /** The JS twin of the demo `hook-counter` plugin the device suites use. */
    function counterPlugin() {
      const counts: Record<string, number> = {};
      const bump = (h: string) => {
        counts[h] = (counts[h] ?? 0) + 1;
      };
      return {
        counts,
        plugin: {
          name: "hook-counter",
          requestWillStart: () => bump("requestWillStart"),
          cacheKeyWillResolve: (_c: unknown, key: string) => {
            bump("cacheKeyWillResolve");
            return key;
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
      const { counts, plugin: counter } = counterPlugin();
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, { web: { storage, plugins: [counter] } }),
      });

      await plugin.get({ cacheId, url: URL_PLAIN });
      expect(counts.cacheWillWrite).toBe(1);
      // Not on the miss — there were no cached bytes to hand back.
      expect(counts.cacheWillRead ?? 0).toBe(0);

      await plugin.get({ cacheId, url: URL_PLAIN });
      expect(counts.cacheWillRead).toBe(1);
      // Once per call either way, hit or miss.
      expect(counts.requestWillStart).toBe(2);
      await plugin.destroy({ cacheId });
    });

    it("transforms the bytes at rest, which is what an encrypting plugin is for", async () => {
      const xor = (data: ArrayBuffer) => {
        const out = new Uint8Array(data.byteLength);
        const src = new Uint8Array(data);
        for (let i = 0; i < src.length; i++) out[i] = src[i] ^ 0x42;
        return out.buffer;
      };
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, {
          web: {
            storage,
            plugins: [{ name: "xor-encrypt", cacheWillWrite: (_c, d) => xor(d), cacheWillRead: (_c, d) => xor(d) }],
          },
        }),
      });

      const media = await plugin.get({ cacheId, url: URL_PLAIN });

      // `${cache name}::${key}` is how the adapter namespaces an entry's bytes.
      const stored = new Uint8Array((await storage.read(`cfg-cache::${media!.key}`))!);
      expect(stored.length).toBe(ASSET.length);
      // Ciphertext at rest: every byte flipped by the key.
      expect(Array.from(stored.slice(0, 8))).toEqual(
        Array.from(ASSET.slice(0, 8)).map((b) => b ^ 0x42),
      );
      await plugin.destroy({ cacheId });
    });

    it("a key rewriter changes the key the shim reports back", async () => {
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, {
          web: {
            storage,
            plugins: [
              {
                name: "key-prefix",
                cacheKeyWillResolve: (_c, key: string) => `demo/${key}`,
              },
            ],
          },
        }),
      });

      const media = await plugin.get({ cacheId, url: URL_PLAIN });
      expect(media?.key.startsWith("demo/")).toBe(true);
      expect(await plugin.has({ cacheId, key: media!.key })).toEqual({ value: true });
      await plugin.destroy({ cacheId });
    });

    it("leaves the native factory names alone rather than handing them to the engine", async () => {
      // A string reaching `PluginRunner` would be a plugin with no hooks at
      // best and a crash at worst, so the two fields have to stay separate.
      // The cache is expected to work normally with only native names set.
      const { cacheId } = await plugin.create({
        config: baseConfig(storage, {
          plugins: [{ type: "xor-encrypt", key: 0x42 }, "hook-counter"],
        }),
      });

      const media = await plugin.get({ cacheId, url: URL_PLAIN });
      expect(media).not.toBeNull();

      const stored = new Uint8Array((await storage.read(`cfg-cache::${media!.key}`))!);
      // Untransformed: the names named nothing on this platform.
      expect(Array.from(stored.slice(0, 8))).toEqual(Array.from(ASSET.slice(0, 8)));
      await plugin.destroy({ cacheId });
    });
  });
});
