import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import type {
  StorageAdapter,
  DownloadToStorageInit,
  DownloadToStorageResult,
  MediaCachePlugin,
} from "../types.js";

const BODY = new TextEncoder().encode("native-direct-to-disk-bytes");
const URL_A = "https://cdn.test/a.bin";
// Unnamed cache → data is stored under the `mediacache` namespace; raw-store
// assertions target the namespaced key (the URL passed to get() is unchanged).
const NK = "mediacache::" + URL_A;

/**
 * Mock adapter that implements the optional `downloadToStorage` native
 * fetch-to-disk capability. Records whether the native path or the JS
 * `write()` path was exercised, and lets each test script the "server"
 * response (status / headers / body) the native downloader would persist.
 */
class MockNativeStorage implements StorageAdapter {
  store = new Map<string, ArrayBuffer>();
  writeCacheKeys: string[] = [];
  downloadCalls: Array<{ cacheKey: string; url: string; headers?: Record<string, string> }> = [];
  progressTicks: Array<{ received: number; total: number | null }> = [];

  /** Count of payload writes for a specific key (excludes index persistence). */
  writeCountFor(cacheKey: string): number {
    return this.writeCacheKeys.filter((k) => k === cacheKey).length;
  }

  // Scriptable "server" response for the native download.
  serverBody: Uint8Array = BODY;
  serverStatus = 200;
  serverHeaders: Record<string, string> = {};

  async read(cacheKey: string): Promise<ArrayBuffer | null> {
    return this.store.get(cacheKey) ?? null;
  }
  async write(cacheKey: string, data: ArrayBuffer): Promise<void> {
    this.writeCacheKeys.push(cacheKey);
    this.store.set(cacheKey, data);
  }
  async delete(cacheKey: string): Promise<void> {
    this.store.delete(cacheKey);
  }
  async move(srcKey: string, destKey: string): Promise<void> {
    const buf = this.store.get(srcKey);
    if (buf !== undefined) {
      this.store.set(destKey, buf);
      this.store.delete(srcKey);
    }
  }
  async exists(cacheKey: string): Promise<boolean> {
    return this.store.has(cacheKey);
  }
  async getSize(cacheKey: string): Promise<number | null> {
    const v = this.store.get(cacheKey);
    return v ? v.byteLength : null;
  }
  async listCacheKeys(): Promise<string[]> {
    return [...this.store.keys()];
  }
  async getTotalSize(): Promise<number> {
    let t = 0;
    for (const v of this.store.values()) t += v.byteLength;
    return t;
  }

  async downloadToStorage(
    cacheKey: string,
    url: string,
    init: DownloadToStorageInit,
  ): Promise<DownloadToStorageResult> {
    this.downloadCalls.push({ cacheKey, url, headers: init.headers });
    if (init.onProgress) {
      init.onProgress(this.serverBody.byteLength, this.serverBody.byteLength);
      this.progressTicks.push({
        received: this.serverBody.byteLength,
        total: this.serverBody.byteLength,
      });
    }
    // Emulate the native downloader writing WHATEVER the server returned
    // straight to disk (including error bodies on non-2xx).
    this.store.set(cacheKey, this.serverBody.slice().buffer);
    return {
      size: this.serverBody.byteLength,
      status: this.serverStatus,
      headers: this.serverHeaders,
    };
  }
}

