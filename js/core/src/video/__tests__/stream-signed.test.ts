import { describe, it, expect, vi } from "vitest";
import { MediaCache } from "../../media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import {
  buildStreamSrc,
  isSyntheticStreamUrl,
  STREAM_SENTINEL_PATH,
} from "../../stream-tags.js";
import type { RangeManifest } from "../../range-store.js";

const FILE_SIZE = 256 * 1024;

function makeData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

/**
 * Range fetcher that records every URL it was asked to fetch and (optionally)
 * returns `403` until the URL carries `sig=fresh` - to exercise re-resolution.
 */
function signedFetcher(
  data: ArrayBuffer,
  opts: { requireFreshSig?: boolean } = {},
) {
  const urls: string[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    urls.push(url);
    const method = (init?.method ?? "GET").toUpperCase();

    if (opts.requireFreshSig && !url.includes("sig=fresh")) {
      return new Response(null, { status: 403 });
    }

    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }

    const h = (init?.headers as Record<string, string> | undefined) ?? {};
    const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? parseInt(m[2], 10) + 1 : data.byteLength;
      const slice = data.slice(start, end);
      return new Response(new Uint8Array(slice) as unknown as BodyInit, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
          "Content-Length": String(slice.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    return new Response(new Uint8Array(data) as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });
  return { fn, urls };
}

async function readManifest(
  storage: MemoryStorageAdapter,
  cacheKey: string,
): Promise<RangeManifest | null> {
  // Range writes go through the cache's namespaced storage (default ns).
  const raw = await storage.read(`mediacache::${cacheKey}:rangemap`);
  if (!raw) return null;
  return JSON.parse(new TextDecoder().decode(raw)) as RangeManifest;
}

describe("stream-tags helpers", () => {
  it("returns the URL unchanged for a plain (URL-keyed) stream", () => {
    expect(buildStreamSrc("https://cdn.example.com/v.mp4", "https://cdn.example.com/v.mp4", false))
      .toBe("https://cdn.example.com/v.mp4");
  });

  it("appends __mck when the key is custom", () => {
    expect(buildStreamSrc("https://cdn.example.com/v.mp4", "video:abc", true))
      .toBe("https://cdn.example.com/v.mp4?__mck=video%3Aabc");
    expect(buildStreamSrc("https://cdn.example.com/v.mp4?x=1", "video:abc", true))
      .toBe("https://cdn.example.com/v.mp4?x=1&__mck=video%3Aabc");
  });

  it("synthesizes a sentinel src for URL-less streams", () => {
    const src = buildStreamSrc(null, "video:abc", true);
    expect(src).toBe(`${STREAM_SENTINEL_PATH}?__mck=video%3Aabc`);
    expect(isSyntheticStreamUrl(src)).toBe(true);
  });

  it("isSyntheticStreamUrl is false for real URLs", () => {
    expect(isSyntheticStreamUrl("https://cdn.example.com/v.mp4?__mck=k")).toBe(false);
  });
});

describe("cache.stream() - custom cache keys + signed URLs", () => {
  it("regular video + custom cacheKey tags handle.src with __mck", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = signedFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    const handle = cache.stream("https://cdn.example.com/v.mp4", { cacheKey: "custom:1" });
    expect(handle.cacheKey).toBe("custom:1");
    expect(handle.src).toBe("https://cdn.example.com/v.mp4?__mck=custom%3A1");
    await handle.ready;
    cache.destroy();
  });

  it("URL-less: synthesizes src, resolves once, persists signed URL to manifest", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, urls } = signedFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({ storage, request: fn as any });

    let calls = 0;
    const handle = cache.stream({
      cacheKey: "video:abc",
      prefetchBytes: 96 * 1024,
      resolveSignedUrl: async (cacheKey) => {
        calls++;
        return { url: `https://signed.example/${cacheKey}.mp4?sig=fresh`, expiresAt: Date.now() + 3_600_000 };
      },
    });

    expect(handle.cacheKey).toBe("video:abc");
    expect(handle.src).toBe(`${STREAM_SENTINEL_PATH}?__mck=video%3Aabc`);

    await handle.prefetched;

    // Resolved once and reused across probe + moov + prefetch fetches.
    expect(calls).toBe(1);
    // Every network fetch hit the signed URL, never the synthetic src.
    expect(urls.every((u) => u.startsWith("https://signed.example/"))).toBe(true);

    const manifest = await readManifest(storage, "video:abc");
    expect(manifest?.signedUrl).toBe("https://signed.example/video:abc.mp4?sig=fresh");
    expect(manifest?.resolverScope).toBe("item");
    cache.destroy();
  });

  it("uses the cache-level resolver (scope: cache) when no per-call resolver", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = signedFetcher(makeData(FILE_SIZE));
    const cache = new MediaCache({
      storage,
      request: fn as any,
      resolveSignedUrl: async (cacheKey) => ({ url: `https://signed.example/${cacheKey}.mp4?sig=fresh` }),
    });

    const handle = cache.stream({ cacheKey: "video:xyz" });
    await handle.ready;

    const manifest = await readManifest(storage, "video:xyz");
    expect(manifest?.signedUrl).toBe("https://signed.example/video:xyz.mp4?sig=fresh");
    expect(manifest?.resolverScope).toBe("cache");
    cache.destroy();
  });

  it("re-resolves on a 403 (expired signature) and recovers", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn } = signedFetcher(makeData(FILE_SIZE), { requireFreshSig: true });
    const cache = new MediaCache({ storage, request: fn as any });

    let calls = 0;
    const handle = cache.stream({
      cacheKey: "video:rot",
      resolveSignedUrl: async (cacheKey) => {
        calls++;
        // First resolve mints an "expired" signature (server 403s it); the
        // second mints a fresh one.
        const sig = calls === 1 ? "expired" : "fresh";
        return { url: `https://signed.example/${cacheKey}.mp4?sig=${sig}`, expiresAt: Date.now() + 3_600_000 };
      },
    });

    await handle.ready;

    expect(calls).toBe(2);
    expect(await handle.session.hasRange(0, 1)).toBe(true);
    const manifest = await readManifest(storage, "video:rot");
    expect(manifest?.signedUrl).toContain("sig=fresh");
    cache.destroy();
  });

  it("throws when called URL-less without a cacheKey", () => {
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });
    expect(() => cache.stream({ resolveSignedUrl: async () => ({ url: "x" }) } as any)).toThrow();
    cache.destroy();
  });

  it("throws when called URL-less without any resolver", () => {
    const cache = new MediaCache({ storage: new MemoryStorageAdapter() });
    expect(() => cache.stream({ cacheKey: "k" })).toThrow();
    cache.destroy();
  });
});
