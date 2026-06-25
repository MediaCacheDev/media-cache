import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache, VideoStorageMode } from "../types.js";

/** A 1 KiB asset whose byte `i` equals `i % 256` — easy to assert slices. */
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
const MODES: VideoStorageMode[] = ["chunked", "segmented", "sparse"];

describe("get({ range }) — byte-range path", () => {
  let asset: Uint8Array;
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof rangeFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    asset = makeAsset();
    storage = new MemoryStorageAdapter();
    fetcher = rangeFetcher(asset);
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("fetches exactly the requested byte window", async () => {
    const result = await cache.get(URL_, { range: { fromByte: 100, toByte: 200 } });
    expect(result).not.toBeNull();
    expect(result!.status).toBe("downloaded");
    expect(result!.fromCache).toBe(false);

    const bytes = new Uint8Array(await result!.data());
    expect(bytes.byteLength).toBe(100);
    expect([...bytes]).toEqual([...asset.slice(100, 200)]);

    // Ranged fetch — the server saw a Range header, not a full GET.
    const init = fetcher.mock.calls.find((c) => c[1]?.method !== "HEAD")?.[1];
    expect(new Headers(init?.headers).get("Range")).toBe("bytes=100-199");
  });

  it("serves a fully-cached window from cache without a second fetch", async () => {
    await cache.get(URL_, { range: { fromByte: 0, toByte: 256 } });
    const calls = fetcher.mock.calls.length;

    const result = await cache.get(URL_, { range: { fromByte: 0, toByte: 256 } });
    expect(result!.status).toBe("cached");
    expect(result!.fromCache).toBe(true);
    expect(fetcher.mock.calls.length).toBe(calls);
  });

  it("gap-fills only the missing sub-range on a partial cache hit", async () => {
    await cache.get(URL_, { range: { fromByte: 0, toByte: 100 } });
    fetcher.mockClear();

    // Overlaps cached [0,100); only [100,300) should be fetched.
    const result = await cache.get(URL_, { range: { fromByte: 0, toByte: 300 } });
    const bytes = new Uint8Array(await result!.data());
    expect([...bytes]).toEqual([...asset.slice(0, 300)]);

    const ranges = fetcher.mock.calls
      .filter((c) => c[1]?.method !== "HEAD")
      .map((c) => new Headers(c[1]?.headers).get("Range"));
    expect(ranges).toEqual(["bytes=100-299"]);
  });

  it("clamps a window past EOF to what the server can serve", async () => {
    const result = await cache.get(URL_, { range: { fromByte: 1000, toByte: 5000 } });
    const bytes = new Uint8Array(await result!.data());
    expect(bytes.byteLength).toBe(TOTAL - 1000); // 24 bytes
    expect([...bytes]).toEqual([...asset.slice(1000, TOTAL)]);
  });

  it("writes the requested window to the same composite parent key as stream()", async () => {
    await cache.get(URL_, { range: { fromByte: 10, toByte: 20 } });
    const entry = cache.composite(URL_);
    const cached = await entry.readChunk(10, 10);
    expect(cached).not.toBeNull();
    expect([...new Uint8Array(cached!)]).toEqual([...asset.slice(10, 20)]);
  });

  it("text()/json() decode the requested window", async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ hi: "there" }));
    const jsonAsset = new Uint8Array(payload);
    const c = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: rangeFetcher(jsonAsset),
    });
    const result = await c.get("https://cdn.example.com/data.json", {
      range: { fromByte: 0, toByte: jsonAsset.byteLength },
    });
    expect(await result!.text()).toBe('{"hi":"there"}');
    expect(await result!.json()).toEqual({ hi: "there" });
  });

  // ─── Strategy gating ───────────────────────────────────────

  it("cache-only resolves null (miss) on an uncached window without fetching", async () => {
    const result = await cache.get(URL_, {
      range: { fromByte: 0, toByte: 100 },
      strategy: "cache-only",
    });
    expect(result).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("cache-only serves an already-cached window", async () => {
    await cache.get(URL_, { range: { fromByte: 0, toByte: 100 } });
    fetcher.mockClear();
    const result = await cache.get(URL_, {
      range: { fromByte: 0, toByte: 100 },
      strategy: "cache-only",
    });
    expect(result!.fromCache).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("network-only refetches a cached window", async () => {
    await cache.get(URL_, { range: { fromByte: 0, toByte: 100 } });
    fetcher.mockClear();
    const result = await cache.get(URL_, {
      range: { fromByte: 0, toByte: 100 },
      strategy: "network-only",
    });
    expect(result!.status).toBe("downloaded");
    const ranges = fetcher.mock.calls
      .filter((c) => c[1]?.method !== "HEAD")
      .map((c) => new Headers(c[1]?.headers).get("Range"));
    expect(ranges).toEqual(["bytes=0-99"]);
  });

  // ─── Soft reject: seconds on a non-time-addressable asset ──

  it("soft-rejects a seconds range: handle.error set, no throw, no network", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = cache.get(URL_, { range: { fromSec: 0, toSec: 5 } });
    const result = await handle; // resolves to null, does NOT throw
    expect(result).toBeNull();
    expect(handle.error).toBeInstanceOf(Error);
    expect(handle.status).toBe("error");
    expect(fetcher).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // ─── 200 fallback when the server ignores Range ────────────

  it("falls back to the full file when the server ignores Range", async () => {
    const fullFetcher = rangeFetcher(asset, { ignoreRanges: true });
    const c = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fullFetcher,
    });
    const result = await c.get(URL_, { range: { fromByte: 100, toByte: 200 } });
    const bytes = new Uint8Array(await result!.data());
    expect([...bytes]).toEqual([...asset.slice(100, 200)]);
  });

  // ─── Empty / invalid window ────────────────────────────────

  it("rejects an empty byte window", async () => {
    await expect(
      cache.get(URL_, { range: { fromByte: 50, toByte: 50 } }),
    ).rejects.toThrow();
  });

  // ─── Storage-mode parity ───────────────────────────────────

  describe.each(MODES)("storageMode=%s", (mode) => {
    it("round-trips the requested window", async () => {
      const c = createMediaCache({
        storage: new MemoryStorageAdapter(),
        request: rangeFetcher(asset),
      });
      const result = await c.get(URL_, {
        range: { fromByte: 300, toByte: 500 },
        storageMode: mode,
      });
      const bytes = new Uint8Array(await result!.data());
      expect([...bytes]).toEqual([...asset.slice(300, 500)]);
    });
  });
});
