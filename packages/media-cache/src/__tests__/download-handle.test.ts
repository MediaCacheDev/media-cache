import { describe, it, expect, vi, beforeEach } from "vitest";
import { createDownloadHandle } from "../download-handle.js";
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
      decayScore: 1,
      lastDecayAt: Date.now(),
      pinned: false,
      evictionGranularity: "file",
      chunkIndex: null,
      chunkCount: null,
      parentKey: null,
    },
    data: () => Promise.resolve(buf),
    text: () => Promise.resolve(new TextDecoder().decode(buf)),
    json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(buf))),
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

    // Before the promise settles, no stamp is applied — version is null.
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

  it("sets idle status on AbortError (cancellation)", async () => {
    const abortError = new DOMException("cancelled", "AbortError");

    const handle = createDownloadHandle({
      promise: Promise.reject(abortError),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateSrc: null,
    });

    await handle.catch(() => {});

    expect(handle.loading).toBe(false);
    expect(handle.status).toBe("idle");
    expect(handle.error).toBeNull();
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
    // The stamp must change between stale and fresh — that's the whole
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
