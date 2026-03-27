import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHlsCacheLoader } from "../hls/hls-cache-loader.js";
import type { HlsLoaderContext, HlsLoaderCallbacks, HlsLoaderConfig, HlsLoaderStats } from "../hls/hls-cache-loader.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache, CacheResult, CacheEntryMetadata, DownloadHandle } from "../types.js";

function makeMetadata(key: string, url: string): CacheEntryMetadata {
  return {
    key,
    url,
    filename: key,
    size: 0,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    integrity: null,
    storedHash: null,
    headers: {},
    bytesReceived: 0,
    totalBytes: null,
    complete: true,
    stale: false,
    signedUrlExpiresAt: null,
  };
}

function makeMockCache(storage: MemoryStorageAdapter): MediaCache {
  const getMock = vi.fn();
  return {
    get: getMock,
    _storage: storage,
    _fetcher: vi.fn(),
  } as unknown as MediaCache;
}

function makeCallbacks(): HlsLoaderCallbacks & { successCalls: Array<{ data: unknown; stats: HlsLoaderStats }>; errorCalls: Array<{ error: { code: number; text: string } }> } {
  const successCalls: Array<{ data: unknown; stats: HlsLoaderStats }> = [];
  const errorCalls: Array<{ error: { code: number; text: string } }> = [];

  return {
    successCalls,
    errorCalls,
    onSuccess(response, stats) {
      successCalls.push({ data: response.data, stats });
    },
    onError(error) {
      errorCalls.push({ error });
    },
  };
}

const DEFAULT_LOADER_CONFIG: HlsLoaderConfig = {
  maxRetry: 3,
  retryDelay: 1000,
  maxRetryDelay: 8000,
  timeout: 10000,
};

