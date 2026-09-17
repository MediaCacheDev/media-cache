import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { createHlsCacheLoader } from "../hls/hls-cache-loader.js";
import type { HlsLoaderContext, HlsLoaderCallbacks, HlsLoaderConfig } from "../hls/hls-cache-loader.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { normalizeUrl } from "../cache-key.js";
import type { MediaCache } from "../types.js";

/**
 * Warm path (`cache.get(manifest, { range })`) and the player adapters must share
 * the same composite parent key and member ids, so a section warmed ahead of time
 * is replayed by the player with no extra network round-trips (design §4n).
 */

const PLAYLIST = "https://cdn.example.com/media.m3u8";
const SEG0 = "https://cdn.example.com/seg0.ts";
const SEG1 = "https://cdn.example.com/seg1.ts";
const PARENT = normalizeUrl(PLAYLIST, true);

const PLAYLIST_TEXT =
  "#EXTM3U\n" +
  "#EXT-X-VERSION:3\n" +
  "#EXT-X-TARGETDURATION:4\n" +
  "#EXT-X-MEDIA-SEQUENCE:0\n" +
  `#EXTINF:4.0,\n${SEG0}\n` +
  `#EXTINF:4.0,\n${SEG1}\n` +
  "#EXT-X-ENDLIST\n";

function interopFetcher() {
  const calls: string[] = [];
  const fn = vi.fn(async (url: string) => {
    calls.push(url);
    if (url === PLAYLIST) {
      return new Response(PLAYLIST_TEXT, { status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } });
    }
    return new Response(new TextEncoder().encode(`seg:${url}`) as unknown as BodyInit, {
      status: 200,
      headers: { "Content-Type": "video/mp2t" },
    });
  });
  return Object.assign(fn, { calls });
}

const LOADER_CONFIG: HlsLoaderConfig = { maxRetry: 3, retryDelay: 1000, maxRetryDelay: 8000, timeout: 10000 };

describe("warm ↔ play interop (one composite entry)", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof interopFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = interopFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  function makeCb(): HlsLoaderCallbacks & { ok: number; err: number } {
    const cb = {
      ok: 0,
      err: 0,
      onSuccess() { cb.ok++; },
      onError() { cb.err++; },
    } as HlsLoaderCallbacks & { ok: number; err: number };
    return cb;
  }

  async function loadVia(Loader: new () => { load: (...a: any[]) => void }, ctx: HlsLoaderContext) {
    const loader = new Loader();
    const cb = makeCb();
    loader.load(ctx, LOADER_CONFIG, cb);
    await new Promise((r) => setTimeout(r, 30));
    return cb;
  }

  it("the hls.js loader replays a warmed section without refetching segments", async () => {
    // Warm the whole playlist window ahead of time.
    await cache.get(PLAYLIST, { range: { fromSeconds: 0, toSeconds: 100 } });

    expect(fetcher.calls.filter((u) => u === SEG0)).toHaveLength(1);
    expect(fetcher.calls.filter((u) => u === SEG1)).toHaveLength(1);

    const ids = (await cache.composite(PARENT).members().list()).map((m) => m.id);
    expect(ids).toContain("manifest");
    expect(ids).toContain(SEG0);
    expect(ids).toContain(SEG1);

    // Now "play" through the loader - every request is already a member.
    const Loader = createHlsCacheLoader({ cache });
    const m = await loadVia(Loader, { url: PLAYLIST, responseType: "text", type: "manifest" });
    const s0 = await loadVia(Loader, { url: SEG0, responseType: "arraybuffer", type: "fragment" });
    const s1 = await loadVia(Loader, { url: SEG1, responseType: "arraybuffer", type: "fragment" });

    expect(m.ok).toBe(1);
    expect(s0.ok).toBe(1);
    expect(s1.ok).toBe(1);

    // No extra network: counts unchanged from the warm phase.
    expect(fetcher.calls.filter((u) => u === SEG0)).toHaveLength(1);
    expect(fetcher.calls.filter((u) => u === SEG1)).toHaveLength(1);
  });

  it("a section played by the loader is then available offline (cache-only)", async () => {
    const Loader = createHlsCacheLoader({ cache });
    await loadVia(Loader, { url: PLAYLIST, responseType: "text", type: "manifest" });
    await loadVia(Loader, { url: SEG0, responseType: "arraybuffer", type: "fragment" });

    // A fresh cache-only loader (no network) can still serve what was played.
    cache.destroy(); // re-open the same logical cache (same name+storage)
    const offlineFetcher = vi.fn(async () => { throw new Error("offline"); });
    const offlineCache = createMediaCache({ storage, request: offlineFetcher });
    const OfflineLoader = createHlsCacheLoader({ cache: offlineCache, strategy: "cache-only" });

    const m = await loadVia(OfflineLoader, { url: PLAYLIST, responseType: "text", type: "manifest" });
    const s0 = await loadVia(OfflineLoader, { url: SEG0, responseType: "arraybuffer", type: "fragment" });

    expect(m.ok).toBe(1);
    expect(s0.ok).toBe(1);
    expect(offlineFetcher).not.toHaveBeenCalled();
  });
});