describe("Native direct-to-disk download (downloadToStorage)", () => {
  let storage: MockNativeStorage;

  beforeEach(() => {
    storage = new MockNativeStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("takes the native path: downloadToStorage called, write() never called, body lazily readable", async () => {
    // No custom fetcher, no write-transform plugin → eligible.
    // Stub fetch to throw so any accidental JS-path fetch fails loudly.
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    const cache = new MediaCache({ storage });

    const result = await cache.get(URL_A);

    expect(storage.downloadCalls).toHaveLength(1);
    expect(storage.downloadCalls[0].url).toBe(URL_A);
    expect(storage.writeCountFor(URL_A)).toBe(0); // bytes never transited the JS heap via write()
    expect(result.status).toBe("downloaded");
    expect(result.metadata.size).toBe(BODY.byteLength);

    // Body only enters JS on explicit demand.
    const buf = await result.data();
    expect(new Uint8Array(buf)).toEqual(BODY);

    await cache.destroy();
  });

  it("forwards request headers and native byte-progress", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    const cache = new MediaCache({ storage });

    const progress: number[] = [];
    cache.on("downloadProgress", (e) =>
      progress.push((e as unknown as { bytesReceived: number }).bytesReceived),
    );
    await cache.get(URL_A, { headers: { Authorization: "Bearer xyz" } });

    expect(storage.downloadCalls[0].headers).toMatchObject({ Authorization: "Bearer xyz" });
    expect(progress).toContain(BODY.byteLength);

    await cache.destroy();
  });

  it("parses TTL + ETag from the returned headers (second get is a cache hit, no re-download)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    storage.serverHeaders = {
      "cache-control": "max-age=3600",
      etag: '"v1"',
      "content-type": "image/png",
    };
    const cache = new MediaCache({ storage });

    const first = await cache.get(URL_A);
    expect(first.metadata.contentType).toBe("image/png");

    const second = await cache.get(URL_A);
    expect(second.fromCache).toBe(true);
    expect(storage.downloadCalls).toHaveLength(1); // served from cache, not re-downloaded

    await cache.destroy();
  });

  it("non-2xx: deletes the partial/error file and rejects (no orphan in storage)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    storage.serverStatus = 404;
    storage.serverBody = new TextEncoder().encode("Not Found");
    const cache = new MediaCache({ storage });

    await expect(cache.get(URL_A)).rejects.toThrow();
    expect(storage.store.has(NK)).toBe(false); // cleaned up
    expect(storage.writeCountFor(NK)).toBe(0);

    await cache.destroy();
  });

  it("Content-Length mismatch: discards the staged file and rejects (live key untouched)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    storage.serverHeaders = { "content-length": String(BODY.byteLength + 999) };
    const cache = new MediaCache({ storage });

    await expect(cache.get(URL_A)).rejects.toThrow();
    expect(storage.store.has(NK)).toBe(false);
    expect(storage.store.has(`${NK}.part`)).toBe(false); // staging cleaned up

    await cache.destroy();
  });

  it("abort mid-download: discards the staging file (nothing comes back for it)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    // The native downloader writes what it got, then the transfer is aborted.
    // Only the status and length paths used to clean up after themselves, so a
    // cancel left a `.part` no metadata row points at and no sweep removes.
    storage.downloadToStorage = async (cacheKey: string) => {
      storage.store.set(cacheKey, BODY.slice().buffer);
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    };
    const cache = new MediaCache({ storage });

    await expect(cache.get(URL_A)).rejects.toThrow();
    expect(storage.store.has(`${NK}.part`)).toBe(false);
    expect(storage.store.has(NK)).toBe(false);

    await cache.destroy();
  });

  it("transport failure mid-download: discards the staging file", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    storage.downloadToStorage = async (cacheKey: string) => {
      storage.store.set(cacheKey, BODY.slice(0, 4).buffer);
      throw new Error("Connection reset by peer");
    };
    const cache = new MediaCache({ storage, retry: { transport: { enabled: false } } });

    await expect(cache.get(URL_A)).rejects.toThrow();
    expect(storage.store.has(`${NK}.part`)).toBe(false);

    await cache.destroy();
  });

  it("commits via move() - never write() - and the staging file is gone afterwards", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    const cache = new MediaCache({ storage });

    await cache.get(URL_A);

    expect(new Uint8Array(storage.store.get(NK)!)).toEqual(BODY);
    expect(storage.store.has(`${NK}.part`)).toBe(false); // staging committed, not orphaned
    expect(storage.writeCountFor(NK)).toBe(0); // committed via move, bytes never crossed the heap

    await cache.destroy();
  });

  it("signed-URL 403 on refetch leaves the previously cached file intact (re-resolves, no delete)", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    let sig = 0;
    const resolveSignedUrl = vi.fn(async (k: string) => ({ url: `${k}?sig=${++sig}` }));
    const cache = new MediaCache({ storage, resolveSignedUrl });

    // First fetch succeeds and caches the real bytes.
    await cache.get(URL_A);
    expect(new Uint8Array(storage.store.get(NK)!)).toEqual(BODY);
    const callsAfterFirst = resolveSignedUrl.mock.calls.length;

    // Signature "expires": the origin now returns a 403 + error body.
    storage.serverStatus = 403;
    storage.serverBody = new TextEncoder().encode("<Error>AccessDenied</Error>");

    // Force a network refetch (retry disabled so the signed-URL re-resolve
    // lane fires exactly once). Whether the strategy rejects or falls back to
    // cache, the invariant is the same: the cached file must NOT be deleted or
    // clobbered by the 403 body.
    await cache
      .get(URL_A, {
        strategy: "network-first",
        retry: { http: { enabled: false }, transport: { enabled: false } },
      })
      .catch(() => {});

    expect(storage.store.has(NK)).toBe(true);
    expect(new Uint8Array(storage.store.get(NK)!)).toEqual(BODY); // original bytes survive
    expect(storage.store.has(`${NK}.part`)).toBe(false); // staged 403 body discarded
    // A fresh signed URL was resolved in response to the 403.
    expect(resolveSignedUrl.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    await cache.destroy();
  });

  it("transient 500 on refetch leaves the previously cached file intact", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    const cache = new MediaCache({ storage });

    await cache.get(URL_A);
    expect(new Uint8Array(storage.store.get(NK)!)).toEqual(BODY);

    storage.serverStatus = 500;
    storage.serverBody = new TextEncoder().encode("Internal Server Error");

    await cache.get(URL_A, { strategy: "network-first" }).catch(() => {});

    expect(storage.store.has(NK)).toBe(true);
    expect(new Uint8Array(storage.store.get(NK)!)).toEqual(BODY);
    expect(storage.store.has(`${NK}.part`)).toBe(false);

    await cache.destroy();
  });

  it("falls back to the JS write path when a custom fetcher is configured", async () => {
    const body = new TextEncoder().encode("via-js-fetcher");
    const fetcher = vi.fn(async () =>
      new Response(body as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Length": String(body.byteLength) },
      }),
    );
    const cache = new MediaCache({ storage, request: fetcher });

    const result = await cache.get(URL_A);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(storage.downloadCalls).toHaveLength(0); // native path skipped
    expect(storage.writeCountFor(NK)).toBe(1);
    expect(result.metadata.size).toBe(body.byteLength);

    await cache.destroy();
  });

  it("falls back to the JS write path when a cacheWillWrite plugin is registered", async () => {
    const fetched = new TextEncoder().encode("plain");
    const transformed = new TextEncoder().encode("TRANSFORMED");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(fetched as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Length": String(fetched.byteLength) },
        }),
      ),
    );
    const plugin: MediaCachePlugin = {
      type: "rewriter",
      cacheWillWrite: async () => transformed.slice().buffer,
    };
    const cache = new MediaCache({ storage, plugins: [plugin] });

    await cache.get(URL_A);

    expect(storage.downloadCalls).toHaveLength(0); // native path skipped (bytes must enter JS)
    expect(storage.writeCountFor(NK)).toBe(1);
    const stored = new Uint8Array(storage.store.get(NK)!);
    expect(stored).toEqual(transformed);

    await cache.destroy();
  });

  it("network-only revalidation of an existing entry uses the JS path (no clobber-by-304 risk)", async () => {
    // First: native download caches with an ETag.
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("should not fetch"); }));
    storage.serverHeaders = { etag: '"v1"' };
    const cache = new MediaCache({ storage });
    await cache.get(URL_A);
    expect(storage.downloadCalls).toHaveLength(1);

    // Force revalidation with a conditional request: must NOT use the native
    // downloader (which would overwrite the cached file with a 304 body).
    const conditional = vi.fn(async (_url: string, init?: RequestInit) => {
      const h = init?.headers as Record<string, string> | undefined;
      expect(h?.["If-None-Match"]).toBe('"v1"');
      return new Response(null, { status: 304 });
    });
    vi.stubGlobal("fetch", conditional);
    // Recreate cache so the default fetcher binds the new stub, reusing storage.
    // Re-open semantics: dispose the prior instance before re-opening the same
    // logical cache (same name+storage).
    await cache.destroy();
    const cache2 = new MediaCache({ storage });
    const res = await cache2.get(URL_A, { strategy: "network-first" });

    expect(conditional).toHaveBeenCalledTimes(1);
    // Still exactly one native download total (revalidation went via JS).
    expect(storage.downloadCalls).toHaveLength(1);
    expect(new Uint8Array(await res.data())).toEqual(BODY);

    await cache2.destroy();
  });
});
