// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useCachedVideo, useBackendEvents } from "../hooks.js";
import { usePlayerAdapter } from "../use-player-adapter.js";
import type {
  MediaCache,
  BackendCacheEvent,
  BackendCachedMedia,
  BackendEventType,
  BackendHandle,
} from "../backend.js";
import { fakeHandle } from "./handle-test-utils.js";
import { cachedMedia, unmockedMediaCache } from "./mock-media-cache.js";

type EventCb = (e: BackendCacheEvent) => void;

function createMockBackend(
  getResult?: Partial<BackendCachedMedia>,
  getError?: Error,
): { backend: MediaCache; emit: (e: BackendCacheEvent) => void } {
  const listeners = new Map<BackendEventType, Set<EventCb>>();

  const result: BackendCachedMedia = {
    ...cachedMedia({ src: "/cached/video.mp4", fromCache: true, cacheKey: "video.mp4", sizeBytes: 1024 }),
    ...getResult,
  } as BackendCachedMedia;

  let getFn: BackendHandle;
  if (getError) {
    const p = Promise.reject(getError) as Promise<BackendCachedMedia>;
    p.catch(() => {}); // prevent unhandled rejection in test harness
    getFn = fakeHandle(p, { cancel: vi.fn() });
  } else {
    getFn = fakeHandle(Promise.resolve(result), { cancel: vi.fn() });
  }

  const backend: MediaCache = {
    ...unmockedMediaCache(),
    get: vi.fn(() => getFn),
    put: vi.fn(async (_url, _data, options) => options?.cacheKey ?? "key"),
    has: vi.fn(async () => false),
    invalidate: vi.fn(async () => {}),
    clear: vi.fn(async () => {}),
    stats: vi.fn(async () => ({
      totalSizeBytes: 0, maxSizeBytes: 500_000_000, entryCount: 0, usagePercent: 0,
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
    on: vi.fn((event: BackendEventType, cb: EventCb) => {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(cb);
      return () => set!.delete(cb);
    }),
    once: vi.fn(async (): Promise<BackendCacheEvent> => new Promise(() => {})) as MediaCache["once"],
    destroy: vi.fn(),
  };

  function emit(e: BackendCacheEvent) {
    const set = listeners.get(e.type);
    if (set) for (const cb of set) cb(e);
  }

  return { backend, emit };
}

describe("useCachedVideo", () => {
  it("returns initial loading state", () => {
    const { backend } = createMockBackend();
    const { result } = renderHook(() => useCachedVideo(backend, "https://cdn.example.com/video.mp4"));
    expect(result.current.loading).toBe(true);
    expect(result.current.src).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it("resolves with src and sizeBytes after get() completes", async () => {
    const { backend } = createMockBackend({ src: "/local/video.mp4", sizeBytes: 2048 });
    const { result } = renderHook(() => useCachedVideo(backend, "https://cdn.example.com/video.mp4"));

    await vi.waitFor(() => {
      expect(result.current.src).toBe("/local/video.mp4");
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.isComplete).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it("forwards progress only when onProgress is provided (opt-in)", async () => {
    const { backend } = createMockBackend({ src: "/local/video.mp4", sizeBytes: 2048 });
    const onProgress = vi.fn();
    renderHook(() =>
      useCachedVideo(backend, "https://cdn.example.com/video.mp4", { onProgress }),
    );
    // The hook must pass an onProgress through to backend.get when (and only
    // when) the consumer supplies one.
    await vi.waitFor(() => {
      expect(backend.get).toHaveBeenCalledWith(
        "https://cdn.example.com/video.mp4",
        expect.objectContaining({ onProgress: expect.any(Function) }),
      );
    });
  });

  it("does not wire progress when onProgress is omitted", async () => {
    const { backend } = createMockBackend({ src: "/local/video.mp4", sizeBytes: 2048 });
    renderHook(() => useCachedVideo(backend, "https://cdn.example.com/video.mp4"));
    await vi.waitFor(() => {
      expect(backend.get).toHaveBeenCalledWith(
        "https://cdn.example.com/video.mp4",
        expect.objectContaining({ onProgress: undefined }),
      );
    });
  });

  it("forwards the version re-render stamp through to backend.get", async () => {
    // `version` is accepted on get() (full native parity) - the hook must
    // marshal it into the getOptions bundle so the native core writes it onto
    // the entry for change detection (it is not a cache-key discriminator).
    const { backend } = createMockBackend({ src: "/local/video.mp4", sizeBytes: 2048 });
    renderHook(() =>
      useCachedVideo(backend, "https://cdn.example.com/video.mp4", { version: "v3" }),
    );
    await vi.waitFor(() => {
      expect(backend.get).toHaveBeenCalledWith(
        "https://cdn.example.com/video.mp4",
        expect.objectContaining({ version: "v3" }),
      );
    });
  });

  it("returns idle state when url is null", () => {
    const { backend } = createMockBackend();
    const { result } = renderHook(() => useCachedVideo(backend, null));
    expect(result.current.loading).toBe(false);
    expect(result.current.src).toBeNull();
    expect(backend.get).not.toHaveBeenCalled();
  });

  it("returns idle state when url is undefined", () => {
    const { backend } = createMockBackend();
    const { result } = renderHook(() => useCachedVideo(backend, undefined));
    expect(result.current.loading).toBe(false);
    expect(result.current.src).toBeNull();
  });

  it("reports error on get() failure", async () => {
    const { backend } = createMockBackend(undefined, new Error("Network error"));
    const { result } = renderHook(() => useCachedVideo(backend, "https://cdn.example.com/video.mp4"));

    await vi.waitFor(() => {
      expect(result.current.error).not.toBeNull();
    });

    expect(result.current.error!.message).toBe("Network error");
    expect(result.current.loading).toBe(false);
    expect(result.current.src).toBeNull();
  });

  it("cancel() is callable", () => {
    const { backend } = createMockBackend();
    const { result } = renderHook(() => useCachedVideo(backend, "https://cdn.example.com/video.mp4"));
    expect(() => result.current.cancel()).not.toThrow();
  });

  it("re-fetches when URL changes", async () => {
    const { backend } = createMockBackend({ src: "/v1.mp4" });
    const { result, rerender } = renderHook(
      ({ url }: { url: string }) => useCachedVideo(backend, url),
      { initialProps: { url: "https://cdn.example.com/v1.mp4" } },
    );

    await vi.waitFor(() => {
      expect(result.current.src).toBe("/v1.mp4");
    });

    rerender({ url: "https://cdn.example.com/v2.mp4" });

    await vi.waitFor(() => {
      expect(backend.get).toHaveBeenCalledTimes(2);
    });
  });
});

describe("useBackendEvents", () => {
  it("calls callback when matching event fires", () => {
    const { backend, emit } = createMockBackend();
    const callback = vi.fn();

    renderHook(() => useBackendEvents(backend, "cacheHit", callback));

    act(() => {
      emit({ type: "cacheHit", cacheKey: "test-key" });
    });

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(
      expect.objectContaining({ type: "cacheHit", cacheKey: "test-key" }),
    );
  });

  it("does not call callback for non-matching events", () => {
    const { backend, emit } = createMockBackend();
    const callback = vi.fn();

    renderHook(() => useBackendEvents(backend, "cacheHit", callback));

    act(() => {
      emit({ type: "cacheMiss", cacheKey: "test-key" });
    });

    expect(callback).not.toHaveBeenCalled();
  });

  it("unsubscribes on unmount", () => {
    const { backend, emit } = createMockBackend();
    const callback = vi.fn();

    const { unmount } = renderHook(() => useBackendEvents(backend, "cacheHit", callback));

    unmount();

    act(() => {
      emit({ type: "cacheHit", cacheKey: "test-key" });
    });

    expect(callback).not.toHaveBeenCalled();
  });

  it("uses latest callback ref", () => {
    const { backend, emit } = createMockBackend();
    const firstCb = vi.fn();
    const secondCb = vi.fn();

    const { rerender } = renderHook(
      ({ cb }: { cb: (e: BackendCacheEvent) => void }) =>
        useBackendEvents(backend, "downloadCompleted", cb),
      { initialProps: { cb: firstCb } },
    );

    rerender({ cb: secondCb });

    act(() => {
      emit({ type: "downloadCompleted", cacheKey: "k" });
    });

    expect(firstCb).not.toHaveBeenCalled();
    expect(secondCb).toHaveBeenCalledTimes(1);
  });
});

describe("usePlayerAdapter", () => {
  function createMockCache() {
    const handle = Object.assign(
      Promise.resolve({ src: "/local/video.mp4", metadata: { totalBytes: 1024 } }),
      { cancel: vi.fn() },
    );
    return { get: vi.fn(() => handle) } as any;
  }

  it("returns null when url is null", () => {
    const cache = createMockCache();
    const { result } = renderHook(() => usePlayerAdapter(cache, null));
    expect(result.current).toBeNull();
  });

  it("returns null when url is undefined", () => {
    const cache = createMockCache();
    const { result } = renderHook(() => usePlayerAdapter(cache, undefined));
    expect(result.current).toBeNull();
  });

  it("cleans up adapter on unmount", () => {
    const cache = createMockCache();
    const { unmount } = renderHook(() =>
      usePlayerAdapter(cache, "https://cdn.example.com/video.mp4"),
    );
    expect(() => unmount()).not.toThrow();
  });
});
