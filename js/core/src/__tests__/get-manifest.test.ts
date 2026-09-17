import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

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

const DASH_BASE = "https://cdn.example.com/dash/";
const MPD = `${DASH_BASE}manifest.mpd`;
const MPD_BODY = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v0" bandwidth="500000" width="640" height="360">
        <SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.m4s" startNumber="1" timescale="1" duration="4"/>
      </Representation>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720">
        <SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.m4s" startNumber="1" timescale="1" duration="4"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

/** Serves the HLS/DASH fixtures by URL; records every requested URL. */
function manifestFetcher() {
  const seen: string[] = [];
  const fn = vi.fn(async (url: string) => {
    seen.push(url);
    const path = url.split(/[?#]/)[0];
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
    if (path.endsWith(".mpd")) {
      return new Response(MPD_BODY, {
        status: 200,
        headers: { "Content-Type": "application/dash+xml" },
      });
    }
    // init / segment binaries
    const body = new TextEncoder().encode(`bytes:${path}`);
    return new Response(body as unknown as BodyInit, {
      status: 200,
      headers: { "Content-Type": "video/mp4" },
    });
  });
  return Object.assign(fn, { seen });
}

describe("get() - HLS/DASH manifest path", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof manifestFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = manifestFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("bare manifest get caches text only - no segment downloads", async () => {
    const result = await cache.get(MASTER);
    expect(result!.status).toBe("downloaded");
    expect(await result!.text()).toContain("#EXT-X-STREAM-INF");
    // Only the master playlist was fetched.
    expect(fetcher.seen).toEqual([MASTER]);

    // Stored as the "manifest" member under the manifest parent key.
    const members = await cache.composite(MASTER).members().list();
    expect(members.map((m) => m.id)).toEqual(["manifest"]);
  });

  it("variant warm fetches the chosen media playlist, init, and all segments", async () => {
    await cache.get(MASTER, { composite: { bitrate: "highest" } });

    // master + high media playlist + init + 3 segments
    expect(fetcher.seen).toContain(`${HLS_BASE}high.m3u8`);
    expect(fetcher.seen).toContain(`${HLS_BASE}init.mp4`);
    expect(fetcher.seen).toContain(`${HLS_BASE}seg0.m4s`);
    expect(fetcher.seen).toContain(`${HLS_BASE}seg2.m4s`);
    // The low variant was NOT materialised.
    expect(fetcher.seen).not.toContain(`${HLS_BASE}low.m3u8`);

    const ids = (await cache.composite(MASTER).members().list()).map((m) => m.id);
    expect(ids).toContain("manifest");
    expect(ids).toContain(`${HLS_BASE}high.m3u8`);
    expect(ids).toContain(`${HLS_BASE}init.mp4`);
    expect(ids).toContain(`${HLS_BASE}seg1.m4s`);
  });

  it("range warm defaults to the highest variant and only covering segments", async () => {
    await cache.get(MASTER, { range: { fromSeconds: 0, toSeconds: 4 } });

    expect(fetcher.seen).toContain(`${HLS_BASE}high.m3u8`); // highest default
    expect(fetcher.seen).toContain(`${HLS_BASE}init.mp4`); // always include init
    expect(fetcher.seen).toContain(`${HLS_BASE}seg0.m4s`); // [0,4) overlaps seg0
    expect(fetcher.seen).not.toContain(`${HLS_BASE}seg1.m4s`);
    expect(fetcher.seen).not.toContain(`${HLS_BASE}seg2.m4s`);
  });

  it("second warm is served from cache without new network", async () => {
    await cache.get(MASTER, { composite: { bitrate: "highest" } });
    const count = fetcher.seen.length;

    const result = await cache.get(MASTER, { composite: { bitrate: "highest" } });
    expect(result!.fromCache).toBe(true);
    expect(result!.status).toBe("cached");
    expect(fetcher.seen.length).toBe(count); // no additional fetches
  });

  it("DASH variant warm picks the lowest representation's init + segments", async () => {
    // Range-bounded: a duration-based SegmentTemplate isn't capped by
    // mediaPresentationDuration (parser limitation), so window it explicitly.
    await cache.get(MPD, { composite: { bitrate: "lowest" }, range: { fromSeconds: 0, toSeconds: 4 } });

    expect(fetcher.seen).toContain(`${DASH_BASE}v0-init.m4s`);
    expect(fetcher.seen).toContain(`${DASH_BASE}v0-1.m4s`);
    // The high representation was not materialised.
    expect(fetcher.seen).not.toContain(`${DASH_BASE}v1-init.m4s`);

    const ids = (await cache.composite(MPD).members().list()).map((m) => m.id);
    expect(ids).toContain("manifest");
    expect(ids).toContain(`${DASH_BASE}v0-init.m4s`);
  });

  it("cache-only on an uncached manifest rejects (handle error)", async () => {
    const handle = cache.get(MASTER, { strategy: "cache-only" });
    await expect(handle).rejects.toThrow();
    expect(handle.error).toBeInstanceOf(Error);
  });

  it("offline replay: warmed segments are readable after warm (members present)", async () => {
    await cache.get(MASTER, { range: { fromSeconds: 0, toSeconds: 4 } });
    const members = cache.composite(MASTER).members();
    expect(await members.has(`${HLS_BASE}seg0.m4s`)).toBe(true);
    const bytes = await members.read(`${HLS_BASE}seg0.m4s`);
    expect(new TextDecoder().decode(bytes!)).toBe(`bytes:${HLS_BASE}seg0.m4s`);
  });
});
