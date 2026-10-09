/**
 * `cache.revalidate()` / `handle.revalidate()` - mirrors the C++
 * tests/test_revalidate.cpp. See docs/revalidate-design.md.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { revalidateUnsupportedReason } from "../revalidate.js";
import type { CacheEntry } from "../types.js";

const URL_A = "https://cdn.test/revalidate.dat";
const BODY_V1 = new TextEncoder().encode("body-version-1");
const BODY_V2 = new TextEncoder().encode("body-version-2-updated");

function ok(body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Length": String(body.byteLength),
      "Content-Type": "application/octet-stream",
      ...headers,
    },
  });
}

function requestHeaders(fetcher: ReturnType<typeof vi.fn>, callIndex: number) {
  return (fetcher.mock.calls[callIndex]?.[1]?.headers ?? {}) as Record<string, string>;
}

/** Serves `etag` until `change()`, then a new body under a new ETag; honours If-None-Match. */
function originWithEtag() {
  let version = 1;
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    const etag = `"v${version}"`;
    const sent = (init?.headers as Record<string, string> | undefined)?.["If-None-Match"];
    if (sent === etag) return new Response(null, { status: 304 });
    return ok(version === 1 ? BODY_V1 : BODY_V2, { ETag: etag });
  });
  return { fetcher, change: () => void version++ };
}

async function bytesOf(cache: MediaCache, cacheKey: string): Promise<string> {
  const media = await cache.get(URL_A, { cacheKey, strategy: "cache-only" });
  return new TextDecoder().decode(await media.data());
}

describe("cache.revalidate()", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  it("answers not-modified on a 304 and sends the stored validator", async () => {
    const { fetcher } = originWithEtag();
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A);
    const revalidated: string[] = [];
    cache.on("entryRevalidated", (e) => revalidated.push(e.cacheKey));

    const result = await cache.revalidate(URL_A);

    expect(result.status).toBe("not-modified");
    expect(requestHeaders(fetcher, 1)["If-None-Match"]).toBe('"v1"');
    expect(await bytesOf(cache, URL_A)).toBe("body-version-1");
    expect(revalidated).toEqual([URL_A]);
    cache.destroy();
  });

  it("answers updated on a 200 and replaces the bytes and validators", async () => {
    const { fetcher, change } = originWithEtag();
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A);
    change();
    const revalidated: string[] = [];
    cache.on("entryRevalidated", (e) => revalidated.push(e.cacheKey));

    const result = await cache.revalidate(URL_A);

    expect(result.status).toBe("updated");
    if (result.status !== "updated") return;
    expect(result.entry.etag).toBe('"v2"');
    expect(await bytesOf(cache, URL_A)).toBe("body-version-2-updated");
    expect(revalidated).toEqual([URL_A]);
    cache.destroy();
  });

  it("keeps what the entry carries beyond its validators", async () => {
    const { fetcher, change } = originWithEtag();
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A, { tags: ["poster"], pinned: true, filename: "poster.bin" });
    change();

    const result = await cache.revalidate(URL_A);

    expect(result.status).toBe("updated");
    const entry = await cache.getEntry(URL_A);
    expect(entry?.tags).toEqual(["poster"]);
    expect(entry?.pinned).toBe(true);
    expect(entry?.filename).toBe("poster.bin");
    cache.destroy();
  });

  it("downloads again without validators when forced", async () => {
    const { fetcher } = originWithEtag();
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A);

    const result = await cache.revalidate(URL_A, { force: true });

    expect(result.status).toBe("updated");
    expect(requestHeaders(fetcher, 1)["If-None-Match"]).toBeUndefined();
    cache.destroy();
  });

  it("downloads again when the entry has no validators", async () => {
    const fetcher = vi.fn(async () => ok(BODY_V1));
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A);

    const result = await cache.revalidate(URL_A);

    expect(result.status).toBe("updated");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(requestHeaders(fetcher, 1)["If-Modified-Since"]).toBeUndefined();
    cache.destroy();
  });

  it("goes to the network for a cache-only entry", async () => {
    const { fetcher, change } = originWithEtag();
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A, { strategy: "cache-first" });
    const entry = await cache.getEntry(URL_A);
    entry!.strategy = "cache-only";
    change();

    const result = await cache.revalidate(URL_A);

    expect(result.status).toBe("updated");
    expect(fetcher).toHaveBeenCalledTimes(2);
    cache.destroy();
  });

  it("fails with ENTRY_NOT_FOUND for an unknown key, without a request", async () => {
    const fetcher = vi.fn(async () => ok(BODY_V1));
    const cache = new MediaCache({ storage, request: fetcher });

    const result = await cache.revalidate("https://cdn.test/never-cached");

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.errorCode).toBe("ENTRY_NOT_FOUND");
    expect(fetcher).not.toHaveBeenCalled();
    cache.destroy();
  });

  it("fails with NO_SOURCE_URL for an entry put without a URL", async () => {
    const fetcher = vi.fn(async () => ok(BODY_V1));
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.put(null, BODY_V1.buffer as ArrayBuffer, { cacheKey: "local-only" });

    const result = await cache.revalidate("local-only");

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.errorCode).toBe("NO_SOURCE_URL");
    expect(fetcher).not.toHaveBeenCalled();
    cache.destroy();
  });

  it("keeps the cached copy when the origin fails", async () => {
    let failing = false;
    const fetcher = vi.fn(async () =>
      failing ? new Response("boom", { status: 500 }) : ok(BODY_V1, { ETag: '"v1"' }),
    );
    const cache = new MediaCache({ storage, request: fetcher, retry: { http: { maxRetries: 0 } } });
    await cache.get(URL_A);
    failing = true;

    const result = await cache.revalidate(URL_A);

    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.errorCode).toBe("HTTP_ERROR");
    expect(await bytesOf(cache, URL_A)).toBe("body-version-1");
    cache.destroy();
  });

  it("joins a download already in flight for the key", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetcher = vi.fn(async () => {
      await gate;
      return ok(BODY_V1, { ETag: '"v1"' });
    });
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.put(URL_A, BODY_V1.buffer as ArrayBuffer);

    const first = cache.revalidate(URL_A, { force: true });
    const second = cache.revalidate(URL_A, { force: true });
    await new Promise((r) => setTimeout(r, 0));
    release();

    expect((await first).status).toBe("updated");
    expect((await second).status).toBe("updated");
    expect(fetcher).toHaveBeenCalledTimes(1);
    cache.destroy();
  });

  it("answers unsupported for an incomplete entry, without a request", async () => {
    const fetcher = vi.fn(async () => ok(BODY_V1));
    const cache = new MediaCache({ storage, request: fetcher });
    await cache.get(URL_A);
    const entry = await cache.getEntry(URL_A);
    entry!.complete = false;

    const result = await cache.revalidate(URL_A);

    expect(result).toEqual({ status: "unsupported", cacheKey: URL_A, reason: "partial" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    cache.destroy();
  });
});

