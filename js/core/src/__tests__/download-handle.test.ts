// @vitest-environment jsdom
//
// Blob URLs are a web behaviour, so the handle's blob lifecycle has to be
// exercised in a web environment. These tests used to pass under Node only
// because Node happens to have `URL.createObjectURL` - the same coincidence
// that let `src` be wrong off the web for so long.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createDownloadHandle } from "../download-handle.js";
import { CacheEventEmitter } from "../event-emitter.js";
import type { CachedMedia, HandleState, StorageAdapter } from "../types.js";

function makeCacheEntry(overrides: Partial<CachedMedia> = {}): CachedMedia {
  const buf = new ArrayBuffer(10);
  return {
    status: "downloaded",
    fromCache: false,
    src: "https://cdn.example.com/hero.jpg",
    metadata: {
      key: "hero.jpg",
      url: "https://cdn.example.com/hero.jpg",
      filename: "hero.jpg",
      size: 10,
      contentType: "image/jpeg",
      etag: null,
      lastModified: null,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
      expiresAt: null,
      ttl: null,
      strategy: "cache-first",
      tags: [],
      version: null,
      storedHash: null,
      headers: {},
      bytesReceived: 10,
      totalBytes: 10,
      complete: true,
      stale: false,
      signedUrlExpiresAt: null,
      swrExpiresAt: null,
      score: 1,
      accessCount: 0,
      pinned: false,
    },
    data: () => Promise.resolve(buf),
    text: () => Promise.resolve(new TextDecoder().decode(buf)),
    json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(buf))),
    objectUrl: () => Promise.resolve(URL.createObjectURL(new Blob([buf]))),
    ...overrides,
  };
}

