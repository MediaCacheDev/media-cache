/**
 * Phase 4 — canonical video-prefetch wire forms on the Capacitor web plugin:
 *   - prefetchStream({ cacheId, url, options? })          canonical (key optional)
 *   - warmVideoSection({ cacheId, url, ... })             canonical (storeId optional)
 *   - warmVideoSection({ cacheId, manifestUrl, ... })     legacy alias still works
 *
 * Real createMediaCache via MediaCacheWeb; global fetch serves an HLS fixture.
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
const MP4_SIZE = 128 * 1024;

function makeConfig(storage: MemoryStorageAdapter): CacheConfig {
  return { name: "wvs-cache", maxSizeBytes: 5_000_000, web: { storage } };
}

function hlsFetch() {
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
        // Progressive: honor HEAD + Range for prefetchStream head-warm.
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "HEAD")
          return new Response(null, {
            status: 200,
            headers: {
              "Content-Length": String(MP4_SIZE),
              "Accept-Ranges": "bytes",
            },
          });
        const h = (init?.headers as Record<string, string> | undefined) ?? {};
        const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
        const start = m ? parseInt(m[1], 10) : 0;
        const end = m && m[2] ? parseInt(m[2], 10) + 1 : Math.min(MP4_SIZE, start + 32768);
        const body = new Uint8Array(end - start);
        return new Response(body as unknown as BodyInit, {
          status: m ? 206 : 200,
          headers: {
            "Content-Range": `bytes ${start}-${end - 1}/${MP4_SIZE}`,
            "Content-Length": String(end - start),
            "Accept-Ranges": "bytes",
          },
        });
      }
      const body = new TextEncoder().encode(`bytes:${path}`);
      return new Response(body as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Type": "video/mp4" },
      });
    }),
    { seen },
  );
}

describe("Capacitor web — prefetchStream + warmVideoSection (canonical)", () => {
  let plugin: MediaCacheWeb;
  let storage: MemoryStorageAdapter;
  let cacheId: string;
  let fetchSpy: ReturnType<typeof hlsFetch>;

  beforeEach(async () => {
    storage = new MemoryStorageAdapter();
    fetchSpy = hlsFetch();
    vi.stubGlobal("fetch", fetchSpy);
    plugin = new MediaCacheWeb();
    cacheId = (await plugin.create({ config: makeConfig(storage) })).cacheId;
  });

  afterEach(async () => {
    try {
      await plugin.destroy({ cacheId });
    } catch {
      /* noop */
    }
    vi.unstubAllGlobals();
  });

  it("warmVideoSection({ url }) — canonical, no storeId, returns member tallies", async () => {
    const res = await plugin.warmVideoSection({
      cacheId,
      url: MASTER,
      fromSec: 0,
      toSec: 4,
      bitrate: "highest",
    });
    expect(res.membersFailed).toBe(0);
    expect(res.membersWarmed).toBeGreaterThanOrEqual(3); // manifest + init + seg0
    expect(fetchSpy.seen).toContain(`${HLS_BASE}high.m3u8`);
    expect(fetchSpy.seen).toContain(`${HLS_BASE}seg0.m4s`);
    expect(fetchSpy.seen).not.toContain(`${HLS_BASE}seg1.m4s`);
  });

  it("warmVideoSection({ manifestUrl }) — legacy alias still routes", async () => {
    const res = await plugin.warmVideoSection({
      cacheId,
      manifestUrl: MASTER,
      bitrate: "lowest",
      fromSec: 0,
      toSec: 4,
    });
    expect(res.membersFailed).toBe(0);
    expect(fetchSpy.seen).toContain(`${HLS_BASE}low.m3u8`);
  });

  it("prefetchStream({ url, options }) — canonical, resolves and warms head", async () => {
    await expect(
      plugin.prefetchStream({
        cacheId,
        url: MP4,
        options: { prefetchBytes: 32 * 1024 },
      }),
    ).resolves.toBeUndefined();
    // The head was fetched (progressive clip URL was requested).
    expect(fetchSpy.seen.some((u) => u.includes("clip"))).toBe(true);
  });

  it("prefetchStream honors a legacy explicit key", async () => {
    await expect(
      plugin.prefetchStream({
        cacheId,
        key: "feed-1",
        url: MP4,
        options: { prefetchBytes: 8 * 1024 },
      }),
    ).resolves.toBeUndefined();
  });
});
