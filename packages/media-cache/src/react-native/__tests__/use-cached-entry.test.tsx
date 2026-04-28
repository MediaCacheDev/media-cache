// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useCachedEntry } from "../use-cache-state.js";
import type { CacheStore, CacheSnapshot, StoreEntry } from "../../state-store.js";

// ─── Helpers ───────────────────────────────────────────────

function makeStoreEntry(overrides: Partial<StoreEntry> = {}): StoreEntry {
  return {
    key: "", url: "", filename: "", size: 0, contentType: null,
    etag: null, lastModified: null, createdAt: 0, lastAccessedAt: 0,
    expiresAt: null, ttl: null, strategy: "cache-first", tags: [],
    version: null, storedHash: null, headers: {},
    bytesReceived: 0, totalBytes: null, complete: false, stale: false,
    signedUrlExpiresAt: null, swrExpiresAt: null, score: 0, accessCount: 0, pinned: false,
    uri: null, resolveStatus: "idle", progress: null, error: null,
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

describe("useCachedEntry", () => {
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
  });

  it("returns EMPTY_ENTRY when urlOrKey is null", () => {
    const { result } = renderHook(() => useCachedEntry(store, null));

    expect(result.current.key).toBe("");
    expect(result.current.resolveStatus).toBe("idle");
    expect(result.current.uri).toBeNull();
    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("returns EMPTY_ENTRY when urlOrKey is undefined", () => {
    const { result } = renderHook(() => useCachedEntry(store, undefined));

    expect(result.current.key).toBe("");
    expect(result.current.resolveStatus).toBe("idle");
    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("triggers store.resolve() on mount for an uncached URL", () => {
    renderHook(() => useCachedEntry(store, "https://cdn/photo.jpg"));

    expect(store.resolve).toHaveBeenCalledWith(
      "https://cdn/photo.jpg",
      undefined,
    );
  });

  it("does NOT re-trigger resolve when entry is already cached", () => {
    store._setEntries({
      "photo.jpg": makeStoreEntry({
        key: "photo.jpg",
        url: "https://cdn/photo.jpg",
        uri: "/cache/photo.jpg",
        resolveStatus: "cached",
      }),
    });

    renderHook(() =>
      useCachedEntry(store, "https://cdn/photo.jpg", { cacheKey: "photo.jpg" }),
    );

    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("does NOT re-trigger resolve when entry is resolving", () => {
    store._setEntries({
      "https://cdn/resolving.jpg": makeStoreEntry({
        key: "https://cdn/resolving.jpg",
        resolveStatus: "resolving",
      }),
    });

    renderHook(() => useCachedEntry(store, "https://cdn/resolving.jpg"));

    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("returns updated entry after store emits changes", () => {
    const { result } = renderHook(() =>
      useCachedEntry(store, "https://cdn/update.jpg"),
    );

    expect(result.current.resolveStatus).toBe("idle");

    act(() => {
      store._setEntries({
        "https://cdn/update.jpg": makeStoreEntry({
          key: "https://cdn/update.jpg",
          url: "https://cdn/update.jpg",
          uri: "/cache/update.jpg",
          resolveStatus: "cached",
          progress: 1,
        }),
      });
      store._notify();
    });

    expect(result.current.uri).toBe("/cache/update.jpg");
    expect(result.current.resolveStatus).toBe("cached");
    expect(result.current.progress).toBe(1);
  });

  it("passes options through to resolve()", () => {
    const resolver = vi.fn();
    const options = {
      cacheKey: "custom-key",
      resolveSignedUrl: resolver,
      strategy: "cache-first" as const,
      ttl: 3600,
      tags: ["photos"],
    };

    renderHook(() =>
      useCachedEntry(store, "https://cdn/opts.jpg", options),
    );

    expect(store.resolve).toHaveBeenCalledWith(
      "https://cdn/opts.jpg",
      expect.objectContaining({
        cacheKey: "custom-key",
        resolveSignedUrl: resolver,
        strategy: "cache-first",
        ttl: 3600,
        tags: ["photos"],
      }),
    );
  });
});
