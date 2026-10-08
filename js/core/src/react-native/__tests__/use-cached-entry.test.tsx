// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import React from "react";
import { useCachedEntry } from "../use-cache-state.js";
import { StoreProvider } from "../context.js";
import type { CacheStore, CacheSnapshot, StoreEntry, DownloadState } from "../../state-store.js";

// ─── Helpers ───────────────────────────────────────────────

function makeStoreEntry(overrides: Partial<StoreEntry> = {}): StoreEntry {
  return {
    cacheKey: "", url: "", filename: "", size: 0, contentType: null,
    etag: null, lastModified: null, createdAt: 0, lastAccessedAt: 0,
    expiresAt: null, ttl: null, strategy: "cache-first", tags: [],
    version: null, storedHash: null, headers: {},
    bytesReceived: 0, totalBytes: null, complete: false, stale: false,
    signedUrlExpiresAt: null, swrExpiresAt: null, score: 0, accessCount: 0, pinned: false,
    src: null, error: null,
    ...overrides,
  };
}

function createMockStore(entries: Record<string, StoreEntry> = {}): CacheStore & {
  _setEntries(e: Record<string, StoreEntry>): void;
  _setDownload(cacheKey: string, dl: DownloadState | null): void;
  _notify(): void;
  _notifyKey(cacheKey: string): void;
} {
  const listeners = new Set<() => void>();
  const keyedListeners = new Map<string, Set<() => void>>();
  let currentEntries = entries;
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
      // Test convenience: notify every per-key bucket too.
      for (const bucket of keyedListeners.values()) {
        for (const l of bucket) l();
      }
    },
    _notifyKey(cacheKey: string) {
      for (const l of listeners) l();
      const bucket = keyedListeners.get(cacheKey);
      if (bucket) for (const l of bucket) l();
    },
  };
}

// ─── Tests ─────────────────────────────────────────────────

describe("useCachedEntry", () => {
  let store: ReturnType<typeof createMockStore>;

  beforeEach(() => {
    store = createMockStore();
  });

  const wrapper = (props: { children: React.ReactNode }): React.ReactElement =>
    React.createElement(StoreProvider, { value: store }, props.children);

  it("returns null when urlOrKey is null", () => {
    const { result } = renderHook(() => useCachedEntry(null), { wrapper });

    expect(result.current).toBeNull();
    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("returns null when urlOrKey is undefined", () => {
    const { result } = renderHook(() => useCachedEntry(undefined), { wrapper });

    expect(result.current).toBeNull();
    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("triggers store.resolve() on mount for an uncached URL", () => {
    renderHook(() => useCachedEntry("https://cdn/photo.jpg"), { wrapper });

    expect(store.resolve).toHaveBeenCalledWith(
      "https://cdn/photo.jpg",
      undefined,
    );
  });

  it("does NOT re-trigger resolve when entry is already cached (complete + src)", () => {
    store._setEntries({
      "photo.jpg": makeStoreEntry({
        cacheKey: "photo.jpg",
        url: "https://cdn/photo.jpg",
        src: "/cache/photo.jpg",
        complete: true,
      }),
    });

    renderHook(() => useCachedEntry("https://cdn/photo.jpg", { cacheKey: "photo.jpg" }), { wrapper });

    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("does NOT re-trigger resolve when a download is in flight", () => {
    store._setDownload("https://cdn/resolving.jpg", {
      url: "https://cdn/resolving.jpg",
      cacheKey: "https://cdn/resolving.jpg",
      status: "downloading",
      bytesReceived: 0,
      totalBytes: null,
      percent: null,
      startedAt: Date.now(),
    });

    renderHook(() => useCachedEntry("https://cdn/resolving.jpg"), { wrapper });

    expect(store.resolve).not.toHaveBeenCalled();
  });

  it("returns updated entry after store emits changes", () => {
    const { result } = renderHook(() => useCachedEntry("https://cdn/update.jpg"), { wrapper });

    expect(result.current).toBeNull();

    act(() => {
      store._setEntries({
        "https://cdn/update.jpg": makeStoreEntry({
          cacheKey: "https://cdn/update.jpg",
          url: "https://cdn/update.jpg",
          src: "/cache/update.jpg",
          complete: true,
          size: 100,
        }),
      });
      store._notify();
    });

    expect(result.current?.src).toBe("/cache/update.jpg");
    expect(result.current?.complete).toBe(true);
    expect(result.current?.size).toBe(100);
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

    renderHook(() => useCachedEntry("https://cdn/opts.jpg", options), { wrapper });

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
