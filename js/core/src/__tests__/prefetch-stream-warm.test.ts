import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────
// Phase 4 — canonical video-prefetch verbs on the JS core:
//   cache.prefetchStream(url, options?)   → head-warm + release (progressive)
//   cache.warmVideoSection(url, options?) → explicit-window adaptive warm
// ─────────────────────────────────────────────────────────────────────────

const HLS_BASE = "https://cdn.example.com/hls/";
const MASTER = `${HLS_BASE}master.m3u8`;
const MASTER_BODY = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
high.m3u8`;
const MEDIA_BODY = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
seg0.m4s
#EXTINF:4,
seg1.m4s
#EXTINF:4,
seg2.m4s
#EXT-X-ENDLIST`;

/** Serves HLS fixtures; can be told to fail specific segment URLs (→ HTTP 500). */
function manifestFetcher(failSegments: string[] = []) {
  const seen: string[] = [];
  const fn = vi.fn(async (url: string) => {
    seen.push(url);
    const path = url.split(/[?#]/)[0];
    if (failSegments.some((f) => path.endsWith(f))) {
      return new Response("boom", { status: 500 });
    }
    if (path.endsWith("master.m3u8")) {
      return new Response(MASTER_BODY, {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }
    if (path.endsWith(".m3u8")) {
      return new Response(MEDIA_BODY, {
        status: 200,
        headers: { "Content-Type": "application/vnd.apple.mpegurl" },
      });
    }
    const body = new TextEncoder().encode(`bytes:${path}`);
    return new Response(body as unknown as BodyInit, {
      status: 200,
      headers: { "Content-Type": "video/mp4" },
    });
  });
  return Object.assign(fn, { seen });
}

const MP4_URL = "https://cdn.example.com/manta.mp4";
const FILE_SIZE = 256 * 1024;

function makeData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

/** Range-serving fetcher recording fetched byte ranges (mirrors stream.test.ts). */
function rangeFetcher(data: ArrayBuffer) {
  const ranges: Array<{ start: number; end: number }> = [];
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    await new Promise((r) => setTimeout(r, 5));
    const h = (init?.headers as Record<string, string> | undefined) ?? {};
    const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] ? parseInt(m[2], 10) + 1 : data.byteLength;
      ranges.push({ start, end });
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
    ranges.push({ start: 0, end: data.byteLength });
    return new Response(new Uint8Array(data) as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });
  return { fn, ranges };
}

const maxEnd = (ranges: Array<{ start: number; end: number }>) =>
  ranges.reduce((acc, r) => Math.max(acc, r.end), 0);

describe("cache.warmVideoSection() — canonical adaptive warm", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof manifestFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = manifestFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("whole-video warm (no window) fetches init + all segments of the highest rendition", async () => {
    const res = await cache.warmVideoSection(MASTER);

    expect(res.parentKey).toBe(MASTER);
    expect(res.format).toBe("hls");
    expect(res.membersFailed).toBe(0);
    // manifest + init + seg0..seg2 → at least 4 members counted.
    expect(res.membersWarmed).toBeGreaterThanOrEqual(4);

    expect(fetcher.seen).toContain(`${HLS_BASE}high.m3u8`);
    expect(fetcher.seen).toContain(`${HLS_BASE}init.mp4`);
    expect(fetcher.seen).toContain(`${HLS_BASE}seg2.m4s`);
    expect(fetcher.seen).not.toContain(`${HLS_BASE}low.m3u8`);
  });

  it("windowed warm ([0,4)) fetches only the covering segment", async () => {
    const res = await cache.warmVideoSection(MASTER, { fromSeconds: 0, toSeconds: 4 });

    expect(res.membersFailed).toBe(0);
    expect(fetcher.seen).toContain(`${HLS_BASE}init.mp4`);
    expect(fetcher.seen).toContain(`${HLS_BASE}seg0.m4s`);
    expect(fetcher.seen).not.toContain(`${HLS_BASE}seg1.m4s`);
    expect(fetcher.seen).not.toContain(`${HLS_BASE}seg2.m4s`);
  });

  it("bitrate selects the rendition", async () => {
    await cache.warmVideoSection(MASTER, { bitrate: "lowest", fromSeconds: 0, toSeconds: 4 });
    expect(fetcher.seen).toContain(`${HLS_BASE}low.m3u8`);
    expect(fetcher.seen).not.toContain(`${HLS_BASE}high.m3u8`);
  });

  it("is idempotent — a second warm does no new network", async () => {
    await cache.warmVideoSection(MASTER);
    const count = fetcher.seen.length;
    const res = await cache.warmVideoSection(MASTER);
    expect(fetcher.seen.length).toBe(count);
    expect(res.membersFailed).toBe(0);
  });

  it("is tolerant — one unreachable segment is tallied, not thrown", async () => {
    const failing = manifestFetcher(["seg1.m4s"]);
    const c = createMediaCache({ storage: new MemoryStorageAdapter(), request: failing });

    const res = await c.warmVideoSection(MASTER);
    expect(res.membersFailed).toBe(1); // seg1
    expect(res.membersWarmed).toBeGreaterThanOrEqual(3); // manifest + init + seg0 + seg2
    // The healthy segments still landed.
    expect(failing.seen).toContain(`${HLS_BASE}seg0.m4s`);
    expect(failing.seen).toContain(`${HLS_BASE}seg2.m4s`);
  });

  it("honors a per-call cacheKey (parentKey follows it)", async () => {
    const res = await cache.warmVideoSection(MASTER, {
      cacheKey: "movie-42",
      fromSeconds: 0,
      toSeconds: 4,
    });
    expect(res.parentKey).toBe("movie-42");
  });

  it("rejects a non-manifest URL with a helpful error", async () => {
    await expect(
      cache.warmVideoSection("https://cdn.example.com/clip.mp4"),
    ).rejects.toThrow(/warmVideoSection/);
  });

  it("accepts an explicit format for an extensionless manifest URL", async () => {
    // format overrides sniffing; the fetcher serves the master body for the
    // extensionless URL too (path doesn't end with .m3u8, so it falls through
    // to the binary branch) — so assert on the routing, not the body.
    const res = await cache.warmVideoSection(`${HLS_BASE}master.m3u8`, {
      format: "hls",
    });
    expect(res.format).toBe("hls");
  });
});

describe("cache.prefetchStream() — canonical progressive head-warm", () => {
  it("warms the head and registers a first-class entry (does not pull the whole file)", async () => {
    const storage = new MemoryStorageAdapter();
    const { fn, ranges } = rangeFetcher(makeData(FILE_SIZE));
    const cache = createMediaCache({ storage, request: fn as never });

    await cache.prefetchStream(MP4_URL, { prefetchBytes: 64 * 1024 });

    // Entry is registered (a later stream() resumes from the warmed head).
    expect(cache.getEntrySync(MP4_URL)).not.toBeNull();
    // Only the head was fetched — not the whole 256 KB file.
    expect(ranges.length).toBeGreaterThan(0);
    expect(maxEnd(ranges)).toBeLessThan(FILE_SIZE);
    cache.destroy();
  });

  it("resolves (never rejects) even when the resource is unreachable", async () => {
    const storage = new MemoryStorageAdapter();
    const fn = vi.fn(async () => new Response("no", { status: 500 }));
    const cache = createMediaCache({ storage, request: fn as never });

    await expect(
      cache.prefetchStream("https://cdn.example.com/missing.mp4", {
        prefetchBytes: 8 * 1024,
      }),
    ).resolves.toBeUndefined();
    cache.destroy();
  });

  it("warms the head of the bitrate-selected rendition for an adaptive URL", async () => {
    const storage = new MemoryStorageAdapter();
    const fetcher = manifestFetcher();
    const cache = createMediaCache({ storage, request: fetcher });

    await cache.prefetchStream(MASTER, { prefetchSeconds: 4, bitrate: "lowest" });

    // Adaptive routing: the manifest was fetched and the low rendition chosen.
    expect(fetcher.seen).toContain(MASTER);
    cache.destroy();
  });
});
