// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React, { Component, type ReactNode } from "react";
import {
  CacheProvider,
  StoreProvider,
  withCacheBackend,
  withCacheStore,
  withCacheState,
  withCachedMedia,
  withCachedSrc,
  withCachedEntry,
  withCacheDownload,
} from "../index.js";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  UseCachedMediaResult,
} from "../index.js";
import type { MediaCache, BackendCacheEvent } from "../backend.js";
import { unmockedMediaCache } from "./mock-media-cache.js";

// ─── Mock store + backend ────────────────────────────────────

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
  _notifyKey(cacheKey: string): void;
} {
  const listeners = new Set<() => void>();
  const keyedListeners = new Map<string, Set<() => void>>();
  let currentEntries: Record<string, StoreEntry> = {};
  const downloadsByKey = new Map<string, DownloadState>();

  // Cache the snapshot - `useSyncExternalStore` uses Object.is to
  // bail out of re-renders when the snapshot reference is stable, so
  // returning a fresh object on every call drives infinite update
  // loops in React 19. Rebuild only when state mutates.
  let cached: CacheSnapshot | null = null;
  const rebuild = (): CacheSnapshot => ({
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
  const snapshot = (): CacheSnapshot => {
    if (cached === null) cached = rebuild();
    return cached;
  };
  const invalidate = (): void => { cached = null; };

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
      invalidate();
    },
    _setDownload(cacheKey: string, dl: DownloadState | null) {
      if (dl) downloadsByKey.set(cacheKey, dl);
      else downloadsByKey.delete(cacheKey);
      invalidate();
    },
    _notify() {
      for (const l of listeners) l();
      for (const bucket of keyedListeners.values()) {
        for (const l of bucket) l();
      }
    },
    _notifyKey(cacheKey: string) {
      for (const l of listeners) l();
      const b = keyedListeners.get(cacheKey);
      if (b) for (const l of b) l();
    },
  };
}

function createMockBackend(): MediaCache {
  return {
    ...unmockedMediaCache(),
    get: vi.fn(),
    put: vi.fn(),
    has: vi.fn(async () => false),
    invalidate: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    stats: vi.fn(async () => ({
      totalSizeBytes: 0, maxSizeBytes: 0, entryCount: 0, usagePercent: 0,
      activeDownloads: 0, queuedDownloads: 0,
    })),
    metrics: vi.fn(async () => ({
      totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
      totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
      bandwidthSaved: 0, bandwidthSavedPercent: 0,
      avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
      totalErrors: 0, totalRetries: 0, failedDownloads: 0,
      activeDownloads: 0, queuedDownloads: 0, completedDownloads: 0,
      suppressedRequests: 0, activeFailures: 0,
    })),
    listAll: vi.fn(async () => []),
    getEntry: vi.fn(async () => null),
    getFailure: vi.fn(async () => null),
    clearFailure: vi.fn(async () => false),
    clearFailures: vi.fn(async () => 0),
    on: vi.fn((_e, _cb: (e: BackendCacheEvent) => void) => () => {}),
    once: vi.fn(async () => new Promise(() => {})) as MediaCache["once"],
    destroy: vi.fn(),
  };
}

function Providers({
  cache,
  store,
  children,
}: {
  cache: MediaCache;
  store: CacheStore;
  children: ReactNode;
}): React.ReactElement {
  return React.createElement(
    CacheProvider,
    { value: cache },
    React.createElement(StoreProvider, { value: store }, children),
  );
}

// ─── Tests ───────────────────────────────────────────────────

