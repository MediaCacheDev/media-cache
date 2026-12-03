import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { VideoShape } from "../types.js";

/** A 1 KiB asset whose byte `i` equals `i % 256` - easy to assert slices. */
const TOTAL = 1024;
function makeAsset(): Uint8Array {
  const a = new Uint8Array(TOTAL);
  for (let i = 0; i < TOTAL; i++) a[i] = i % 256;
  return a;
}

/**
 * A fetcher that honours `Range: bytes=a-b` with a 206 + `Content-Range`,
 * counts requests, and (optionally) ignores ranges to return the full file.
 */
function rangeFetcher(asset: Uint8Array, opts: { ignoreRanges?: boolean } = {}) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const range = headers.get("Range");
    if (init?.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": String(asset.byteLength),
        },
      });
    }
    if (range && !opts.ignoreRanges) {
      const m = range.match(/bytes=(\d+)-(\d+)/)!;
      const start = parseInt(m[1], 10);
      const end = parseInt(m[2], 10); // inclusive
      const slice = asset.slice(start, end + 1);
      return new Response(slice as unknown as BodyInit, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${asset.byteLength}`,
          "Content-Length": String(slice.byteLength),
          "Content-Type": "video/mp4",
        },
      });
    }
    return new Response(asset as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(asset.byteLength),
        "Content-Type": "video/mp4",
      },
    });
  });
}

const URL_ = "https://cdn.example.com/video.mp4";
const SHAPES: VideoShape[] = ["whole", "chunk"];

describe("get({ range }) - byte-range path", () => {
  let asset: Uint8Array;
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof rangeFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    asset = makeAsset();
    storage = new MemoryStorageAdapter();
    fetcher = rangeFetcher(asset);
    cache = new MediaCache({ storage, request: fetcher });
  });

  it("fetches exactly the requested byte window", async () => {
    const result = await cache.get(URL_, { range: { fromBytes: 100, toBytes: 200 } });
    expect(result).not.toBeNull();
    expect(result!.status).toBe("downloaded");
    expect(result!.fromCache).toBe(false);

    const bytes = new Uint8Array(await result!.data());
    expect(bytes.byteLength).toBe(100);
    expect([...bytes]).toEqual([...asset.slice(100, 200)]);

    // Ranged fetch - the server saw a Range header, not a full GET.
    const init = fetcher.mock.calls.find((c) => c[1]?.method !== "HEAD")?.[1];
    expect(new Headers(init?.headers).get("Range")).toBe("bytes=100-199");
  });

  it("reports the window's bytes on the returned entry", async () => {
    const result = await cache.get(URL_, { range: { fromBytes: 100, toBytes: 200 } });

    // The bytes of a ranged read live in the packed chunk table, not on the
    // parent row, so reading the raw row reported a window that did arrive as
    // zero - and every facade maps its size off this entry.
    expect(result!.metadata.size).toBe(100);
    expect(result!.metadata.bytesReceived).toBe(100);
  });

  it("the returned entry agrees with list() and getEntry()", async () => {
    const result = await cache.get(URL_, { range: { fromBytes: 0, toBytes: 64 } });

    const listed = (await cache.listAll()).find((e) => e.cacheKey === result!.metadata.cacheKey);
    const fetched = await cache.getEntry(result!.metadata.cacheKey);
    // All three read paths aggregate now. They disagreed before, which is the
    // failure mode the aggregation in `list()` was originally added to fix.
    expect(result!.metadata.size).toBe(listed!.size);
    expect(result!.metadata.size).toBe(fetched!.size);
  });

  it("getMetadataSync() reports a partly cached asset's bytes, and not as complete", async () => {
    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 64 } });

    const byUrl = cache.getMetadataSync(URL_);
    expect(byUrl!.size).toBe(64);
    expect(byUrl!.bytesReceived).toBe(64);
    expect(byUrl!.complete).toBe(false);
  });

  it("grows as more of the asset is cached", async () => {
    const first = await cache.get(URL_, { range: { fromBytes: 0, toBytes: 64 } });
    expect(first!.metadata.size).toBe(64);

    const second = await cache.get(URL_, { range: { fromBytes: 512, toBytes: 640 } });
    // Coverage across a gap, so the total is the sum of both windows rather
    // than the span between them.
    expect(second!.metadata.size).toBe(64 + 128);
  });

  it("serves a fully-cached window from cache without a second fetch", async () => {
    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 256 } });
    const calls = fetcher.mock.calls.length;

    const result = await cache.get(URL_, { range: { fromBytes: 0, toBytes: 256 } });
    expect(result!.status).toBe("cached");
    expect(result!.fromCache).toBe(true);
    expect(fetcher.mock.calls.length).toBe(calls);
  });

  it("gap-fills only the missing sub-range on a partial cache hit", async () => {
    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 100 } });
    fetcher.mockClear();

    // Overlaps cached [0,100); only [100,300) should be fetched.
    const result = await cache.get(URL_, { range: { fromBytes: 0, toBytes: 300 } });
    const bytes = new Uint8Array(await result!.data());
    expect([...bytes]).toEqual([...asset.slice(0, 300)]);

    const ranges = fetcher.mock.calls
      .filter((c) => c[1]?.method !== "HEAD")
      .map((c) => new Headers(c[1]?.headers).get("Range"));
    expect(ranges).toEqual(["bytes=100-299"]);
  });

  it("clamps a window past EOF to what the server can serve", async () => {
    const result = await cache.get(URL_, { range: { fromBytes: 1000, toBytes: 5000 } });
    const bytes = new Uint8Array(await result!.data());
    expect(bytes.byteLength).toBe(TOTAL - 1000); // 24 bytes
    expect([...bytes]).toEqual([...asset.slice(1000, TOTAL)]);
  });

  it("writes the requested window to the same composite parent key as stream()", async () => {
    await cache.get(URL_, { range: { fromBytes: 10, toBytes: 20 } });
    const entry = cache.composite(URL_);
    const cached = await entry.readChunk(10, 10);
    expect(cached).not.toBeNull();
    expect([...new Uint8Array(cached!)]).toEqual([...asset.slice(10, 20)]);
  });

  it("text()/json() decode the requested window", async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ hi: "there" }));
    const jsonAsset = new Uint8Array(payload);
    const c = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: rangeFetcher(jsonAsset),
    });
    const result = await c.get("https://cdn.example.com/data.json", {
      range: { fromBytes: 0, toBytes: jsonAsset.byteLength },
    });
    expect(await result!.text()).toBe('{"hi":"there"}');
    expect(await result!.json()).toEqual({ hi: "there" });
  });

  // ─── Strategy gating ───────────────────────────────────────

  it("cache-only resolves null (miss) on an uncached window without fetching", async () => {
    const result = await cache.get(URL_, {
      range: { fromBytes: 0, toBytes: 100 },
      strategy: "cache-only",
    });
    expect(result).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("cache-only serves an already-cached window", async () => {
    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 100 } });
    fetcher.mockClear();
    const result = await cache.get(URL_, {
      range: { fromBytes: 0, toBytes: 100 },
      strategy: "cache-only",
    });
    expect(result!.fromCache).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("network-only refetches a cached window", async () => {
    await cache.get(URL_, { range: { fromBytes: 0, toBytes: 100 } });
    fetcher.mockClear();
    const result = await cache.get(URL_, {
      range: { fromBytes: 0, toBytes: 100 },
      strategy: "network-only",
    });
    expect(result!.status).toBe("downloaded");
    const ranges = fetcher.mock.calls
      .filter((c) => c[1]?.method !== "HEAD")
      .map((c) => new Headers(c[1]?.headers).get("Range"));
    expect(ranges).toEqual(["bytes=0-99"]);
  });

  // ─── Soft miss: seconds on a non-time-addressable asset ──

  it("soft-misses a seconds range on a non-MP4 asset: null, no throw", async () => {
    // The 1 KiB fixture has no moov, so seconds can't be resolved to bytes -
    // the transient probe finds no track table and we soft-miss (warn + null),
    // never throwing. (A probe fetch may occur; the contract is the null result.)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = cache.get(URL_, { range: { fromSeconds: 0, toSeconds: 5 } });
    const result = await handle; // resolves to null, does NOT throw
    expect(result).toBeNull();
    warn.mockRestore();
  });

  // ─── Seconds → bytes on a progressive (indexed) MP4 ────────

  it("resolves a seconds window to bytes via the moov (proportional)", async () => {
    // ftyp + moov(trak: timescale=1000, duration=2000 → 2s) + mdat.
    const fourcc = (s: string) =>
      Uint8Array.from([0, 1, 2, 3].map((i) => s.charCodeAt(i)));
    const u8 = (n: number, f: (i: number) => number = () => 0) =>
      Uint8Array.from({ length: n }, (_, i) => f(i));
    const setU32 = (a: Uint8Array, o: number, v: number) => {
      new DataView(a.buffer).setUint32(o, v);
      return a;
    };
    const cat = (...a: Uint8Array[]) => {
      const out = new Uint8Array(a.reduce((s, x) => s + x.length, 0));
      let o = 0;
      for (const x of a) (out.set(x, o), (o += x.length));
      return out;
    };
    const box = (type: string, ...p: Uint8Array[]) => {
      const body = cat(...p);
      const out = new Uint8Array(8 + body.length);
      new DataView(out.buffer).setUint32(0, 8 + body.length);
      out.set(fourcc(type), 4);
      out.set(body, 8);
      return out;
    };
    const mdhd = box("mdhd", setU32(setU32(u8(24), 12, 1000), 16, 2000));
    const hdlr = (() => {
      const p = u8(24);
      p.set(fourcc("vide"), 8);
      return box("hdlr", p);
    })();
    const stbl = box(
      "stbl",
      box("stts", u8(8)),
      box("stsc", u8(8)),
      box("stsz", u8(12)),
      box("stco", u8(8)),
    );
    const trak = box(
      "trak",
      box("tkhd", setU32(u8(84), 12, 1)),
      box("mdia", mdhd, hdlr, box("minf", stbl)),
    );
    const mp4 = cat(
      box("ftyp", cat(fourcc("isom"), u8(4), fourcc("iso5"))),
      box("moov", trak),
      box("mdat", u8(4096, (i) => i & 0xff)),
    );
    const mp4Asset = new Uint8Array(mp4);
    const mp4Fetcher = rangeFetcher(mp4Asset);
    const c = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: mp4Fetcher,
    });

    // [0s, 1s) of a 2s / N-byte file → [0, N/2) (proportional, no keyframes).
    const result = await c.get(URL_, { range: { fromSeconds: 0, toSeconds: 1 } });
    expect(result).not.toBeNull();
    const bytes = new Uint8Array(await result!.data());
    expect(bytes.byteLength).toBe(Math.floor(mp4Asset.byteLength / 2));
    expect([...bytes]).toEqual([
      ...mp4Asset.slice(0, Math.floor(mp4Asset.byteLength / 2)),
    ]);
  });

  // ─── 200 fallback when the server ignores Range ────────────

  it("falls back to the full file when the server ignores Range", async () => {
    const fullFetcher = rangeFetcher(asset, { ignoreRanges: true });
    const c = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fullFetcher,
    });
    const result = await c.get(URL_, { range: { fromBytes: 100, toBytes: 200 } });
    const bytes = new Uint8Array(await result!.data());
    expect([...bytes]).toEqual([...asset.slice(100, 200)]);
  });

  // ─── Empty / invalid window ────────────────────────────────

  it("rejects an empty byte window", async () => {
    await expect(
      cache.get(URL_, { range: { fromBytes: 50, toBytes: 50 } }),
    ).rejects.toThrow();
  });

  // ─── Storage-mode parity ───────────────────────────────────

  describe.each(SHAPES)("videoStorageMode=%s", (shape) => {
    it("round-trips the requested window", async () => {
      const c = new MediaCache({
        storage: new MemoryStorageAdapter(),
        request: rangeFetcher(asset),
      });
      const result = await c.get(URL_, {
        range: { fromBytes: 300, toBytes: 500 },
        videoStorageMode: shape,
      });
      const bytes = new Uint8Array(await result!.data());
      expect([...bytes]).toEqual([...asset.slice(300, 500)]);
    });
  });
});