describe("revalidateUnsupportedReason", () => {
  const whole = { complete: true } as CacheEntry;

  it("supports a complete whole file", () => {
    expect(revalidateUnsupportedReason(whole)).toBeNull();
  });

  it("names members, video, composites and partial entries", () => {
    expect(revalidateUnsupportedReason({ ...whole, parentCacheKey: "p" })).toBe("member");
    expect(revalidateUnsupportedReason({ ...whole, chunkIndex: 0 })).toBe("member");
    expect(revalidateUnsupportedReason({ ...whole, chunkType: "progressive" })).toBe("video");
    expect(revalidateUnsupportedReason({ ...whole, videoStorageMode: "chunk" })).toBe("video");
    expect(revalidateUnsupportedReason({ ...whole, chunkType: "hls" })).toBe("composite");
    expect(
      revalidateUnsupportedReason({
        ...whole,
        chunks: { "0-9": { offset: 0, length: 10, lastAccessedAt: 0, accessCount: 0, createdAt: 0 } },
      }),
    ).toBe("composite");
    expect(revalidateUnsupportedReason({ ...whole, complete: false })).toBe("partial");
  });

  it("does not treat a missing chunk index as a member", () => {
    expect(revalidateUnsupportedReason({ ...whole, chunkIndex: -1 })).toBeNull();
  });
});

describe("handle.revalidate()", () => {
  it("moves the handle onto the new bytes after an update", async () => {
    const { fetcher, change } = originWithEtag();
    const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    const handle = cache.get(URL_A);
    await handle;
    const versionBefore = handle.version;
    change();

    const result = await handle.revalidate();

    expect(result.status).toBe("updated");
    expect(handle.status).toBe("revalidated");
    expect(handle.version).not.toBe(versionBefore);
    cache.destroy();
  });

  it("returns to its settled status when nothing changed", async () => {
    const { fetcher } = originWithEtag();
    const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    const handle = cache.get(URL_A);
    await handle;
    const statusBefore = handle.status;

    const result = await handle.revalidate();

    expect(result.status).toBe("not-modified");
    expect(handle.status).toBe(statusBefore);
    cache.destroy();
  });
});

describe("soft invalidation in bulk", () => {
  it("marks keys stale without dropping them", async () => {
    const fetcher = vi.fn(async (url: string) => ok(new TextEncoder().encode(url)));
    const cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher });
    await cache.get("https://cdn.test/a", { tags: ["t"] });
    await cache.get("https://cdn.test/b");

    expect(await cache.invalidateByTag("t", { mode: "soft" })).toBe(1);
    expect(await cache.invalidateMany(["https://cdn.test/b", "missing"], { mode: "soft" })).toBe(1);

    expect((await cache.getEntry("https://cdn.test/a"))?.stale).toBe(true);
    expect((await cache.getEntry("https://cdn.test/b"))?.stale).toBe(true);
    expect(await cache.has("https://cdn.test/a")).toBe(true);
    cache.destroy();
  });
});
