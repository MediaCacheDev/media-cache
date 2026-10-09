// @vitest-environment node
/**
 * The class and the interface merge under one name, which means TypeScript
 * takes the interface's word for what the class has. A verb that disappeared
 * from the engine would still type check and only fail when someone called it,
 * so the shape is pinned here instead.
 */
import { describe, it, expect, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

/** Every own enumerable member a cache is expected to expose. */
const SURFACE = [
  "_config",
  "_fetcher",
  "_indexStorage",
  "_log",
  "_metricsSync",
  "_registerSignedUrlResolver",
  "_registerStream",
  "_registerVideoChunk",
  "_resolveSignedUrlForCacheKey",
  "_resolveStrategy",
  "_storage",
  "cancelAllDownloads",
  "cancelDownload",
  "clear",
  "clearFailure",
  "clearFailures",
  "composite",
  "delete",
  "deleteMany",
  "destroy",
  "flushIndex",
  "get",
  "getBufferedRanges",
  "getEntry",
  "getEntrySync",
  "getFailure",
  "getFailureSync",
  "getMetadataSync",
  "getQueueState",
  "getTotalSize",
  "has",
  "invalidate",
  "invalidateByTag",
  "invalidateMany",
  "isServiceWorkerControlled",
  "listAll",
  "listChunks",
  "markActive",
  "metrics",
  "on",
  "once",
  "pin",
  "prefetch",
  "prefetchStream",
  "put",
  "resetMetrics",
  "revalidate",
  "runProactiveSweep",
  "setVideoEvictionMode",
  "stats",
  "strategy",
  "stream",
  "sync",
  "unpin",
  "warmVideoSection",
] as const;

const open: MediaCache[] = [];
function make(): MediaCache {
  const cache = new MediaCache({ storage: new MemoryStorageAdapter() });
  open.push(cache);
  return cache;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.destroy()));
});

describe("MediaCache, the class", () => {
  it("exposes exactly the surface it declares", () => {
    expect(Object.keys(make()).sort()).toEqual([...SURFACE]);
  });

  it("keeps the streaming internals reachable but hidden", () => {
    // `Object.assign` would have dropped these; the constructor copies
    // descriptors so the adapters that read them still can, and a caller
    // enumerating a cache still does not see them.
    const cache = make() as unknown as Record<string, unknown>;
    for (const key of ["_emitter", "_metadata", "_eviction"]) {
      expect(key in cache).toBe(true);
      expect(Object.getOwnPropertyDescriptor(cache, key)?.enumerable).toBe(false);
    }
  });

  it("constructs the same thing both ways", () => {
    const viaNew = make();
    const viaCreate = MediaCache.create({ storage: new MemoryStorageAdapter() });
    open.push(viaCreate);

    expect(viaNew).toBeInstanceOf(MediaCache);
    expect(viaCreate).toBeInstanceOf(MediaCache);
    expect(Object.keys(viaCreate).sort()).toEqual(Object.keys(viaNew).sort());
  });

  it("gives each instance its own engine", async () => {
    const a = make();
    const b = make();

    await a.put("https://example.com/a.bin", new Uint8Array([1, 2, 3]));

    expect(await a.has("https://example.com/a.bin")).toBe(true);
    expect(await b.has("https://example.com/a.bin")).toBe(false);
  });
});
