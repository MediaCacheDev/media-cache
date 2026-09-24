/**
 * The three video-shape knobs (`videoStorageMode`, `videoEvictionMode`,
 * `chunkSizeBytes`) exist at cache level and per item, and the core resolves
 * them: chunk eviction promotes an unset storage shape to chunk, but is
 * refused against an explicit whole. That only works if "unset" survives every
 * hop, so these tests pin the marshalling - a shape must never be written out
 * as `'whole'` just because nobody chose one.
 */
import { describe, it, expect, beforeEach } from "vitest";
import * as RN from "react-native";
const __mockNm = (RN as unknown as {
  __mockNm: Record<string, ReturnType<typeof import("vitest").vi.fn>>;
}).__mockNm;

import {
  NativeMediaCache,
  serializeConfig,
  serializeStreamOptions,
  serializeVideoMemberStoreConfig,
} from "../native-media-cache";

function clearMocks(): void {
  for (const fn of Object.values(__mockNm)) {
    if (typeof fn === "function" && "mockClear" in fn) {
      (fn as { mockClear: () => void }).mockClear();
    }
  }
}

describe("cache-level shape defaults", () => {
  it("leaves both shapes unset and only defaults the chunk size", () => {
    const c = serializeConfig({ name: "t" });
    expect(c.videoStorageMode).toBeNull();
    expect(c.videoEvictionMode).toBeNull();
    expect(c.chunkSizeBytes).toBe(4 * 1024 * 1024);
  });

  it("carries an explicit whole storage mode as whole, not as unset", () => {
    const c = serializeConfig({ name: "t", videoStorageMode: "whole" });
    expect(c.videoStorageMode).toBe("whole");
  });

  it("carries chunk eviction without inventing a storage mode for it", () => {
    const c = serializeConfig({ name: "t", videoEvictionMode: "chunk" });
    expect(c.videoEvictionMode).toBe("chunk");
    expect(c.videoStorageMode).toBeNull();
  });
});

describe("serializeStreamOptions", () => {
  function bundle(json: string | undefined): Record<string, unknown> {
    return JSON.parse(json ?? "{}") as Record<string, unknown>;
  }

  it("omits every shape key when the caller set none", () => {
    const { streamOptionsJson, videoEvictionMode } = serializeStreamOptions(
      { prefetchBytes: 1024 },
      "cache-first",
    );
    const b = bundle(streamOptionsJson);
    expect(b).not.toHaveProperty("videoStorageMode");
    expect(b).not.toHaveProperty("videoEvictionMode");
    expect(b).not.toHaveProperty("chunkSizeBytes");
    expect(videoEvictionMode).toBeUndefined();
  });

  it("sends chunk eviction alone, leaving storage for the core to promote", () => {
    const { streamOptionsJson, videoEvictionMode } = serializeStreamOptions(
      { videoEvictionMode: "chunk" },
      "cache-first",
    );
    const b = bundle(streamOptionsJson);
    expect(b.videoEvictionMode).toBe("chunk");
    expect(b).not.toHaveProperty("videoStorageMode");
    expect(videoEvictionMode).toBe("chunk");
  });

  it("sends an explicit whole storage mode, which is what refuses chunk eviction", () => {
    const { streamOptionsJson } = serializeStreamOptions(
      { videoStorageMode: "whole", videoEvictionMode: "chunk" },
      "cache-first",
    );
    const b = bundle(streamOptionsJson);
    expect(b.videoStorageMode).toBe("whole");
    expect(b.videoEvictionMode).toBe("chunk");
  });

  it("omits a zero chunk size rather than freezing the item at zero", () => {
    const { streamOptionsJson } = serializeStreamOptions(
      { chunkSizeBytes: 0 },
      "cache-first",
    );
    expect(bundle(streamOptionsJson)).not.toHaveProperty("chunkSizeBytes");
  });

  it("passes a per-item chunk size through", () => {
    const { streamOptionsJson } = serializeStreamOptions(
      { chunkSizeBytes: 1024 * 1024 },
      "cache-first",
    );
    expect(bundle(streamOptionsJson).chunkSizeBytes).toBe(1024 * 1024);
  });
});

describe("serializeVideoMemberStoreConfig", () => {
  it("omits the eviction mode when unset and sends 0 for an unset chunk size", () => {
    const c = serializeVideoMemberStoreConfig({}, false);
    expect(c).not.toHaveProperty("videoEvictionMode");
    expect(c.chunkSizeBytes).toBe(0);
  });

  it("carries an explicit whole eviction mode for an adaptive parent", () => {
    const c = serializeVideoMemberStoreConfig({ videoEvictionMode: "whole" }, false);
    expect(c.videoEvictionMode).toBe("whole");
  });
});

describe("TurboModule streaming options", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    clearMocks();
    cache = await NativeMediaCache.create({ name: "vs" });
  });

  it("sends no shape keys when the session set none", async () => {
    await cache.createStreamingSession("k", "https://cdn/v.mp4", {
      prefetchBytes: 4096,
    });
    const opts = __mockNm.createStreamingSessionWithOptions.mock.calls[0][4];
    expect(opts).not.toHaveProperty("videoStorageMode");
    expect(opts).not.toHaveProperty("videoEvictionMode");
    expect(opts).not.toHaveProperty("chunkSizeBytes");
  });

  it("sends chunk eviction without a storage mode so the core promotes it", async () => {
    await cache.createStreamingSession("k", "https://cdn/v.mp4", {
      videoEvictionMode: "chunk",
    });
    const opts = __mockNm.createStreamingSessionWithOptions.mock.calls[0][4];
    expect(opts.videoEvictionMode).toBe("chunk");
    expect(opts).not.toHaveProperty("videoStorageMode");
  });

  it("keeps an explicit whole storage mode distinct from the unset case", async () => {
    await cache.createStreamingSession("k", "https://cdn/v.mp4", {
      videoStorageMode: "whole",
    });
    const opts = __mockNm.createStreamingSessionWithOptions.mock.calls[0][4];
    expect(opts.videoStorageMode).toBe("whole");
  });

  it("forwards the three knobs on prefetchStream too", async () => {
    await cache.prefetchStream("https://cdn/v.mp4", {
      cacheKey: "vid-1",
      videoStorageMode: "chunk",
      videoEvictionMode: "chunk",
      chunkSizeBytes: 2 * 1024 * 1024,
    });
    const opts = __mockNm.prefetchStream.mock.calls[0][5];
    expect(opts.videoStorageMode).toBe("chunk");
    expect(opts.videoEvictionMode).toBe("chunk");
    expect(opts.chunkSizeBytes).toBe(2 * 1024 * 1024);
  });
});

describe("setVideoEvictionMode", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    clearMocks();
    cache = await NativeMediaCache.create({ name: "sem" });
  });

  it("passes the wire value through and reports acceptance", async () => {
    await expect(cache.setVideoEvictionMode("k", "chunk")).resolves.toBe(true);
    expect(__mockNm.setVideoEvictionMode).toHaveBeenCalledWith(
      expect.any(Number),
      "k",
      "chunk",
    );
  });

  it("surfaces a refusal rather than swallowing it", async () => {
    __mockNm.setVideoEvictionMode.mockResolvedValueOnce(false);
    await expect(cache.setVideoEvictionMode("k", "chunk")).resolves.toBe(false);
  });
});
