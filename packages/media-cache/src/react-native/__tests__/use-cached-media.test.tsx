// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useCachedMedia } from "../use-cached-media.js";
import type { CacheStore, CacheSnapshot, StoreEntry } from "../../state-store.js";

// ─── Helpers ───────────────────────────────────────────────

function makeStoreEntry(overrides: Partial<StoreEntry> = {}): StoreEntry {
  return {
    key: "", url: "", filename: "", size: 0, contentType: null,
    etag: null, lastModified: null, createdAt: 0, lastAccessedAt: 0,
    expiresAt: null, swrExpiresAt: null, ttl: null, strategy: "cache-first", tags: [],
    version: null, storedHash: null, headers: {},
    bytesReceived: 0, totalBytes: null, complete: false, stale: false,
    signedUrlExpiresAt: null, score: 0, accessCount: 0, pinned: false,
    src: null, resolveStatus: "idle", progress: null, error: null,
    ...overrides,
  };
}

function createMockStore(entries: Record<string, StoreEntry> = {}): CacheStore & {
  _setEntries(e: Record<string, StoreEntry>): void;
  _notify(): void;
} {
  const listeners = new Set<() => void>();
  let currentEntries = entries;

  const snapshot = (): CacheSnapshot => ({
    metrics: {
      totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
      totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
      bandwidthSaved: 0, bandwidthSavedPercent: 0,
      avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
      totalErrors: 0, totalRetries: 0, failedDownloads: 0,
      activeDownloads: 0, queuedDownloads: 0, completedDownloads: 0,
    },
    queue: { active: 0, queued: 0, byPriority: { high: 0, normal: 0, low: 0, background: 0 } },
    downloads: {},
    entries: currentEntries,
    activeCount: 0,
    lastEvent: null,
  });

  return {
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    getSnapshot: vi.fn(snapshot),
    getDownload: vi.fn(() => null),
    getLastEventType: vi.fn(() => null),
    resolve: vi.fn(),
    destroy: vi.fn(),

    _setEntries(e: Record<string, StoreEntry>) {
      currentEntries = e;
    },
    _notify() {
      for (const l of listeners) l();
    },
  };
}

// ─── Tests ─────────────────────────────────────────────────

