// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import React from "react";
import { useCachedMedia } from "../use-cached-media.js";
import { StoreProvider } from "../context.js";
import type { CacheStore, CacheSnapshot, StoreEntry, DownloadState, InMemoryBody } from "../../state-store.js";
import { createBackendCacheStore } from "../backend-store.js";
import type { MediaCache } from "../backend.js";
import { fakeHandle } from "./handle-test-utils.js";
import { unmockedMediaCache } from "./mock-media-cache.js";

// ─── Helpers ───────────────────────────────────────────────

function makeStoreEntry(overrides: Partial<StoreEntry> = {}): StoreEntry {
  return {
    cacheKey: "", url: "", filename: "", size: 0, contentType: null,
    etag: null, lastModified: null, createdAt: 0, lastAccessedAt: 0,
    expiresAt: null, swrExpiresAt: null, ttl: null, strategy: "cache-first", tags: [],
    version: null, storedHash: null, headers: {},
    bytesReceived: 0, totalBytes: null, complete: false, stale: false,
    signedUrlExpiresAt: null, score: 0, accessCount: 0, pinned: false,
    src: null, error: null,
    ...overrides,
  };
}

function makeDownload(overrides: Partial<DownloadState> = {}): DownloadState {
  return {
    url: "",
    cacheKey: "",
    status: "downloading",
    bytesReceived: 0,
    totalBytes: null,
    percent: null,
    startedAt: Date.now(),
    ...overrides,
  };
}

function createMockStore(): CacheStore & {
  _setEntries(e: Record<string, StoreEntry>): void;
  _setDownload(cacheKey: string, dl: DownloadState | null): void;
  _notify(): void;
} {
  const listeners = new Set<() => void>();
  const keyedListeners = new Map<string, Set<() => void>>();
  let currentEntries: Record<string, StoreEntry> = {};
  const downloadsByKey = new Map<string, DownloadState>();

  const snapshot = (): CacheSnapshot => ({
    metrics: {
      totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
      totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
      bandwidthSaved: 0, bandwidthSavedPercent: 0,
      avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
      totalErrors: 0, totalRetries: 0, failedDownloads: 0,
      activeDownloads: 0, queuedDownloads: 0, completedDownloads: 0,
      suppressedRequests: 0, activeFailures: 0,
    },
    queue: { active: 0, queued: 0, byPriority: { high: 0, normal: 0, low: 0, background: 0 } },
    downloads: Object.fromEntries(downloadsByKey),
    entries: currentEntries,
    activeCount: 0,
    lastEvent: null,
  });

  return {
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    subscribeCacheKey: vi.fn((cacheKey: string, listener: () => void) => {
      let bucket = keyedListeners.get(cacheKey);
      if (!bucket) {
        bucket = new Set();
        keyedListeners.set(cacheKey, bucket);
      }
      bucket.add(listener);
      return () => {
        const b = keyedListeners.get(cacheKey);
        if (!b) return;
        b.delete(listener);
        if (b.size === 0) keyedListeners.delete(cacheKey);
      };
    }),
    getSnapshot: vi.fn(snapshot),
    getDownload: vi.fn((cacheKey: string) => downloadsByKey.get(cacheKey) ?? null),
    getLastEventType: vi.fn(() => null),
    resolve: vi.fn(),
    destroy: vi.fn(),

    _setEntries(e: Record<string, StoreEntry>) {
      currentEntries = e;
    },
    _setDownload(cacheKey: string, dl: DownloadState | null) {
      if (dl) downloadsByKey.set(cacheKey, dl);
      else downloadsByKey.delete(cacheKey);
    },
    _notify() {
      for (const l of listeners) l();
      for (const bucket of keyedListeners.values()) {
        for (const l of bucket) l();
      }
    },
  };
}

// ─── Tests ─────────────────────────────────────────────────