describe("createDownloadHandle", () => {
  // ─── Initial state ────────────────────────────────────────────

  it("starts with loading=true, status=downloading, src=null when no immediateSrc", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    expect(handle.loading).toBe(true);
    expect(handle.status).toBe("downloading");
    expect(handle.src).toBeNull();
    expect(handle.version).toBeNull();
    expect(handle.error).toBeNull();
    expect(handle.entry).toBeNull();
  });

  it("starts with src set when immediateSrc provided (SW mode)", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
    });

    expect(handle.src).toBe("https://cdn.example.com/hero.jpg");
    expect(handle.loading).toBe(true);
    expect(handle.status).toBe("downloading");
  });

  // ─── Resolution ───────────────────────────────────────────────

  it("resolves to cached state after promise settles", async () => {
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
    });

    const settled = await handle;

    expect(settled).toBe(result);
    expect(handle.loading).toBe(false);
    expect(handle.status).toBe("cached");
    expect(handle.entry).toBe(result);
    expect(handle.error).toBeNull();
    // Stage 3: state.src is stamped with `#v=<version>` so `<img>` decode
    // caches re-decode after revalidation. The canonical un-stamped URL is
    // still on `handle.entry.src`.
    expect(handle.src).toMatch(/^https:\/\/cdn\.example\.com\/hero\.jpg#v=/);
    expect(handle.entry!.src).toBe("https://cdn.example.com/hero.jpg");
    // version derives from metadata: no etag/version → falls back to size:lastAccessedAt
    expect(handle.version).toBe(`${result.metadata.size}:${result.metadata.lastAccessedAt}`);
    // The fragment value matches the version field exactly (URL-encoded).
    expect(handle.src).toBe(`https://cdn.example.com/hero.jpg#v=${encodeURIComponent(handle.version!)}`);
  });

  it("derives version from metadata.etag when present (highest priority)", async () => {
    const result = makeCacheEntry({
      metadata: {
        ...makeCacheEntry().metadata,
        etag: 'W/"abc123"',
        version: "ignored-because-etag-wins",
      },
    });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle;
    expect(handle.version).toBe('W/"abc123"');
  });

  it("derives version from metadata.version when no etag", async () => {
    const result = makeCacheEntry({
      metadata: { ...makeCacheEntry().metadata, etag: null, version: "v42" },
    });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle;
    expect(handle.version).toBe("v42");
  });

  it("state.src carries `#v=<version>` once resolved (always-on stamping)", async () => {
    const result = makeCacheEntry({
      metadata: { ...makeCacheEntry().metadata, etag: '"abc"' },
    });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
    });

    // Before the promise settles, no stamp is applied - version is null.
    expect(handle.src).toBe("https://cdn.example.com/hero.jpg");

    await handle;

    // After resolution, the consumer-visible src is stamped …
    expect(handle.src).toBe('https://cdn.example.com/hero.jpg#v=' + encodeURIComponent('"abc"'));
    // … but the awaited result keeps the canonical un-stamped URL.
    expect(handle.entry!.src).toBe("https://cdn.example.com/hero.jpg");
  });

  it("stamp replaces any pre-existing fragment on the src", async () => {
    // Some source URLs already carry a fragment (e.g. media-fragment URIs
    // like #t=10,20). Our stamp must take precedence so the bust is
    // authoritative.
    const result = makeCacheEntry({
      src: "https://cdn.example.com/clip.mp4#t=10,20",
      metadata: { ...makeCacheEntry().metadata, etag: '"v1"' },
    });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle;
    expect(handle.src).toBe('https://cdn.example.com/clip.mp4#v=' + encodeURIComponent('"v1"'));
  });

  it("version flips on SWR revalidation when bytes change", async () => {
    const stale = makeCacheEntry({
      status: "cached",
      fromCache: true,
      src: "stale-key",
      metadata: { ...makeCacheEntry().metadata, etag: '"old"', size: 10 },
    });
    const fresh = makeCacheEntry({
      status: "downloaded",
      fromCache: false,
      src: "fresh-key",
      metadata: { ...makeCacheEntry().metadata, etag: '"new"', size: 20 },
    });

    const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
    const handle = createDownloadHandle({
      promise: Promise.resolve(stale),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      revalidation: { promise: revalPromise },
    });

    await handle;
    expect(handle.version).toBe('"old"');

    resolveReval(fresh);
    await new Promise((r) => setTimeout(r, 50));

    expect(handle.version).toBe('"new"');
    expect(handle.status).toBe("revalidated");
  });

  it("is thenable and awaitable", async () => {
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    const fromThen = await new Promise<CachedMedia>((resolve) => {
      handle.then(resolve);
    });

    expect(fromThen).toBe(result);
  });

  it("supports .catch()", async () => {
    const error = new Error("network fail");
    const handle = createDownloadHandle({
      promise: Promise.reject(error),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    const caught = await handle.catch((e) => e);
    expect(caught).toBe(error);
  });

  it("supports .finally()", async () => {
    const finallyCb = vi.fn();
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle.finally(finallyCb);
    expect(finallyCb).toHaveBeenCalledOnce();
  });

  // ─── onChange notifications ────────────────────────────────────

  it("notifies onChange listeners on resolution", async () => {
    const result = makeCacheEntry();
    const states: HandleState[] = [];

    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
    });

    handle.onChange((state) => states.push({ ...state }));
    await handle;

    expect(states.length).toBeGreaterThanOrEqual(1);
    const last = states[states.length - 1];
    expect(last.loading).toBe(false);
    expect(last.status).toBe("cached");
    expect(last.src).toMatch(/^https:\/\/cdn\.example\.com\/hero\.jpg#v=/);
    expect(last.entry).toBe(result);
  });

  it("unsubscribe stops notifications", async () => {
    let { promise, resolve } = makeDeferred<CachedMedia>();
    const listener = vi.fn();

    const handle = createDownloadHandle({
      promise,
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    const unsub = handle.onChange(listener);
    unsub();

    resolve!(makeCacheEntry());
    await handle;

    expect(listener).not.toHaveBeenCalled();
  });

  it("multiple listeners all receive notifications", async () => {
    const result = makeCacheEntry();
    const l1 = vi.fn();
    const l2 = vi.fn();

    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    handle.onChange(l1);
    handle.onChange(l2);
    await handle;

    expect(l1).toHaveBeenCalled();
    expect(l2).toHaveBeenCalled();
  });

  // ─── Error handling ───────────────────────────────────────────

  it("sets error state on promise rejection", async () => {
    const error = new Error("download failed");
    const states: HandleState[] = [];

    const handle = createDownloadHandle({
      promise: Promise.reject(error),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    handle.onChange((s) => states.push({ ...s }));
    await handle.catch(() => {});

    expect(handle.loading).toBe(false);
    expect(handle.status).toBe("error");
    expect(handle.error).toBe(error);
    expect(handle.entry).toBeNull();
  });

  it("wraps non-Error rejection in Error", async () => {
    const handle = createDownloadHandle({
      promise: Promise.reject("string error"),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle.catch(() => {});

    expect(handle.error).toBeInstanceOf(Error);
    expect(handle.error!.message).toBe("string error");
  });

  // An aborted request was withdrawn, which is neither a failure (`error`) nor
  // an absence of one (`idle`) - a consumer showing a spinner, a placeholder and
  // an error message needs to tell the three apart.
  it("reports cancelled, not idle, on AbortError", async () => {
    const abortError = new DOMException("cancelled", "AbortError");

    const handle = createDownloadHandle({
      promise: Promise.reject(abortError),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle.catch(() => {});

    expect(handle.loading).toBe(false);
    expect(handle.status).toBe("cancelled");
    expect(handle.error).toBeNull();
  });

  // React Native's engines have no `DOMException`, so anything that reaches for
  // that global while handling a rejection throws a ReferenceError *instead of*
  // the failure it was inspecting - every download error on the platform then
  // arrives as "Property 'DOMException' doesn't exist".
  describe("on a runtime with no DOMException", () => {
    const platformDOMException = globalThis.DOMException;

    beforeEach(() => {
      // @ts-expect-error - emulating Hermes/JSC, where the global is absent.
      delete globalThis.DOMException;
    });

    afterEach(() => {
      globalThis.DOMException = platformDOMException;
    });

    it("reports cancelled on an AbortError that is a plain Error", async () => {
      const abortError = Object.assign(new Error("cancelled"), { name: "AbortError" });

      const handle = createDownloadHandle({
        promise: Promise.reject(abortError),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
      });

      await handle.catch(() => {});

      expect(handle.status).toBe("cancelled");
      expect(handle.error).toBeNull();
    });

    it("surfaces the real failure rather than a missing-global error", async () => {
      const failure = new Error("Download interrupted.");

      const handle = createDownloadHandle({
        promise: Promise.reject(failure),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
      });

      await expect(handle).rejects.toThrow("Download interrupted.");
      expect(handle.status).toBe("error");
      expect(handle.error).toBe(failure);
    });
  });

  // ─── cancel / setPriority delegation ──────────────────────────

  it("delegates cancel to init.cancel", () => {
    const cancel = vi.fn();
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel,
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    handle.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  });

  // The point of doing this locally: several `get()` calls for one key share a
  // transfer, so one caller cancelling usually does not stop it, and no
  // `downloadCancelled` event is coming. A handle that waited for the bus would
  // sit at `downloading` forever in the case only it knows about.
  it("reports cancelled immediately, without waiting for the download", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });
    const seen: string[] = [];
    handle.onChange((s) => seen.push(s.status));

    handle.cancel();

    expect(handle.status).toBe("cancelled");
    expect(handle.loading).toBe(false);
    expect(seen).toContain("cancelled");
  });

  // The other callers' download completing is not this caller's request coming
  // back to life.
  it("stays cancelled when the shared download later succeeds", async () => {
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.test/a.jpg",
    });

    handle.cancel();
    // Awaiting still yields the bytes - they are cached, and hiding them would
    // help nobody. It is the live state that keeps the caller's decision.
    await expect(handle).resolves.toBe(result);

    expect(handle.status).toBe("cancelled");
    expect(handle.loading).toBe(false);
    expect(handle.error).toBeNull();
  });

  it("does not rewrite the status of a handle that already resolved", async () => {
    const handle = createDownloadHandle({
      promise: Promise.resolve(makeCacheEntry()),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.test/a.jpg",
    });
    await handle;
    expect(handle.status).toBe("cached");

    handle.cancel();

    expect(handle.status).toBe("cached");
  });

  it("delegates setPriority to init.setPriority", () => {
    const setPriority = vi.fn();
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority,
      immediateSrc: null,
    });

    handle.setPriority("high");
    expect(setPriority).toHaveBeenCalledWith("high");
  });

  // ─── Non-SW blob URL creation ─────────────────────────────────

  it("creates a blob URL when no immediateSrc and storage provided", async () => {
    const fileData = new ArrayBuffer(8);
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn().mockResolvedValue(fileData),
    };

    const blobUrl = "blob:http://localhost/fake-uuid";
    const createObjectURL = vi.fn().mockReturnValue(blobUrl);
    vi.stubGlobal("URL", { ...URL, createObjectURL });
    vi.stubGlobal("Blob", globalThis.Blob);

    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      storage: mockStorage as StorageAdapter,
    });

    await handle;

    expect(mockStorage.read).toHaveBeenCalledWith("hero.jpg");
    expect(createObjectURL).toHaveBeenCalled();
    // Stamped: `blob:.../fake-uuid#v=<size>:<lastAccessedAt>`
    expect(handle.src).toMatch(/^blob:http:\/\/localhost\/fake-uuid#v=/);

    vi.unstubAllGlobals();
  });

  // ─── The awaited value carries the resolved src, not the placeholder ──
  //
  // `buildResult` sets `src` to the cache key on web as a placeholder, and the
  // handle upgrades it. That upgrade used to reach `state.src` only, so
  // `await cache.get(url)` resolved an object whose `src` was a cache key -
  // loadable by accident when the key equalled the URL, and a dead `<video>`
  // when it did not.

  it("resolves the awaited media with the blob URL, not the cache-key placeholder", async () => {
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn().mockResolvedValue(new ArrayBuffer(8)),
    };
    const blobUrl = "blob:http://localhost/awaited-uuid";
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn().mockReturnValue(blobUrl) });
    vi.stubGlobal("Blob", globalThis.Blob);

    // A custom cache key, which is when the placeholder stops being loadable.
    const result = makeCacheEntry({ src: "v-dl" });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      storage: mockStorage as StorageAdapter,
    });

    const settled = await handle;

    expect(settled.src).toBe(blobUrl);
    // Un-stamped on the media object, stamped on the live state.
    expect(handle.src).toMatch(/^blob:http:\/\/localhost\/awaited-uuid#v=/);
    expect(handle.entry!.src).toBe(blobUrl);
    // The shared original is untouched: K coalesced callers await one
    // `CachedMedia` while each handle owns a different blob URL.
    expect(result.src).toBe("v-dl");
    // Still the same body - a copy of the object, not a different entry.
    expect(settled.metadata).toBe(result.metadata);
    expect(settled.data).toBe(result.data);

    vi.unstubAllGlobals();
  });

  it("leaves the awaited src alone when nothing better resolved", async () => {
    // `resolveSrc` answers "" off the web with memory storage. That is right
    // for the live state and strictly worse than what the result already
    // carries - a network-only result's origin URL, or a plugin-authored src.
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn().mockResolvedValue(null),
    };

    const result = makeCacheEntry({ src: "https://cdn.example.com/network-only.bin" });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      storage: mockStorage as StorageAdapter,
    });

    const settled = await handle;

    expect(settled).toBe(result);
    expect(settled.src).toBe("https://cdn.example.com/network-only.bin");
  });

  it("falls back to result.src when storage read fails", async () => {
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn().mockRejectedValue(new Error("read failed")),
    };

    const result = makeCacheEntry({ src: "https://cdn.example.com/fallback.jpg" });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      storage: mockStorage as StorageAdapter,
    });

    await handle;

    expect(handle.src).toMatch(/^https:\/\/cdn\.example\.com\/fallback\.jpg#v=/);
  });

  it("skips blob creation when immediateSrc is set (SW mode)", async () => {
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn(),
    };

    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
      storage: mockStorage as StorageAdapter,
    });

    await handle;

    expect(mockStorage.read).not.toHaveBeenCalled();
    expect(handle.src).toMatch(/^https:\/\/cdn\.example\.com\/hero\.jpg#v=/);
  });

  // ─── release() - blob URL revocation ──────────────────────────

  describe("release()", () => {
    function stubBlobUrls(urls: string[], opts?: { revokeThrows?: boolean }) {
      let i = 0;
      const createObjectURL = vi.fn(() => urls[Math.min(i++, urls.length - 1)]);
      const revokeObjectURL = opts?.revokeThrows
        ? vi.fn(() => { throw new Error("not implemented"); })
        : vi.fn();
      vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
      return { createObjectURL, revokeObjectURL };
    }

    function makeStorage(): StorageAdapter {
      return { read: vi.fn().mockResolvedValue(new ArrayBuffer(8)) } as unknown as StorageAdapter;
    }

    it("revokes the blob URL created on resolution", async () => {
      const { revokeObjectURL } = stubBlobUrls(["blob:http://localhost/u1"]);
      const handle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry()),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        storage: makeStorage(),
      });
      await handle;
      expect(handle.src).toMatch(/^blob:http:\/\/localhost\/u1#v=/);

      handle.release();
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:http://localhost/u1");
      vi.unstubAllGlobals();
    });

    it("is idempotent - second call is a no-op", async () => {
      const { revokeObjectURL } = stubBlobUrls(["blob:http://localhost/u1"]);
      const handle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry()),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        storage: makeStorage(),
      });
      await handle;

      handle.release();
      handle.release();
      expect(revokeObjectURL).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });

    it("never revokes non-blob src (SW mode / cache-key fallback)", async () => {
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", { ...URL, revokeObjectURL });

      // SW mode: immediateSrc is the original URL, no storage read.
      const swHandle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry()),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: "https://cdn.example.com/hero.jpg",
      });
      await swHandle;
      swHandle.release();

      // Cache-key fallback: no storage → src stays result.src (the key).
      const keyHandle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry({ src: "hero.jpg" })),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
      });
      await keyHandle;
      keyHandle.release();

      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("survives a throwing URL.revokeObjectURL (React Native stub)", async () => {
      stubBlobUrls(["blob:http://localhost/u1"], { revokeThrows: true });
      const handle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry()),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        storage: makeStorage(),
      });
      await handle;

      expect(() => handle.release()).not.toThrow();
      vi.unstubAllGlobals();
    });

    it("revokes a blob created after release (late resolution)", async () => {
      const { revokeObjectURL } = stubBlobUrls(["blob:http://localhost/late"]);
      const { promise, resolve } = makeDeferred<CachedMedia>();
      const handle = createDownloadHandle({
        promise,
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        storage: makeStorage(),
      });

      // Unmount-style teardown before the download resolves.
      handle.release();
      expect(revokeObjectURL).not.toHaveBeenCalled();

      resolve(makeCacheEntry());
      await handle;

      expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/late");
      vi.unstubAllGlobals();
    });

    it("SWR swap revokes the previous blob and keeps the fresh one until release", async () => {
      const { revokeObjectURL } = stubBlobUrls([
        "blob:http://localhost/stale",
        "blob:http://localhost/fresh",
      ]);
      const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
      const handle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry({ status: "cached", fromCache: true })),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        storage: makeStorage(),
        revalidation: { promise: revalPromise },
      });
      await handle;
      expect(handle.src).toMatch(/^blob:http:\/\/localhost\/stale#v=/);

      resolveReval(makeCacheEntry({ metadata: { ...makeCacheEntry().metadata, etag: '"new"' } }));
      await new Promise((r) => setTimeout(r, 50));

      expect(handle.src).toMatch(/^blob:http:\/\/localhost\/fresh#v=/);
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:http://localhost/stale");

      handle.release();
      expect(revokeObjectURL).toHaveBeenCalledTimes(2);
      expect(revokeObjectURL).toHaveBeenLastCalledWith("blob:http://localhost/fresh");
      vi.unstubAllGlobals();
    });

    it("revalidation blob landing after release is revoked immediately", async () => {
      const { revokeObjectURL } = stubBlobUrls([
        "blob:http://localhost/stale",
        "blob:http://localhost/fresh",
      ]);
      const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
      const handle = createDownloadHandle({
        promise: Promise.resolve(makeCacheEntry({ status: "cached", fromCache: true })),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        storage: makeStorage(),
        revalidation: { promise: revalPromise },
      });
      await handle;
      const srcBeforeRelease = handle.src;

      // Unmount while revalidation is still in flight.
      handle.release();
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:http://localhost/stale");

      resolveReval(makeCacheEntry({ metadata: { ...makeCacheEntry().metadata, etag: '"new"' } }));
      await new Promise((r) => setTimeout(r, 50));

      // Fresh blob revoked on arrival; released handle's state is not updated.
      expect(revokeObjectURL).toHaveBeenCalledTimes(2);
      expect(revokeObjectURL).toHaveBeenLastCalledWith("blob:http://localhost/fresh");
      expect(handle.src).toBe(srcBeforeRelease);
      vi.unstubAllGlobals();
    });
  });

  // ─── Reactive SWR (revalidation) ────────────────────────────────

  it("SWR handle: onChange fires 'revalidating' then 'revalidated' on 200", async () => {
    const staleResult = makeCacheEntry({ status: "cached", fromCache: true, src: "stale-key" });
    const freshResult = makeCacheEntry({
      status: "downloaded",
      fromCache: false,
      src: "fresh-key",
      metadata: { ...staleResult.metadata, size: 42 },
    });

    const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
    const revalidation = { promise: revalPromise };

    const states: HandleState[] = [];
    const handle = createDownloadHandle({
      promise: Promise.resolve(staleResult),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      revalidation,
    });

    handle.onChange((s) => states.push({ ...s }));

    await handle;

    // After await: "cached" and "revalidating" have both fired
    // (monitorRevalidation runs synchronously until its first await)
    const statusesSoFar = states.map((s) => s.status);
    expect(statusesSoFar).toContain("cached");
    expect(statusesSoFar).toContain("revalidating");

    // Now the revalidation completes with new data
    resolveReval(freshResult);
    await new Promise((r) => setTimeout(r, 50));

    const statuses = states.map((s) => s.status);
    expect(statuses).toContain("revalidated");

    const revalidatedState = states.find((s) => s.status === "revalidated");
    expect(revalidatedState).toBeDefined();
    expect(revalidatedState!.entry).toBe(freshResult);
    expect(handle.status).toBe("revalidated");
  });

  it("SWR handle: onChange does NOT fire 'revalidated' on 304", async () => {
    const staleResult = makeCacheEntry({ status: "cached", fromCache: true, src: "stale-key" });
    const sameResult = makeCacheEntry({ status: "revalidated", fromCache: true, src: "stale-key" });

    const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
    const revalidation = { promise: revalPromise };

    const states: HandleState[] = [];
    const handle = createDownloadHandle({
      promise: Promise.resolve(staleResult),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
      revalidation,
    });

    handle.onChange((s) => states.push({ ...s }));
    await handle;

    // Revalidation returns 304 (same data)
    resolveReval(sameResult);
    await new Promise((r) => setTimeout(r, 50));

    // Should go revalidating → cached, never "revalidated"
    const statuses = states.map((s) => s.status);
    expect(statuses).not.toContain("revalidated");
    expect(handle.status).toBe("cached");
  });

  it("SWR handle: revalidation failure stays on cached state silently", async () => {
    const staleResult = makeCacheEntry({ status: "cached", fromCache: true, src: "stale-key" });

    const { promise: revalPromise, reject: rejectReval } = makeDeferred<CachedMedia | null>();
    const revalidation = { promise: revalPromise };

    const states: HandleState[] = [];
    const handle = createDownloadHandle({
      promise: Promise.resolve(staleResult),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
      revalidation,
    });

    handle.onChange((s) => states.push({ ...s }));
    await handle;

    // Revalidation fails
    rejectReval(new Error("network error"));
    await new Promise((r) => setTimeout(r, 50));

    // Should not crash and should not show "revalidated"
    const statuses = states.map((s) => s.status);
    expect(statuses).not.toContain("revalidated");
    expect(handle.error).toBeNull();
  });

  it("SWR handle: vanilla JS pattern works (stale → fresh)", async () => {
    const baseMeta = makeCacheEntry().metadata;
    const staleResult = makeCacheEntry({
      status: "cached",
      fromCache: true,
      src: "stale-key",
      metadata: { ...baseMeta, etag: '"stale"' },
    });
    const freshResult = makeCacheEntry({
      status: "downloaded",
      fromCache: false,
      src: "fresh-key",
      metadata: { ...baseMeta, etag: '"fresh"' },
    });

    const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
    const revalidation = { promise: revalPromise };

    const handle = createDownloadHandle({
      promise: Promise.resolve(staleResult),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      revalidation,
    });

    await handle;
    const initialSrc = handle.src;
    expect(initialSrc).toMatch(/^stale-key#v=/);

    const srcs: (string | null)[] = [];
    handle.onChange(({ src, status }) => {
      if (status === "revalidated") srcs.push(src);
    });

    resolveReval(freshResult);
    await new Promise((r) => setTimeout(r, 50));

    expect(srcs.length).toBe(1);
    expect(srcs[0]).toMatch(/^fresh-key#v=/);
    // The stamp must change between stale and fresh - that's the whole
    // point of Stage 3, busting `<img>` decode caches on revalidation.
    expect(srcs[0]).not.toBe(initialSrc);
    expect(handle.status).toBe("revalidated");
  });

  it("SWR handle: no revalidation ref means no reactive updates", async () => {
    const result = makeCacheEntry({ status: "cached", fromCache: true });
    const states: HandleState[] = [];

    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
    });

    handle.onChange((s) => states.push({ ...s }));
    await handle;
    await new Promise((r) => setTimeout(r, 50));

    const statuses = states.map((s) => s.status);
    expect(statuses).not.toContain("revalidating");
    expect(statuses).not.toContain("revalidated");
    expect(handle.status).toBe("cached");
  });

  // ─── bind() ─────────────────────────────────────────────────────

  it("bind() sets target.src immediately when URI is available", async () => {
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/hero.jpg",
    });

    const img = { src: "" };
    handle.bind(img);

    expect(img.src).toBe("https://cdn.example.com/hero.jpg");
  });

  it("bind() updates target.src on state change", async () => {
    const result = makeCacheEntry({ src: "resolved-key" });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    const img = { src: "" };
    handle.bind(img);

    await handle;
    expect(img.src).toMatch(/^resolved-key#v=/);
  });

  it("bind() uses custom attribute name", async () => {
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/file.zip",
    });

    const anchor = { href: "" };
    handle.bind(anchor, "href");

    expect(anchor.href).toBe("https://cdn.example.com/file.zip");
  });

  it("bind() auto-updates on SWR revalidation", async () => {
    const baseMeta = makeCacheEntry().metadata;
    const staleResult = makeCacheEntry({
      status: "cached", fromCache: true, src: "stale-key",
      metadata: { ...baseMeta, etag: '"stale"' },
    });
    const freshResult = makeCacheEntry({
      status: "downloaded", fromCache: false, src: "fresh-key",
      metadata: { ...baseMeta, etag: '"fresh"' },
    });

    const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
    const revalidation = { promise: revalPromise };

    const handle = createDownloadHandle({
      promise: Promise.resolve(staleResult),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      revalidation,
    });

    const video = { src: "" };
    handle.bind(video);

    await handle;
    expect(video.src).toMatch(/^stale-key#v=/);
    const staleSrc = video.src;

    resolveReval(freshResult);
    await new Promise((r) => setTimeout(r, 50));

    expect(video.src).toMatch(/^fresh-key#v=/);
    expect(video.src).not.toBe(staleSrc);
  });

  it("bind() unbind stops further updates", async () => {
    const baseMeta = makeCacheEntry().metadata;
    const staleResult = makeCacheEntry({
      status: "cached", fromCache: true, src: "stale-key",
      metadata: { ...baseMeta, etag: '"stale"' },
    });
    const freshResult = makeCacheEntry({
      status: "downloaded", fromCache: false, src: "fresh-key",
      metadata: { ...baseMeta, etag: '"fresh"' },
    });

    const { promise: revalPromise, resolve: resolveReval } = makeDeferred<CachedMedia | null>();
    const revalidation = { promise: revalPromise };

    const handle = createDownloadHandle({
      promise: Promise.resolve(staleResult),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
      revalidation,
    });

    const audio = { src: "" };
    const unbind = handle.bind(audio);

    await handle;
    expect(audio.src).toMatch(/^stale-key#v=/);
    const staleSrc = audio.src;

    unbind();

    resolveReval(freshResult);
    await new Promise((r) => setTimeout(r, 50));

    // unbind() means audio.src should be unchanged after revalidation.
    expect(audio.src).toBe(staleSrc);
  });

  it("bind() works with arbitrary object property", async () => {
    const result = makeCacheEntry();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: "https://cdn.example.com/bg.png",
    });

    const myState = { backgroundUrl: "" };
    handle.bind(myState, "backgroundUrl");

    expect(myState.backgroundUrl).toBe("https://cdn.example.com/bg.png");
  });

  // ─── Symbol.toStringTag ───────────────────────────────────────

  it("has DownloadHandle as toStringTag", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    expect(handle[Symbol.toStringTag]).toBe("DownloadHandle");
  });

  it("is instanceof Promise (not just thenable)", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    expect(handle).toBeInstanceOf(Promise);
  });

  // ─── handle.on / once / key ───────────────────────────────────

  describe("per-handle event subscriptions", () => {
    it("exposes the cache key supplied at construction", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "hero.jpg",
        emitter,
      });
      expect(handle.key).toBe("hero.jpg");
    });

    it("on() routes events scoped to the handle's key only", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "a.mp4",
        emitter,
      });

      const fn = vi.fn();
      handle.on("downloadProgress", fn);

      emitter.emit({ type: "downloadProgress", timestamp: 1, key: "a.mp4", bytesReceived: 10, totalBytes: 100, percent: 0.1 });
      emitter.emit({ type: "downloadProgress", timestamp: 1, key: "b.mp4", bytesReceived: 10, totalBytes: 100, percent: 0.1 });

      expect(fn).toHaveBeenCalledOnce();
      expect(fn).toHaveBeenCalledWith(expect.objectContaining({ key: "a.mp4" }));
    });

    it("on() returned unsubscribe removes the listener", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "a.mp4",
        emitter,
      });
      const fn = vi.fn();
      const off = handle.on("downloadProgress", fn);
      off();
      emitter.emit({ type: "downloadProgress", timestamp: 1, key: "a.mp4" } as any);
      expect(fn).not.toHaveBeenCalled();
    });

    it("auto-disposes per-handle listeners when the promise resolves", async () => {
      const emitter = new CacheEventEmitter();
      const result = makeCacheEntry();
      const handle = createDownloadHandle({
        promise: Promise.resolve(result),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: "https://cdn.example.com/hero.jpg",
        key: "hero.jpg",
        emitter,
      });

      const fn = vi.fn();
      handle.on("downloadProgress", fn);
      await handle;

      // Allow the disposal microtask chain to run.
      await new Promise((r) => setTimeout(r, 0));

      emitter.emit({ type: "downloadProgress", timestamp: 1, key: "hero.jpg" } as any);
      expect(fn).not.toHaveBeenCalled();
      expect(emitter.listenerCount("downloadProgress", "hero.jpg")).toBe(0);
    });

    it("auto-disposes per-handle listeners when the promise rejects", async () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: Promise.reject(new Error("boom")),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "x",
        emitter,
      });
      handle.on("downloadProgress", vi.fn());
      await handle.catch(() => {});

      expect(emitter.listenerCount("downloadProgress", "x")).toBe(0);
    });

    it("on() is a no-op (returns inert unsubscribe) when no emitter is provided", () => {
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
      });
      const fn = vi.fn();
      const off = handle.on("downloadProgress", fn);
      expect(typeof off).toBe("function");
      off();
    });

    it("once() resolves with a matching event for this handle's key", async () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "a.mp4",
        emitter,
      });

      const promise = handle.once("downloadCompleted");
      emitter.emit({ type: "downloadCompleted", timestamp: 1, key: "b.mp4", size: 1, latencyMs: 1 } as any);
      emitter.emit({ type: "downloadCompleted", timestamp: 1, key: "a.mp4", size: 2, latencyMs: 2 } as any);

      const ev = await promise;
      expect(ev).toMatchObject({ key: "a.mp4", size: 2 });
    });
  });

  // ─── Throttling on handle.on() ────────────────────────────────

  describe("throttling", () => {
    it("delivers all events when no throttle options are passed", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "k",
        emitter,
      });
      const fn = vi.fn();
      handle.on("downloadProgress", fn);
      for (let i = 0; i < 5; i++) {
        emitter.emit({ type: "downloadProgress", timestamp: 1, key: "k", bytesReceived: i, totalBytes: 10, percent: i / 10 } as any);
      }
      expect(fn).toHaveBeenCalledTimes(5);
    });

    it("`every` rate-limits time-adjacent emits but always lets the leading event through", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "k",
        emitter,
      });
      const fn = vi.fn();
      handle.on("downloadProgress", fn, { everyMs: 9999, leading: true, trailing: false });
      // Burst of 5 emits in the same tick - only the leading one should get through.
      for (let i = 0; i < 5; i++) {
        emitter.emit({ type: "downloadProgress", timestamp: 1, key: "k", bytesReceived: i, totalBytes: 10, percent: i / 10 } as any);
      }
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it("`deltaPercent` lets bigger jumps through even when `everyMs` blocks", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "k",
        emitter,
      });
      const fn = vi.fn();
      // Effectively block on time, but deliver every 50% jump.
      handle.on("downloadProgress", fn, { everyMs: 9999, deltaPercent: 50, leading: true });
      // 0% (leading) → 0.1 (skipped) → 0.6 (≥50% jump, allowed) → 0.7 (skipped) → 1.0 (terminal-like, but still progress so skipped)
      const pcts = [0, 0.1, 0.6, 0.7, 1.0];
      for (const pct of pcts) {
        emitter.emit({ type: "downloadProgress", timestamp: 1, key: "k", bytesReceived: pct * 100, totalBytes: 100, percent: pct } as any);
      }
      // Leading + the 0.6 jump.
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it("terminal events bypass throttling when trailing=true (default)", () => {
      const emitter = new CacheEventEmitter();
      const handle = createDownloadHandle({
        promise: new Promise(() => {}),
        cancel: vi.fn(),
        setPriority: vi.fn(),
        immediateSrc: null,
        key: "k",
        emitter,
      });
      const fn = vi.fn();
      handle.on("downloadCompleted", fn, { everyMs: 9999 });
      emitter.emit({ type: "downloadCompleted", timestamp: 1, key: "k", size: 1, latencyMs: 1 } as any);
      expect(fn).toHaveBeenCalledOnce();
    });
  });
});

// ─── Helpers ──────────────────────────────────────────────────────

function makeDeferred<T>() {
  let resolve: ((value: T) => void) | null = null;
  let reject: ((reason: unknown) => void) | null = null;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve: resolve!, reject: reject! };
}
