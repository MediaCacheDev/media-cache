// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import React from "react";
import { createMediaCache, MemoryStorageAdapter } from "../../index.js";
import type { MediaCache } from "../../types.js";
import { CacheProvider } from "../context.js";
import { useCachedMedia } from "../use-cached-media.js";
import { useCachedVideo } from "../use-cached-video.js";

function createMockFetcher(body: string = "image-data") {
  const encoder = new TextEncoder();
  const data = encoder.encode(body);
  return vi.fn(async () =>
    new Response(data, {
      status: 200,
      headers: { "Content-Length": String(data.byteLength) },
    })
  );
}

function wrapper(cache: MediaCache) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(CacheProvider, { value: cache }, children);
  };
}

describe("useCachedMedia", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("starts with loading state and resolves to cached", async () => {
    const { result } = renderHook(
      () => useCachedMedia("https://cdn.example.com/hero.jpg"),
      { wrapper: wrapper(cache) }
    );

    expect(result.current.loading).toBe(true);
    expect(result.current.status).toBe("downloading");

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.status).toBe("cached");
    expect(result.current.src).toBeTruthy();
    expect(result.current.error).toBeNull();
  });

  it("handles null URL gracefully", () => {
    const { result } = renderHook(
      () => useCachedMedia(null),
      { wrapper: wrapper(cache) }
    );

    expect(result.current.status).toBe("idle");
    expect(result.current.src).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("reports errors", async () => {
    const failFetcher = vi.fn(async () => {
      throw new Error("Network failure");
    });
    const failCache = createMediaCache({ storage: new MemoryStorageAdapter(), request: failFetcher });

    const { result } = renderHook(
      () => useCachedMedia("https://cdn.example.com/fail.jpg"),
      { wrapper: wrapper(failCache) }
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.status).toBe("error");
    expect(result.current.error?.message).toContain("Network failure");
  });

  it("serves from cache on second render", async () => {
    // First render - fetches
    const { result, rerender } = renderHook(
      () => useCachedMedia("https://cdn.example.com/hero.jpg"),
      { wrapper: wrapper(cache) }
    );

    await waitFor(() => {
      expect(result.current.status).toBe("cached");
    });

    expect(fetcher).toHaveBeenCalledOnce();

    // Rerender - should get cache hit
    rerender();

    await waitFor(() => {
      expect(result.current.status).toBe("cached");
    });
  });

  it("provides a cancel function", async () => {
    const { result } = renderHook(
      () => useCachedMedia("https://cdn.example.com/hero.jpg"),
      { wrapper: wrapper(cache) }
    );

    expect(typeof result.current.cancel).toBe("function");
  });

  it("revokes the handle's blob URL on unmount", async () => {
    // jsdom has no createObjectURL - install one so the non-SW blob path
    // runs. Unique URL per call: released handles from other tests may
    // resolve late during this test and revoke their own (guarded) blobs.
    let n = 0;
    const createSpy = vi.fn(() => `blob:nodedata:react-unmount-${++n}`);
    const revokeSpy = vi.fn();
    (URL as any).createObjectURL = createSpy;
    (URL as any).revokeObjectURL = revokeSpy;
    try {
      const { result, unmount } = renderHook(
        () => useCachedMedia("https://cdn.example.com/hero.jpg"),
        { wrapper: wrapper(cache) }
      );

      await waitFor(() => {
        expect(result.current.status).toBe("cached");
      });
      const blobUrl = result.current.src!.split("#")[0];
      expect(blobUrl).toMatch(/^blob:nodedata:react-unmount-/);
      expect(revokeSpy.mock.calls.flat()).not.toContain(blobUrl);

      unmount();
      expect(revokeSpy.mock.calls.flat()).toContain(blobUrl);
    } finally {
      delete (URL as any).createObjectURL;
      delete (URL as any).revokeObjectURL;
    }
  });

  it("exposes a non-null `version` once resolved", async () => {
    const { result } = renderHook(
      () => useCachedMedia("https://cdn.example.com/hero.jpg"),
      { wrapper: wrapper(cache) },
    );

    expect(result.current.version).toBeNull();

    await waitFor(() => {
      expect(result.current.status).toBe("cached");
    });

    expect(result.current.version).toBeTruthy();
  });

  it("`refresh()` re-issues the underlying cache.get()", async () => {
    const { result } = renderHook(
      () => useCachedMedia("https://cdn.example.com/hero.jpg"),
      { wrapper: wrapper(cache) },
    );

    await waitFor(() => {
      expect(result.current.status).toBe("cached");
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    expect(typeof result.current.refresh).toBe("function");
    act(() => {
      result.current.refresh();
    });

    // refresh re-runs the resolve effect; cache-first still serves from cache
    // so the fetcher count stays at 1, but the handle gets re-created. We
    // verify by ensuring status flips back through "downloading" or
    // re-settles to "cached" without throwing.
    await waitFor(() => {
      expect(result.current.status).toBe("cached");
    });
    expect(result.current.error).toBeNull();
  });

  it("throws when used without CacheProvider", () => {
    expect(() => {
      renderHook(() => useCachedMedia("https://example.com/a.jpg"));
    }).toThrow("No CacheProvider found");
  });
});

describe("useCachedVideo", () => {
  let cache: MediaCache;

  beforeEach(() => {
    const storage = new MemoryStorageAdapter();
    const fetcher = createMockFetcher("video-bytes");
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("resolves a src for the player", async () => {
    const { result } = renderHook(
      () => useCachedVideo("https://cdn.example.com/video.mp4"),
      { wrapper: wrapper(cache) }
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.src).toBeTruthy();
    expect(result.current.error).toBeNull();
  });

  it("handles null URL", () => {
    const { result } = renderHook(
      () => useCachedVideo(null),
      { wrapper: wrapper(cache) }
    );

    expect(result.current.src).toBeNull();
    expect(result.current.loading).toBe(false);
  });
});
