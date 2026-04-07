import { describe, it, expect, vi, beforeEach } from "vitest";
import { createDownloadHandle } from "../download-handle.js";
import type { CacheResult, HandleState, StorageAdapter } from "../types.js";

function makeCacheResult(overrides: Partial<CacheResult> = {}): CacheResult {
  return {
    status: "downloaded",
    fromCache: false,
    uri: "https://cdn.example.com/hero.jpg",
    data: new ArrayBuffer(10),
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
      integrity: null,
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
    ...overrides,
  };
}

describe("createDownloadHandle", () => {
  // ─── Initial state ────────────────────────────────────────────

  it("starts with loading=true, status=downloading, uri=null when no immediateUri", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
    });

    expect(handle.loading).toBe(true);
    expect(handle.status).toBe("downloading");
    expect(handle.uri).toBeNull();
    expect(handle.error).toBeNull();
    expect(handle.result).toBeNull();
  });

  it("starts with uri set when immediateUri provided (SW mode)", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: "https://cdn.example.com/hero.jpg",
    });

    expect(handle.uri).toBe("https://cdn.example.com/hero.jpg");
    expect(handle.loading).toBe(true);
    expect(handle.status).toBe("downloading");
  });

  // ─── Resolution ───────────────────────────────────────────────

  it("resolves to cached state after promise settles", async () => {
    const result = makeCacheResult();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: "https://cdn.example.com/hero.jpg",
    });

    const settled = await handle;

    expect(settled).toBe(result);
    expect(handle.loading).toBe(false);
    expect(handle.status).toBe("cached");
    expect(handle.result).toBe(result);
    expect(handle.error).toBeNull();
    expect(handle.uri).toBe("https://cdn.example.com/hero.jpg");
  });

  it("is thenable and awaitable", async () => {
    const result = makeCacheResult();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
    });

    const fromThen = await new Promise<CacheResult>((resolve) => {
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
      immediateUri: null,
    });

    const caught = await handle.catch((e) => e);
    expect(caught).toBe(error);
  });

  it("supports .finally()", async () => {
    const finallyCb = vi.fn();
    const result = makeCacheResult();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
    });

    await handle.finally(finallyCb);
    expect(finallyCb).toHaveBeenCalledOnce();
  });

  // ─── onChange notifications ────────────────────────────────────

  it("notifies onChange listeners on resolution", async () => {
    const result = makeCacheResult();
    const states: HandleState[] = [];

    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: "https://cdn.example.com/hero.jpg",
    });

    handle.onChange((state) => states.push({ ...state }));
    await handle;

    expect(states.length).toBeGreaterThanOrEqual(1);
    const last = states[states.length - 1];
    expect(last.loading).toBe(false);
    expect(last.status).toBe("cached");
    expect(last.uri).toBe("https://cdn.example.com/hero.jpg");
    expect(last.result).toBe(result);
  });

  it("unsubscribe stops notifications", async () => {
    let { promise, resolve } = makeDeferred<CacheResult>();
    const listener = vi.fn();

    const handle = createDownloadHandle({
      promise,
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
    });

    const unsub = handle.onChange(listener);
    unsub();

    resolve!(makeCacheResult());
    await handle;

    expect(listener).not.toHaveBeenCalled();
  });

  it("multiple listeners all receive notifications", async () => {
    const result = makeCacheResult();
    const l1 = vi.fn();
    const l2 = vi.fn();

    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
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
      immediateUri: null,
    });

    handle.onChange((s) => states.push({ ...s }));
    await handle.catch(() => {});

    expect(handle.loading).toBe(false);
    expect(handle.status).toBe("error");
    expect(handle.error).toBe(error);
    expect(handle.result).toBeNull();
  });

  it("wraps non-Error rejection in Error", async () => {
    const handle = createDownloadHandle({
      promise: Promise.reject("string error"),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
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
      immediateUri: null,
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
      immediateUri: null,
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
      immediateUri: null,
    });

    handle.setPriority("high");
    expect(setPriority).toHaveBeenCalledWith("high");
  });

  // ─── Non-SW blob URL creation ─────────────────────────────────

  it("creates a blob URL when no immediateUri and storage provided", async () => {
    const fileData = new ArrayBuffer(8);
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn().mockResolvedValue(fileData),
    };

    const blobUrl = "blob:http://localhost/fake-uuid";
    const createObjectURL = vi.fn().mockReturnValue(blobUrl);
    vi.stubGlobal("URL", { ...URL, createObjectURL });
    vi.stubGlobal("Blob", globalThis.Blob);

    const result = makeCacheResult();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
      storage: mockStorage as StorageAdapter,
    });

    await handle;

    expect(mockStorage.read).toHaveBeenCalledWith("hero.jpg");
    expect(createObjectURL).toHaveBeenCalled();
    expect(handle.uri).toBe(blobUrl);

    vi.unstubAllGlobals();
  });

  it("falls back to result.uri when storage read fails", async () => {
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn().mockRejectedValue(new Error("read failed")),
    };

    const result = makeCacheResult({ uri: "https://cdn.example.com/fallback.jpg" });
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
      storage: mockStorage as StorageAdapter,
    });

    await handle;

    expect(handle.uri).toBe("https://cdn.example.com/fallback.jpg");
  });

  it("skips blob creation when immediateUri is set (SW mode)", async () => {
    const mockStorage: Pick<StorageAdapter, "read"> = {
      read: vi.fn(),
    };

    const result = makeCacheResult();
    const handle = createDownloadHandle({
      promise: Promise.resolve(result),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: "https://cdn.example.com/hero.jpg",
      storage: mockStorage as StorageAdapter,
    });

    await handle;

    expect(mockStorage.read).not.toHaveBeenCalled();
    expect(handle.uri).toBe("https://cdn.example.com/hero.jpg");
  });

  // ─── Symbol.toStringTag ───────────────────────────────────────

  it("has DownloadHandle as toStringTag", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
    });

    expect(handle[Symbol.toStringTag]).toBe("DownloadHandle");
  });

  it("is instanceof Promise (not just thenable)", () => {
    const handle = createDownloadHandle({
      promise: new Promise(() => {}),
      cancel: vi.fn(),
      setPriority: vi.fn(),
      immediateUri: null,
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
