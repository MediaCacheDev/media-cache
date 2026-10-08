/**
 * Video on the JS engine: `prefetchStream` / `warmVideoSection` against an HLS
 * and a progressive fixture, the video shape knobs, `setVideoEvictionMode`, and
 * the video member store.
 *
 * "Unset" and an explicit `'whole'` resolve differently - only the explicit
 * one refuses chunk eviction instead of promoting storage to satisfy it - so an
 * adapter that fills in a default silently changes behaviour.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MemoryStorageAdapter } from "media-cache";

vi.mock("@capacitor/core", () => ({
  Capacitor: { getPlatform: () => "web", isNativePlatform: () => false },
  registerPlugin: () => ({}),
}));

import { JsMediaCache, type JsMediaCacheConfig } from "../js-media-cache";

const HLS_BASE = "https://cdn.test/hls/";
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
#EXT-X-ENDLIST`;

const MP4 = "https://cdn.test/clip.mp4";
const MP4_SIZE = 256 * 1024;
const HEAD_BYTES = 32 * 1024;

function videoFetch() {
  const seen: string[] = [];
  return Object.assign(
    vi.fn(async (input: string | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      seen.push(url);
      const path = url.split(/[?#]/)[0];
      if (path.endsWith("master.m3u8"))
        return new Response(MASTER_BODY, {
          status: 200,
          headers: { "Content-Type": "application/vnd.apple.mpegurl" },
        });
      if (path.endsWith(".m3u8"))
        return new Response(MEDIA_BODY, {
          status: 200,
          headers: { "Content-Type": "application/vnd.apple.mpegurl" },
        });
      if (path.endsWith(".mp4") && path.includes("clip")) {
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "HEAD")
          return new Response(null, {
            status: 200,
            headers: { "Content-Length": String(MP4_SIZE), "Accept-Ranges": "bytes", "Content-Type": "video/mp4" },
          });
        const h = (init?.headers as Record<string, string> | undefined) ?? {};
        const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
        const start = m ? parseInt(m[1], 10) : 0;
        const end = m && m[2] ? parseInt(m[2], 10) + 1 : Math.min(MP4_SIZE, start + HEAD_BYTES);
        return new Response(new Uint8Array(end - start) as unknown as BodyInit, {
          status: m ? 206 : 200,
          headers: {
            "Content-Range": `bytes ${start}-${end - 1}/${MP4_SIZE}`,
            "Content-Length": String(end - start),
            "Accept-Ranges": "bytes",
            "Content-Type": "video/mp4",
          },
        });
      }
      return new Response(new TextEncoder().encode(`bytes:${path}`) as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Type": "video/mp4" },
      });
    }),
    { seen },
  );
}

describe("JsMediaCache - video", () => {
  let fetchSpy: ReturnType<typeof videoFetch>;
  const caches: JsMediaCache[] = [];

  async function create(extra: Partial<JsMediaCacheConfig> = {}): Promise<JsMediaCache> {
    const c = await JsMediaCache.create({
      name: "video-cache",
      maxSizeBytes: 5_000_000,
      storage: new MemoryStorageAdapter(),
      ...extra,
    });
    caches.push(c);
    return c;
  }

  /** Warm a progressive video's head so its parent entry exists. */
  async function warm(c: JsMediaCache, options: Record<string, unknown> = {}) {
    await c.prefetchStream(MP4, { cacheKey: "clip", prefetchBytes: HEAD_BYTES, ...options });
    return c.core.getEntrySync("clip")!;
  }

  beforeEach(() => {
    fetchSpy = videoFetch();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(async () => {
    for (const c of caches.splice(0)) await c.destroy().catch(() => {});
    vi.unstubAllGlobals();
  });

  describe("warmVideoSection", () => {
    it("warms the window of the highest rendition by default and tallies members", async () => {
      const c = await create();
      const res = await c.warmVideoSection(MASTER, { fromSeconds: 0, toSeconds: 4 });
      expect(res.membersFailed).toBe(0);
      expect(res.membersWarmed).toBeGreaterThanOrEqual(3); // manifest + init + seg0
      expect(fetchSpy.seen).toContain(`${HLS_BASE}high.m3u8`);
      expect(fetchSpy.seen).toContain(`${HLS_BASE}seg0.m4s`);
      expect(fetchSpy.seen).not.toContain(`${HLS_BASE}seg1.m4s`);
    });

    it("selects the low rendition for bitrate 'lowest'", async () => {
      const c = await create();
      const res = await c.warmVideoSection(MASTER, { bitrate: "lowest", fromSeconds: 0, toSeconds: 4 });
      expect(res.membersFailed).toBe(0);
      expect(fetchSpy.seen).toContain(`${HLS_BASE}low.m3u8`);
    });
  });

  describe("prefetchStream", () => {
    it("warms the head", async () => {
      const c = await create();
      await expect(c.prefetchStream(MP4, { prefetchBytes: 32 * 1024 })).resolves.toBeUndefined();
      expect(fetchSpy.seen.some((u) => u.includes("clip"))).toBe(true);
    });

    it("keys off options.cacheKey", async () => {
      const c = await create();
      await c.prefetchStream(MP4, { cacheKey: "feed-1", prefetchBytes: 8 * 1024 });
      expect(c.core.getEntrySync("feed-1")).toBeTruthy();
    });
  });

  describe("video shape", () => {
    it("defaults to whole storage and whole eviction", async () => {
      const entry = await warm(await create());
      expect(entry.videoStorageMode).toBe("whole");
      expect(entry.videoEvictionMode).toBe("whole");
    });

    it("promotes storage to chunk when only chunk eviction is asked for", async () => {
      const entry = await warm(await create({ videoEvictionMode: "chunk" }));
      expect(entry.videoEvictionMode).toBe("chunk");
      expect(entry.videoStorageMode).toBe("chunk");
    });

    it("refuses chunk eviction against an explicit whole storage", async () => {
      const entry = await warm(await create({ videoStorageMode: "whole", videoEvictionMode: "chunk" }));
      expect(entry.videoStorageMode).toBe("whole");
      expect(entry.videoEvictionMode).toBe("whole");
    });

    it("a per-item eviction mode beats the cache-level one", async () => {
      const entry = await warm(await create({ videoEvictionMode: "whole" }), { videoEvictionMode: "chunk" });
      expect(entry.videoEvictionMode).toBe("chunk");
      expect(entry.videoStorageMode).toBe("chunk");
    });

    it("a per-item storage mode beats the cache-level one, and refuses with it", async () => {
      const entry = await warm(await create({ videoStorageMode: "chunk", videoEvictionMode: "chunk" }), {
        videoStorageMode: "whole",
      });
      expect(entry.videoStorageMode).toBe("whole");
      expect(entry.videoEvictionMode).toBe("whole");
    });

    it("surfaces the eviction mode on listed entries", async () => {
      const c = await create({ videoEvictionMode: "chunk" });
      await warm(c);
      const parent = (await c.listAll()).find((e) => e.cacheKey === "clip");
      expect(parent?.videoEvictionMode).toBe("chunk");
      expect(parent).not.toHaveProperty("evictionGranularity");
    });
  });

  describe("setVideoEvictionMode", () => {
    it("switches an existing chunk-stored video and reports success", async () => {
      const c = await create({ videoEvictionMode: "chunk" });
      await warm(c);
      await expect(c.setVideoEvictionMode("clip", "whole")).resolves.toBe(true);
      expect(c.core.getEntrySync("clip")!.videoEvictionMode).toBe("whole");
    });

    it("refuses chunk eviction on a whole-stored video", async () => {
      const c = await create({ videoStorageMode: "whole" });
      await warm(c);
      await expect(c.setVideoEvictionMode("clip", "chunk")).resolves.toBe(false);
    });

    it("reports failure for an unknown key", async () => {
      const c = await create();
      await expect(c.setVideoEvictionMode("missing", "chunk")).resolves.toBe(false);
    });
  });

  describe("video member store", () => {
    it("fetches members through, then reads them back from the cache", async () => {
      const c = await create();
      const store = await c.createVideoMemberStore({ format: "hls", cacheKey: "show-1" });
      await store.note(MASTER, true);
      const seg = `${HLS_BASE}seg0.m4s`;
      const fetched = await store.fetchThrough(seg);
      expect(new TextDecoder().decode(fetched)).toBe(`bytes:${seg}`);

      fetchSpy.mockClear();
      const read = await store.read(seg);
      expect(new TextDecoder().decode(read!)).toBe(`bytes:${seg}`);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await store.getParentCacheKey()).toBe("show-1");
      await store.close();
    });
  });
});