describe("useCachedMedia", () => {
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
  });

  /**
   * Wrap children with a `<StoreProvider value={store}>` so the
   * hook resolves the mock store from context. Each test recreates
   * `store` in `beforeEach`, so we read it lazily through a
   * closure.
   */
  const wrapper = (props: { children: React.ReactNode }): React.ReactElement =>
    React.createElement(StoreProvider, { value: store }, props.children);

  it("returns null src/version with idle status when url is null", () => {
    const { result } = renderHook(() => useCachedMedia(null), { wrapper });

    expect(result.current.src).toBeNull();
    expect(result.current.version).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.status).toBe("idle");
    expect(result.current.error).toBeNull();
    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("returns loading=true while a resolve is in flight (no entry yet)", () => {
    const { result } = renderHook(() => useCachedMedia("https://cdn/loading.jpg"), { wrapper });

    expect(result.current.src).toBeNull();
    expect(result.current.version).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(result.current.status).toBe("downloading");
    expect(store.resolve).toHaveBeenCalledWith(
      "https://cdn/loading.jpg",
      undefined,
    );
  });

  it("derives status from (entry, downloads[key]) across the lifecycle", () => {
    const url = "https://cdn/s.jpg";

    // Pending download → downloading
    store._setDownload(url, makeDownload({ url, cacheKey: url, status: "pending" }));
    const { result, rerender } = renderHook(() => useCachedMedia(url), { wrapper });
    expect(result.current.status).toBe("downloading");

    // Active download with progress → downloading
    act(() => {
      store._setDownload(url, makeDownload({ url, cacheKey: url, status: "downloading", percent: 0.5 }));
      store._notify();
    });
    rerender();
    expect(result.current.status).toBe("downloading");

    // Cached + src set → cached
    act(() => {
      store._setDownload(url, null);
      store._setEntries({
        [url]: makeStoreEntry({
          cacheKey: url,
          src: "file:///cache/s.bin",
          etag: "v1",
          complete: true,
        }),
      });
      store._notify();
    });
    rerender();
    expect(result.current.status).toBe("cached");

    // Failed download → error
    act(() => {
      store._setDownload(url, makeDownload({ url, cacheKey: url, status: "failed" }));
      store._setEntries({
        [url]: makeStoreEntry({ cacheKey: url, error: "boom" }),
      });
      store._notify();
    });
    rerender();
    expect(result.current.status).toBe("error");
  });

  it("stamps URI with #v=<etag> when entry has etag", () => {
    store._setEntries({
      "https://cdn/etag.jpg": makeStoreEntry({
        cacheKey: "https://cdn/etag.jpg",
        src: "file:///cache/abc.bin",
        etag: "swr-v1",
        size: 1234,
        complete: true,
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/etag.jpg"), { wrapper });

    expect(result.current.src).toBe("file:///cache/abc.bin#v=swr-v1");
    expect(result.current.version).toBe("swr-v1");
    expect(result.current.loading).toBe(false);
  });

  it("falls back to entry.version when no etag", () => {
    store._setEntries({
      "https://cdn/v.jpg": makeStoreEntry({
        cacheKey: "https://cdn/v.jpg",
        src: "file:///cache/v.bin",
        etag: null,
        version: "plugin-stamp-7",
        size: 999,
        complete: true,
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/v.jpg"), { wrapper });

    expect(result.current.src).toBe("file:///cache/v.bin#v=plugin-stamp-7");
    expect(result.current.version).toBe("plugin-stamp-7");
  });

  it("falls back to size:lastAccessedAt when neither etag nor version present", () => {
    store._setEntries({
      "https://cdn/fb.jpg": makeStoreEntry({
        cacheKey: "https://cdn/fb.jpg",
        src: "file:///cache/fb.bin",
        etag: null,
        version: null,
        size: 4096,
        lastAccessedAt: 1700000000000,
        complete: true,
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/fb.jpg"), { wrapper });

    expect(result.current.version).toBe("4096:1700000000000");
    expect(result.current.src).toBe(
      "file:///cache/fb.bin#v=4096%3A1700000000000",
    );
  });

  it("re-stamps src with new version when entry's etag flips (SWR revalidation)", () => {
    store._setEntries({
      "https://cdn/swr.jpg": makeStoreEntry({
        cacheKey: "https://cdn/swr.jpg",
        src: "file:///cache/swr.bin",
        etag: "swr-v1",
        size: 1024,
        complete: true,
      }),
    });

    const { result, rerender } = renderHook(() => useCachedMedia("https://cdn/swr.jpg"), { wrapper });

    expect(result.current.src).toBe("file:///cache/swr.bin#v=swr-v1");
    expect(result.current.version).toBe("swr-v1");

    act(() => {
      store._setEntries({
        "https://cdn/swr.jpg": makeStoreEntry({
          cacheKey: "https://cdn/swr.jpg",
          src: "file:///cache/swr.bin",
          etag: "swr-v2",
          size: 2048,
          complete: true,
        }),
      });
      store._notify();
    });

    rerender();

    expect(result.current.src).toBe("file:///cache/swr.bin#v=swr-v2");
    expect(result.current.version).toBe("swr-v2");
  });

  it("strips and replaces any pre-existing fragment on the entry uri", () => {
    store._setEntries({
      "https://cdn/frag.jpg": makeStoreEntry({
        cacheKey: "https://cdn/frag.jpg",
        src: "file:///cache/frag.bin#stale-v=ignored",
        etag: "real-v",
        complete: true,
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/frag.jpg"), { wrapper });

    expect(result.current.src).toBe("file:///cache/frag.bin#v=real-v");
  });

  it("returns raw src when the entry has a uri but no derivable version", () => {
    store._setEntries({
      "https://cdn/blank.jpg": makeStoreEntry({
        cacheKey: "https://cdn/blank.jpg",
        src: "file:///cache/blank.bin",
        etag: null,
        version: null,
        size: 0,
        lastAccessedAt: 0,
        complete: true,
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/blank.jpg"), { wrapper });

    expect(result.current.src).toBe("file:///cache/blank.bin");
    expect(result.current.version).toBeNull();
  });

  it("surfaces error from the underlying entry", () => {
    store._setEntries({
      "https://cdn/err.jpg": makeStoreEntry({
        cacheKey: "https://cdn/err.jpg",
        error: "network down",
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/err.jpg"), { wrapper });

    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.error?.message).toBe("network down");
    expect(result.current.src).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.status).toBe("error");
  });

  it("entry is null until on-disk bytes are available, then a CachedMedia with body methods", () => {
    const url = "https://cdn/x.jpg";
    store._setDownload(url, makeDownload({ url, cacheKey: url, status: "downloading", percent: 0.3 }));
    const { result, rerender } = renderHook(() => useCachedMedia(url), { wrapper });
    expect(result.current.entry).toBeNull();

    act(() => {
      store._setDownload(url, null);
      store._setEntries({
        [url]: makeStoreEntry({
          cacheKey: url,
          src: "file:///cache/x.bin",
          etag: "v1",
          size: 42,
          complete: true,
        }),
      });
      store._notify();
    });
    rerender();

    const entry = result.current.entry;
    expect(entry).not.toBeNull();
    expect(entry?.src).toBe("file:///cache/x.bin#v=v1");
    expect(entry?.fromCache).toBe(true);
    expect(entry?.status).toBe("cached");
    expect(entry?.metadata.etag).toBe("v1");
    expect(entry?.metadata.size).toBe(42);
    expect(typeof entry?.data).toBe("function");
    expect(typeof entry?.text).toBe("function");
    expect(typeof entry?.json).toBe("function");
  });

  it("a network-only row reads the body the store holds, not its src", async () => {
    const url = "https://cdn/live.json";
    const body: InMemoryBody = {
      data: async () => new ArrayBuffer(4),
      text: async () => "live",
      json: async <T,>() => ({ live: true }) as T,
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const heldStore = { ...store, inMemoryBody: vi.fn((cacheKey: string) => (cacheKey === url ? body : null)) };
    heldStore._setEntries({
      [url]: makeStoreEntry({ cacheKey: url, src: "blob:live?offset=0&size=4", size: 4, complete: true }),
    });
    const heldWrapper = (props: { children: React.ReactNode }): React.ReactElement =>
      React.createElement(StoreProvider, { value: heldStore }, props.children);

    const { result } = renderHook(() => useCachedMedia(url), { wrapper: heldWrapper });

    const entry = result.current.entry;
    expect(entry?.fromCache).toBe(false);
    await expect(entry?.text()).resolves.toBe("live");
    await expect(entry?.json()).resolves.toEqual({ live: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(store.resolve).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("a network-only row with an empty src still exposes its body", async () => {
    const url = "https://cdn/live.bin";
    const body: InMemoryBody = {
      data: async () => new ArrayBuffer(4),
      text: async () => "",
      json: async <T,>() => null as T,
    };
    const heldStore = { ...store, inMemoryBody: vi.fn(() => body) };
    heldStore._setEntries({ [url]: makeStoreEntry({ cacheKey: url, src: "", size: 4, complete: true }) });
    const heldWrapper = (props: { children: React.ReactNode }): React.ReactElement =>
      React.createElement(StoreProvider, { value: heldStore }, props.children);

    const { result } = renderHook(() => useCachedMedia(url), { wrapper: heldWrapper });

    expect(result.current.src).toBe("");
    expect(result.current.status).toBe("cached");
    await expect(result.current.entry?.data()).resolves.toBeInstanceOf(ArrayBuffer);
  });

  it("refresh() re-issues store.resolve() with the original options", () => {
    const opts = { strategy: "stale-while-revalidate" as const, tags: ["x"] };

    store._setEntries({
      "https://cdn/r.jpg": makeStoreEntry({
        cacheKey: "https://cdn/r.jpg",
        src: "file:///cache/r.bin",
        etag: "v1",
        complete: true,
      }),
    });

    const { result } = renderHook(() => useCachedMedia("https://cdn/r.jpg", opts), { wrapper });

    expect(store.resolve).not.toHaveBeenCalled();

    act(() => {
      result.current.refresh();
    });

    expect(store.resolve).toHaveBeenCalledWith(
      "https://cdn/r.jpg",
      expect.objectContaining({
        strategy: "stale-while-revalidate",
        tags: ["x"],
      }),
    );
  });
});

describe("useCachedMedia over the backend store - network-only", () => {
  it("fetches once, keeps the body while mounted, and frees it on unmount", async () => {
    const url = "https://cdn/live.json";
    let fetches = 0;
    const backend: MediaCache = {
      ...unmockedMediaCache(),
      get: vi.fn(() => {
        fetches++;
        return fakeHandle(
          Promise.resolve({
            src: `blob:live-${fetches}?offset=0&size=4`,
            fromCache: false,
            cacheKey: url,
            sizeBytes: 4,
            data: async () => new ArrayBuffer(4),
            text: async () => "live",
            json: async <T,>() => "live" as T,
          }),
        );
      }),
      getEntry: vi.fn(async () => null),
      listAll: vi.fn(async () => []),
      metrics: vi.fn(async () => ({}) as Awaited<ReturnType<MediaCache["metrics"]>>),
      stats: vi.fn(async () => ({}) as Awaited<ReturnType<MediaCache["stats"]>>),
      on: vi.fn(() => () => {}),
    };
    const backendStore = createBackendCacheStore(backend);
    const wrapper = (props: { children: React.ReactNode }): React.ReactElement =>
      React.createElement(StoreProvider, { value: backendStore }, props.children);

    const { result, unmount } = renderHook(() => useCachedMedia(url), { wrapper });
    await waitFor(() => expect(result.current.status).toBe("cached"));
    await new Promise((r) => setTimeout(r, 20));

    expect(backend.get).toHaveBeenCalledTimes(1);
    expect(result.current.src).toMatch(/^blob:live-1\?offset=0&size=4#v=/);
    await expect(result.current.entry?.text()).resolves.toBe("live");

    unmount();
    await new Promise((r) => setTimeout(r, 0));
    expect(backendStore.inMemoryBody?.(url)).toBeNull();
    backendStore.destroy();
  });
});
