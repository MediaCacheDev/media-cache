/**
 * The mapping the RN and Capacitor bindings both use. What matters here is the
 * fields that used to go missing: each binding hand-wrote this and they filled
 * different subsets, so these tests pin the whole shape rather than sampling
 * it. See docs/js-facade-entry-mapping.md.
 */
import { describe, it, expect } from "vitest";
import { toFacadeEntry, toRequestDefaults, entryCachedBytes } from "../facade-entry.js";
import type { CacheEntry } from "../types.js";

function entry(over: Partial<CacheEntry> = {}): CacheEntry {
  return {
    cacheKey: "https://cdn.test/a.bin",
    url: "https://cdn.test/a.bin",
    filename: "a.bin",
    size: 100,
    contentType: "application/octet-stream",
    etag: null,
    lastModified: null,
    createdAt: 1000,
    lastAccessedAt: 2000,
    expiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: 100,
    totalBytes: 100,
    complete: true,
    stale: false,
    swrExpiresAt: null,
    signedUrlExpiresAt: null,
    score: 0,
    accessCount: 0,
    pinned: false,
    ...over,
  };
}

describe("entryCachedBytes", () => {
  it("prefers the progress counter", () => {
    expect(entryCachedBytes({ bytesReceived: 40, size: 100 })).toBe(40);
  });

  it("falls back to size for an entry written in one piece", () => {
    // Reporting 0 here made a fully cached entry look empty, which is what the
    // Capacitor shim did for every `get()` result.
    expect(entryCachedBytes({ size: 100 })).toBe(100);
  });

  it("survives a missing or partial entry", () => {
    expect(entryCachedBytes(undefined)).toBe(0);
    expect(entryCachedBytes(null)).toBe(0);
    expect(entryCachedBytes({})).toBe(0);
  });
});

describe("toRequestDefaults", () => {
  it("regroups the flat persisted fields into the envelope", () => {
    const rd = toRequestDefaults(
      entry({
        strategy: "network-first",
        priority: "high",
        credentials: "include",
        naming: "uuid",
        version: "v7",
        headers: { "x-a": "1" },
        ignoreServerHeaders: true,
        includeQueryString: false,
        retry: { transport: { maxRetries: 3 } },
      }),
    );
    expect(rd).toEqual({
      refetchable: true,
      strategy: "network-first",
      priority: "high",
      credentials: "include",
      naming: "uuid",
      version: "v7",
      headers: { "x-a": "1" },
      ignoreServerHeaders: true,
      includeQueryString: false,
      retry: { transport: { maxRetries: 3 } },
    });
  });

  it("omits unset fields rather than sending nulls", () => {
    expect(toRequestDefaults(entry())).toEqual({
      refetchable: true,
      strategy: "cache-first",
    });
  });

  it("derives refetchable from the stored URL", () => {
    // A URL-less put() cannot be refetched, and that is the only thing
    // distinguishing it at read time.
    expect(toRequestDefaults(entry({ url: "" })).refetchable).toBe(false);
    expect(toRequestDefaults(entry()).refetchable).toBe(true);
  });

  it("keeps false apart from unset for the booleans", () => {
    const rd = toRequestDefaults(
      entry({ ignoreServerHeaders: false, includeQueryString: false }),
    );
    expect(rd.ignoreServerHeaders).toBe(false);
    expect(rd.includeQueryString).toBe(false);
  });

  it("copies headers and retry instead of aliasing the entry", () => {
    const e = entry({ headers: { "x-a": "1" }, retry: { transport: { maxRetries: 2 } } });
    const rd = toRequestDefaults(e);
    rd.headers!["x-a"] = "mutated";
    rd.retry!.transport!.maxRetries = 99;
    expect(e.headers["x-a"]).toBe("1");
    expect(e.retry!.transport!.maxRetries).toBe(2);
  });
});

describe("toFacadeEntry", () => {
  it("renames the byte fields to the facades' vocabulary", () => {
    const f = toFacadeEntry(entry({ bytesReceived: 40, totalBytes: 200 }));
    expect(f.cachedBytes).toBe(40);
    expect(f.totalSize).toBe(200);
  });

  it("reports a never-expiring entry as 0, not null", () => {
    expect(toFacadeEntry(entry({ expiresAt: null })).expiresAt).toBe(0);
    expect(toFacadeEntry(entry({ expiresAt: 5000 })).expiresAt).toBe(5000);
  });

  it("carries tags top-level, as a copy", () => {
    const e = entry({ tags: ["hero", "above-fold"] });
    const f = toFacadeEntry(e);
    expect(f.tags).toEqual(["hero", "above-fold"]);
    f.tags.push("mutated");
    expect(e.tags).toEqual(["hero", "above-fold"]);
  });

  it("reports no tags as an empty array", () => {
    expect(toFacadeEntry(entry()).tags).toEqual([]);
  });

  it("carries the fields the RN binding used to drop", () => {
    const f = toFacadeEntry(
      entry({
        filename: "hero.jpg",
        chunkIndex: 3,
        videoEvictionMode: "chunk",
        tags: ["v"],
        version: "v2",
      }),
    );
    expect(f.filename).toBe("hero.jpg");
    expect(f.chunkIndex).toBe(3);
    expect(f.videoEvictionMode).toBe("chunk");
    expect(f.tags).toEqual(["v"]);
    expect(f.requestDefaults.version).toBe("v2");
  });

  it("counts cached chunks off the packed chunk table", () => {
    const f = toFacadeEntry(
      entry({
        chunks: {
          "0-99": { offset: 0, length: 100, lastAccessedAt: 1, accessCount: 1, createdAt: 1 },
          "100-199": { offset: 100, length: 100, lastAccessedAt: 1, accessCount: 1, createdAt: 1 },
        },
      }),
    );
    expect(f.cachedChunkCount).toBe(2);
    // The table knows what arrived, not what to expect, so the native cores'
    // `chunkCount` has no answer here.
    expect(f.chunkCount).toBeUndefined();
  });

  it("leaves chunk fields undefined for an ordinary entry", () => {
    const f = toFacadeEntry(entry());
    expect(f.cachedChunkCount).toBeUndefined();
    expect(f.chunkIndex).toBeUndefined();
  });
});