describe("createHlsCacheLoader", () => {
  let storage: MemoryStorageAdapter;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    cache = makeMockCache(storage);
  });

  it("returns a class with load, abort, and destroy methods", () => {
    const Loader = createHlsCacheLoader({ cache });
    const instance = new Loader();
    expect(typeof instance.load).toBe("function");
    expect(typeof instance.abort).toBe("function");
    expect(typeof instance.destroy).toBe("function");
  });

  it("calls onSuccess with ArrayBuffer for segment requests", async () => {
    const segmentData = new TextEncoder().encode("fake-segment-data").buffer as ArrayBuffer;
    const segmentUrl = "https://cdn.example.com/seg0.ts";
    const key = segmentUrl;

    await storage.write(key, segmentData);

    const handle = Promise.resolve({
      uri: segmentUrl,
      status: "cached" as const,
      metadata: makeMetadata(key, segmentUrl),
      fromCache: true,
    }) as DownloadHandle;
    handle.cancel = vi.fn();
    handle.setPriority = vi.fn();
    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(handle);

    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const callbacks = makeCallbacks();

    const context: HlsLoaderContext = {
      url: segmentUrl,
      responseType: "arraybuffer",
      type: "fragment",
    };

    loader.load(context, DEFAULT_LOADER_CONFIG, callbacks);
    await new Promise((r) => setTimeout(r, 50));

    expect(callbacks.successCalls).toHaveLength(1);
    expect(callbacks.successCalls[0].data).toBeInstanceOf(ArrayBuffer);
    expect(callbacks.errorCalls).toHaveLength(0);
  });

  it("calls onSuccess with text for manifest requests", async () => {
    const manifestText = "#EXTM3U\n#EXT-X-TARGETDURATION:10\n";
    const manifestData = new TextEncoder().encode(manifestText).buffer as ArrayBuffer;
    const manifestUrl = "https://cdn.example.com/stream.m3u8";
    const key = manifestUrl;

    await storage.write(key, manifestData);

    const handle = Promise.resolve({
      uri: manifestUrl,
      status: "cached" as const,
      metadata: makeMetadata(key, manifestUrl),
      fromCache: true,
    }) as DownloadHandle;
    handle.cancel = vi.fn();
    handle.setPriority = vi.fn();
    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(handle);

    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const callbacks = makeCallbacks();

    const context: HlsLoaderContext = {
      url: manifestUrl,
      responseType: "text",
      type: "manifest",
    };

    loader.load(context, DEFAULT_LOADER_CONFIG, callbacks);
    await new Promise((r) => setTimeout(r, 50));

    expect(callbacks.successCalls).toHaveLength(1);
    expect(typeof callbacks.successCalls[0].data).toBe("string");
    expect(callbacks.successCalls[0].data).toBe(manifestText);
  });

  it("calls onError when cache.get() rejects", async () => {
    const handle = Promise.reject(new Error("Network failure")) as DownloadHandle;
    handle.cancel = vi.fn();
    handle.setPriority = vi.fn();
    handle.catch(() => {}); // prevent unhandled rejection
    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(handle);

    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const callbacks = makeCallbacks();

    const context: HlsLoaderContext = {
      url: "https://cdn.example.com/fail.ts",
      responseType: "arraybuffer",
      type: "fragment",
    };

    loader.load(context, DEFAULT_LOADER_CONFIG, callbacks);
    await new Promise((r) => setTimeout(r, 50));

    expect(callbacks.errorCalls).toHaveLength(1);
    expect(callbacks.errorCalls[0].error.text).toContain("Network failure");
  });

  it("passes Range header for byte-range requests", async () => {
    const segmentData = new TextEncoder().encode("partial").buffer as ArrayBuffer;
    const url = "https://cdn.example.com/seg.ts";
    const key = url;

    await storage.write(key, segmentData);

    const handle = Promise.resolve({
      uri: url,
      status: "cached" as const,
      metadata: makeMetadata(key, url),
      fromCache: true,
    }) as DownloadHandle;
    handle.cancel = vi.fn();
    handle.setPriority = vi.fn();
    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(handle);

    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const callbacks = makeCallbacks();

    const context: HlsLoaderContext = {
      url,
      responseType: "arraybuffer",
      type: "fragment",
      rangeStart: 100,
      rangeEnd: 500,
    };

    loader.load(context, DEFAULT_LOADER_CONFIG, callbacks);
    await new Promise((r) => setTimeout(r, 50));

    const call = (cache.get as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[1].headers?.Range).toBe("bytes=100-500");
  });

  it("tags manifests and segments differently", async () => {
    const data = new TextEncoder().encode("data").buffer as ArrayBuffer;
    await storage.write("u", data);

    const makeHandle = () => {
      const h = Promise.resolve({
        uri: "u",
        status: "cached" as const,
        metadata: makeMetadata("u", "u"),
        fromCache: true,
      }) as DownloadHandle;
      h.cancel = vi.fn();
      h.setPriority = vi.fn();
      return h;
    };

    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(makeHandle());

    const Loader = createHlsCacheLoader({ cache });

    // Manifest request
    const l1 = new Loader();
    l1.load(
      { url: "u", responseType: "text", type: "manifest" },
      DEFAULT_LOADER_CONFIG,
      makeCallbacks(),
    );
    await new Promise((r) => setTimeout(r, 20));
    const manifestTags = (cache.get as ReturnType<typeof vi.fn>).mock.calls[0][1].tags;
    expect(manifestTags).toContain("hls-manifest");

    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(makeHandle());

    // Fragment request
    const l2 = new Loader();
    l2.load(
      { url: "u", responseType: "arraybuffer", type: "fragment" },
      DEFAULT_LOADER_CONFIG,
      makeCallbacks(),
    );
    await new Promise((r) => setTimeout(r, 20));
    const segTags = (cache.get as ReturnType<typeof vi.fn>).mock.calls[1][1].tags;
    expect(segTags).toContain("hls-segment");
  });

  it("abort prevents callbacks from firing", async () => {
    let resolve!: (val: CacheResult) => void;
    const handle = new Promise<CacheResult>((r) => { resolve = r; }) as DownloadHandle;
    handle.cancel = vi.fn();
    handle.setPriority = vi.fn();
    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(handle);

    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const callbacks = makeCallbacks();

    loader.load(
      { url: "https://cdn.example.com/seg.ts", responseType: "arraybuffer", type: "fragment" },
      DEFAULT_LOADER_CONFIG,
      callbacks,
    );

    loader.abort();

    // Now resolve — callback should be suppressed
    const data = new TextEncoder().encode("data").buffer as ArrayBuffer;
    await storage.write("https://cdn.example.com/seg.ts", data);
    resolve({
      uri: "u",
      status: "cached",
      metadata: makeMetadata("https://cdn.example.com/seg.ts", "u"),
      fromCache: true,
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(callbacks.successCalls).toHaveLength(0);
    expect(callbacks.errorCalls).toHaveLength(0);
  });

  it("populates stats with loaded bytes and timing", async () => {
    const data = new Uint8Array(1024).buffer as ArrayBuffer;
    const url = "https://cdn.example.com/seg.ts";
    await storage.write(url, data);

    const handle = Promise.resolve({
      uri: url,
      status: "cached" as const,
      metadata: makeMetadata(url, url),
      fromCache: true,
    }) as DownloadHandle;
    handle.cancel = vi.fn();
    handle.setPriority = vi.fn();
    (cache.get as ReturnType<typeof vi.fn>).mockReturnValue(handle);

    const Loader = createHlsCacheLoader({ cache });
    const loader = new Loader();
    const callbacks = makeCallbacks();

    loader.load(
      { url, responseType: "arraybuffer", type: "fragment" },
      DEFAULT_LOADER_CONFIG,
      callbacks,
    );
    await new Promise((r) => setTimeout(r, 50));

    const stats = callbacks.successCalls[0].stats;
    expect(stats.loaded).toBe(1024);
    expect(stats.total).toBe(1024);
    expect(stats.loading.start).toBeGreaterThan(0);
    expect(stats.loading.end).toBeGreaterThanOrEqual(stats.loading.start);
  });
});
