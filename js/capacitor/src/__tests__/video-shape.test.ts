/**
 * Video shape across the Capacitor web path: the three flat knobs
 * (`videoStorageMode` / `videoEvictionMode` / `chunkSizeBytes`) at cache level
 * and per item, plus `setVideoEvictionMode`.
 *
 * The marshalling assertions carry more weight than they look like they do:
 * "unset" and an explicit `'whole'` resolve differently - only the explicit one
 * refuses chunk eviction instead of promoting storage to satisfy it - so a
 * bridge that fills in a default silently changes behaviour.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { seenConfigs } = vi.hoisted(() => ({ seenConfigs: [] as any[] }));

vi.mock("media-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("media-cache")>();
  return {
    ...actual,
    MediaCache: class extends actual.MediaCache {
      constructor(config: any) {
        seenConfigs.push(config);
        super(config);
      }
    },
  };
});

vi.mock("@capacitor/core", () => ({
  WebPlugin: class WebPlugin {
    notifyListeners(_name: string, _data: any) {}
  },
}));

import { MediaCacheWeb } from "../web";
import { MemoryStorageAdapter } from "media-cache";
import type { CacheConfig, CacheConfigBase } from "../definitions";

const MP4 = "https://cdn.test/shape.mp4";
const MP4_SIZE = 256 * 1024;
const HEAD_BYTES = 32 * 1024;

function rangeFetch() {
  return vi.fn(async (input: string | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "HEAD")
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(MP4_SIZE),
          "Accept-Ranges": "bytes",
          "Content-Type": "video/mp4",
        },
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
  });
}

describe("Capacitor web - video shape", () => {
  let plugin: MediaCacheWeb;
  let storage: MemoryStorageAdapter;
  const created: string[] = [];

  /** Spin up a cache with `shape` merged onto the shared config. */
  async function create(shape: Partial<CacheConfigBase> = {}): Promise<string> {
    const config: CacheConfig = {
      name: "shape-cache",
      maxSizeBytes: 5_000_000,
      web: { storage },
      ...shape,
    };
    const { cacheId } = await plugin.create({ config });
    created.push(cacheId);
    return cacheId;
  }

  /** The `media-cache` engine behind a cacheId, for fields the wire omits. */
  function engine(cacheId: string): any {
    return (plugin as any).caches.get(cacheId);
  }

  /** Warm a progressive video's head so its parent entry exists. */
  async function warm(cacheId: string, options: Record<string, unknown> = {}) {
    await plugin.prefetchStream({
      cacheId,
      url: MP4,
      options: { cacheKey: "clip", prefetchBytes: HEAD_BYTES, ...options } as any,
    });
    return engine(cacheId).getEntrySync("clip");
  }

  beforeEach(() => {
    seenConfigs.length = 0;
    created.length = 0;
    storage = new MemoryStorageAdapter();
    vi.stubGlobal("fetch", rangeFetch());
    plugin = new MediaCacheWeb();
  });

  afterEach(async () => {
    for (const cacheId of created) {
      try {
        await plugin.destroy({ cacheId });
      } catch {
        /* already destroyed */
      }
    }
    vi.unstubAllGlobals();
  });

  // ── Cache-level marshalling ───────────────────────────────────

  describe("cache config", () => {
    it("leaves both shapes unset when the config does not mention them", async () => {
      await create();
      const cfg = seenConfigs.at(-1);
      expect(cfg.videoStorageMode).toBeUndefined();
      expect(cfg.videoEvictionMode).toBeUndefined();
      expect(cfg.chunkSizeBytes).toBeUndefined();
    });

    it("forwards a chosen shape verbatim", async () => {
      await create({
        videoStorageMode: "whole",
        videoEvictionMode: "chunk",
        chunkSizeBytes: 1024 * 1024,
      });
      const cfg = seenConfigs.at(-1);
      expect(cfg.videoStorageMode).toBe("whole");
      expect(cfg.videoEvictionMode).toBe("chunk");
      expect(cfg.chunkSizeBytes).toBe(1024 * 1024);
    });

    it("asking only for chunk eviction leaves storage unset on the wire", async () => {
      await create({ videoEvictionMode: "chunk" });
      const cfg = seenConfigs.at(-1);
      expect(cfg.videoEvictionMode).toBe("chunk");
      expect(cfg.videoStorageMode).toBeUndefined();
    });

    it("honours a shape set in the web platform override block", async () => {
      const { cacheId } = await plugin.create({
        config: {
          name: "shape-cache",
          web: { storage, videoEvictionMode: "chunk" },
        },
      });
      created.push(cacheId);
      expect(seenConfigs.at(-1).videoEvictionMode).toBe("chunk");
    });
  });

  // ── Resolution, end to end through the engine ─────────────────

  describe("resolution", () => {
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
      const entry = await warm(
        await create({ videoStorageMode: "whole", videoEvictionMode: "chunk" }),
      );
      expect(entry.videoStorageMode).toBe("whole");
      expect(entry.videoEvictionMode).toBe("whole");
    });

    it("a per-item eviction mode beats the cache-level one", async () => {
      const entry = await warm(await create({ videoEvictionMode: "whole" }), {
        videoEvictionMode: "chunk",
      });
      expect(entry.videoEvictionMode).toBe("chunk");
      expect(entry.videoStorageMode).toBe("chunk");
    });

    it("a per-item storage mode beats the cache-level one, and refuses with it", async () => {
      const entry = await warm(
        await create({ videoStorageMode: "chunk", videoEvictionMode: "chunk" }),
        { videoStorageMode: "whole" },
      );
      expect(entry.videoStorageMode).toBe("whole");
      expect(entry.videoEvictionMode).toBe("whole");
    });
  });

  // ── Entry wire format + setVideoEvictionMode ──────────────────

  describe("entries", () => {
    it("surfaces the eviction mode under videoEvictionMode", async () => {
      const cacheId = await create({ videoEvictionMode: "chunk" });
      await warm(cacheId);
      const { entries } = await plugin.listAll({ cacheId });
      const parent = entries.find((e) => e.key === "clip");
      expect(parent?.videoEvictionMode).toBe("chunk");
      expect(parent).not.toHaveProperty("evictionGranularity");
    });
  });

  describe("setVideoEvictionMode", () => {
    it("switches an existing chunk-stored video and reports success", async () => {
      const cacheId = await create({ videoEvictionMode: "chunk" });
      await warm(cacheId);
      await expect(
        plugin.setVideoEvictionMode({ cacheId, key: "clip", mode: "whole" }),
      ).resolves.toEqual({ value: true });
      expect(engine(cacheId).getEntrySync("clip").videoEvictionMode).toBe("whole");
    });

    it("refuses chunk eviction on a whole-stored video", async () => {
      const cacheId = await create({ videoStorageMode: "whole" });
      await warm(cacheId);
      await expect(
        plugin.setVideoEvictionMode({ cacheId, key: "clip", mode: "chunk" }),
      ).resolves.toEqual({ value: false });
      expect(engine(cacheId).getEntrySync("clip").videoEvictionMode).toBe("whole");
    });

    it("reports failure for an unknown key", async () => {
      const cacheId = await create();
      await expect(
        plugin.setVideoEvictionMode({ cacheId, key: "missing", mode: "chunk" }),
      ).resolves.toEqual({ value: false });
    });
  });
});