describe("useCachedMedia", () => {
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
  });

  it("returns null src/version with loading=false when url is null", () => {
    const { result } = renderHook(() => useCachedMedia(store, null));

    expect(result.current.src).toBeNull();
    expect(result.current.version).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.status).toBe("idle");
    expect(result.current.error).toBeNull();
    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("returns loading=true while a resolve is in flight (no entry yet)", () => {
    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/loading.jpg"),
    );

    expect(result.current.src).toBeNull();
    expect(result.current.version).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(result.current.status).toBe("downloading");
    expect(store.resolve).toHaveBeenCalledWith(
      "https://cdn/loading.jpg",
      undefined,
    );
  });

  it("derives status from entry.resolveStatus across the lifecycle", () => {
    // resolving → downloading
    store._setEntries({
      "https://cdn/s.jpg": makeStoreEntry({
        key: "https://cdn/s.jpg",
        resolveStatus: "resolving",
      }),
    });
    const { result, rerender } = renderHook(() =>
      useCachedMedia(store, "https://cdn/s.jpg"),
    );
    expect(result.current.status).toBe("downloading");

    // downloading (chunk progress) → downloading
    act(() => {
      store._setEntries({
        "https://cdn/s.jpg": makeStoreEntry({
          key: "https://cdn/s.jpg",
          resolveStatus: "downloading",
          progress: 0.5,
        }),
      });
      store._notify();
    });
    rerender();
    expect(result.current.status).toBe("downloading");

    // cached + uri set → cached
    act(() => {
      store._setEntries({
        "https://cdn/s.jpg": makeStoreEntry({
          key: "https://cdn/s.jpg",
          src: "file:///cache/s.bin",
          etag: "v1",
          resolveStatus: "cached",
        }),
      });
      store._notify();
    });
    rerender();
    expect(result.current.status).toBe("cached");

    // error → error
    act(() => {
      store._setEntries({
        "https://cdn/s.jpg": makeStoreEntry({
          key: "https://cdn/s.jpg",
          resolveStatus: "error",
          error: "boom",
        }),
      });
      store._notify();
    });
    rerender();
    expect(result.current.status).toBe("error");
  });

  it("stamps URI with #v=<etag> when entry has etag", () => {
    store._setEntries({
      "https://cdn/etag.jpg": makeStoreEntry({
        key: "https://cdn/etag.jpg",
        src: "file:///cache/abc.bin",
        etag: "swr-v1",
        size: 1234,
        resolveStatus: "cached",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/etag.jpg"),
    );

    expect(result.current.src).toBe("file:///cache/abc.bin#v=swr-v1");
    expect(result.current.version).toBe("swr-v1");
    expect(result.current.loading).toBe(false);
  });

  it("falls back to entry.version when no etag", () => {
    store._setEntries({
      "https://cdn/v.jpg": makeStoreEntry({
        key: "https://cdn/v.jpg",
        src: "file:///cache/v.bin",
        etag: null,
        version: "plugin-stamp-7",
        size: 999,
        resolveStatus: "cached",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/v.jpg"),
    );

    expect(result.current.src).toBe("file:///cache/v.bin#v=plugin-stamp-7");
    expect(result.current.version).toBe("plugin-stamp-7");
  });

  it("falls back to size:lastAccessedAt when neither etag nor version present", () => {
    store._setEntries({
      "https://cdn/fb.jpg": makeStoreEntry({
        key: "https://cdn/fb.jpg",
        src: "file:///cache/fb.bin",
        etag: null,
        version: null,
        size: 4096,
        lastAccessedAt: 1700000000000,
        resolveStatus: "cached",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/fb.jpg"),
    );

    expect(result.current.version).toBe("4096:1700000000000");
    expect(result.current.src).toBe(
      "file:///cache/fb.bin#v=4096%3A1700000000000",
    );
  });

  it("re-stamps src with new version when entry's etag flips (SWR revalidation)", () => {
    // Initial state: v1 cached
    store._setEntries({
      "https://cdn/swr.jpg": makeStoreEntry({
        key: "https://cdn/swr.jpg",
        src: "file:///cache/swr.bin",
        etag: "swr-v1",
        size: 1024,
        resolveStatus: "cached",
      }),
    });

    const { result, rerender } = renderHook(() =>
      useCachedMedia(store, "https://cdn/swr.jpg"),
    );

    expect(result.current.src).toBe("file:///cache/swr.bin#v=swr-v1");
    expect(result.current.version).toBe("swr-v1");

    // SWR background revalidation: same on-disk path, new etag + size
    act(() => {
      store._setEntries({
        "https://cdn/swr.jpg": makeStoreEntry({
          key: "https://cdn/swr.jpg",
          src: "file:///cache/swr.bin",
          etag: "swr-v2",
          size: 2048,
          resolveStatus: "cached",
        }),
      });
      store._notify();
    });

    rerender();

    // Critical: src must change so RN's RCTImageLoader invalidates its cache
    // and re-decodes the new bytes off disk.
    expect(result.current.src).toBe("file:///cache/swr.bin#v=swr-v2");
    expect(result.current.version).toBe("swr-v2");
  });

  it("strips and replaces any pre-existing fragment on the entry uri", () => {
    store._setEntries({
      "https://cdn/frag.jpg": makeStoreEntry({
        key: "https://cdn/frag.jpg",
        src: "file:///cache/frag.bin#stale-v=ignored",
        etag: "real-v",
        resolveStatus: "cached",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/frag.jpg"),
    );

    expect(result.current.src).toBe("file:///cache/frag.bin#v=real-v");
  });

  it("returns null src when the entry has a uri but no derivable version", () => {
    // Edge case: entry exists with uri set but no etag/version/size/lastAccessedAt
    // (e.g. mid-resolve write). We refuse to stamp (so users don't render against
    // a never-busted URI) — fall back to the raw uri so they can still display.
    store._setEntries({
      "https://cdn/blank.jpg": makeStoreEntry({
        key: "https://cdn/blank.jpg",
        src: "file:///cache/blank.bin",
        etag: null,
        version: null,
        size: 0,
        lastAccessedAt: 0,
        resolveStatus: "cached",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/blank.jpg"),
    );

    // No version derivable → fall through to raw uri (no stamp).
    expect(result.current.src).toBe("file:///cache/blank.bin");
    expect(result.current.version).toBeNull();
  });

  it("surfaces error from the underlying entry", () => {
    store._setEntries({
      "https://cdn/err.jpg": makeStoreEntry({
        key: "https://cdn/err.jpg",
        resolveStatus: "error",
        error: "network down",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/err.jpg"),
    );

    expect(result.current.error).toBeInstanceOf(Error);
    expect(result.current.error?.message).toBe("network down");
    expect(result.current.src).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("entry is null until on-disk bytes are available, then a CachedMedia with body methods", () => {
    // No on-disk URI yet — entry should be null.
    store._setEntries({
      "https://cdn/x.jpg": makeStoreEntry({
        key: "https://cdn/x.jpg",
        resolveStatus: "downloading",
        src: null,
      }),
    });
    const { result, rerender } = renderHook(() =>
      useCachedMedia(store, "https://cdn/x.jpg"),
    );
    expect(result.current.entry).toBeNull();

    // Bytes land on disk — entry becomes a CachedMedia with body methods.
    act(() => {
      store._setEntries({
        "https://cdn/x.jpg": makeStoreEntry({
          key: "https://cdn/x.jpg",
          resolveStatus: "cached",
          src: "file:///cache/x.bin",
          etag: "v1",
          size: 42,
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
    // metadata is the full StoreEntry/CacheEntry — exposes etag, size, etc.
    expect(entry?.metadata.etag).toBe("v1");
    expect(entry?.metadata.size).toBe(42);
    expect(typeof entry?.data).toBe("function");
    expect(typeof entry?.text).toBe("function");
    expect(typeof entry?.json).toBe("function");
  });

  it("refresh() re-issues store.resolve() with the original options", () => {
    const opts = { strategy: "stale-while-revalidate" as const, tags: ["x"] };

    store._setEntries({
      "https://cdn/r.jpg": makeStoreEntry({
        key: "https://cdn/r.jpg",
        src: "file:///cache/r.bin",
        etag: "v1",
        resolveStatus: "cached",
      }),
    });

    const { result } = renderHook(() =>
      useCachedMedia(store, "https://cdn/r.jpg", opts),
    );

    // Initial mount won't call resolve (cached + uri present).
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