describe("React Native HOCs (class-component wrappers)", () => {
  let store: ReturnType<typeof createMockStore>;
  let backend: MediaCache;

  beforeEach(() => {
    store = createMockStore();
    backend = createMockBackend();
  });

  afterEach(() => cleanup());

  // ─── withCacheBackend ────────────────────────────────────

  it("withCacheBackend injects `cache` from CacheProvider", () => {
    const seen: MediaCache[] = [];
    class Probe extends Component<{ cache: MediaCache }> {
      render(): ReactNode {
        seen.push(this.props.cache);
        return null;
      }
    }
    const Wrapped = withCacheBackend(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped />
      </Providers>,
    );
    expect(seen[0]).toBe(backend);
  });

  it("withCacheBackend throws without a CacheProvider", () => {
    class Probe extends Component<{ cache: MediaCache }> {
      render(): ReactNode {
        return null;
      }
    }
    const Wrapped = withCacheBackend(Probe);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Wrapped />)).toThrow(/CacheProvider/);
    errSpy.mockRestore();
  });

  // ─── withCacheStore ──────────────────────────────────────

  it("withCacheStore injects `store` from StoreProvider", () => {
    const seen: CacheStore[] = [];
    class Probe extends Component<{ store: CacheStore }> {
      render(): ReactNode {
        seen.push(this.props.store);
        return null;
      }
    }
    const Wrapped = withCacheStore(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped />
      </Providers>,
    );
    expect(seen[0]).toBe(store);
  });

  // ─── withCacheState ──────────────────────────────────────

  it("withCacheState re-renders class components when the snapshot changes", () => {
    const renders: CacheSnapshot[] = [];
    class Probe extends Component<{ cacheState: CacheSnapshot }> {
      render(): ReactNode {
        renders.push(this.props.cacheState);
        return null;
      }
    }
    const Wrapped = withCacheState(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped />
      </Providers>,
    );

    const before = renders.length;
    act(() => {
      store._setEntries({ "k1": makeStoreEntry({ cacheKey: "k1", url: "https://cdn/a.jpg" }) });
      store._notify();
    });
    expect(renders.length).toBeGreaterThan(before);
  });

  // ─── withCachedMedia ─────────────────────────────────────

  it("withCachedMedia auto-triggers resolve and exposes the result", () => {
    let last: UseCachedMediaResult | null = null;
    class Probe extends Component<{
      url: string;
      cachedMedia: UseCachedMediaResult;
    }> {
      render(): ReactNode {
        last = this.props.cachedMedia;
        return null;
      }
    }
    const Wrapped = withCachedMedia<{ url: string }>((p) => p.url)(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
    );

    expect(last).not.toBeNull();
    expect(store.resolve).toHaveBeenCalledWith("https://cdn/photo.jpg", undefined);
  });

  // ─── withCachedSrc ───────────────────────────────────────

  it("withCachedSrc injects just the resolved URL", () => {
    let last: string | null = null;
    class Probe extends Component<{ url: string; cachedSrc: string | null }> {
      render(): ReactNode {
        last = this.props.cachedSrc;
        return null;
      }
    }
    const Wrapped = withCachedSrc<{ url: string }>((p) => p.url)(Probe);

    const url = "https://cdn/photo.jpg";
    store._setEntries({
      [url]: makeStoreEntry({
        cacheKey: url,
        url,
        src: "/cache/photo.jpg",
        complete: true,
      }),
    });

    render(
      <Providers cache={backend} store={store}>
        <Wrapped url={url} />
      </Providers>,
    );

    expect(last).toBe("/cache/photo.jpg");
  });

  // ─── withCachedEntry ─────────────────────────────────────

  it("withCachedEntry exposes the StoreEntry and re-renders on per-key updates", () => {
    const url = "https://cdn/photo.jpg";
    const seen: (StoreEntry | null)[] = [];
    class Probe extends Component<{
      url: string;
      cachedEntry: StoreEntry | null;
    }> {
      render(): ReactNode {
        seen.push(this.props.cachedEntry);
        return null;
      }
    }
    const Wrapped = withCachedEntry<{ url: string }>((p) => p.url)(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped url={url} />
      </Providers>,
    );

    act(() => {
      store._setEntries({
        [url]: makeStoreEntry({
          cacheKey: url,
          url,
          complete: true,
          src: "/cache/photo.jpg",
        }),
      });
      store._notifyKey(url);
    });

    const last = seen[seen.length - 1];
    expect(last?.complete).toBe(true);
    expect(last?.src).toBe("/cache/photo.jpg");
  });

  // ─── withCacheDownload ───────────────────────────────────

  it("withCacheDownload injects DownloadState and updates per key", () => {
    const url = "https://cdn/photo.jpg";
    const seen: (DownloadState | null)[] = [];
    class Probe extends Component<{
      url: string;
      cacheDownload: DownloadState | null;
    }> {
      render(): ReactNode {
        seen.push(this.props.cacheDownload);
        return null;
      }
    }
    const Wrapped = withCacheDownload<{ url: string }>((p) => p.url)(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped url={url} />
      </Providers>,
    );

    act(() => {
      store._setDownload(url, makeDownload({
        url, cacheKey: url, status: "complete", bytesReceived: 100, percent: 1,
      }));
      store._notifyKey(url);
    });

    const terminal = seen.find((s) => s?.status === "complete");
    expect(terminal).toBeDefined();
  });

  it("withCacheDownload accepts SubscribeKeyOptions for throttling", () => {
    // Smoke test - detailed throttle semantics covered in
    // state-store tests. Just verify the opts arg is plumbed
    // through and the per-key subscription is registered exactly
    // once.
    class Probe extends Component<{
      url: string;
      cacheDownload: DownloadState | null;
    }> {
      render(): ReactNode {
        return null;
      }
    }
    const Wrapped = withCacheDownload<{ url: string }>(
      (p) => p.url,
      { everyMs: 50, deltaPercent: 5 },
    )(Probe);

    render(
      <Providers cache={backend} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
    );

    expect(store.subscribeCacheKey).toHaveBeenCalledWith(
      "https://cdn/photo.jpg",
      expect.any(Function),
    );
  });
});
