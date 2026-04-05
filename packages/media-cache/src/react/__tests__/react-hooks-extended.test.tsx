// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, render, screen } from "@testing-library/react";
import React from "react";
import { createMediaCache, MemoryStorageAdapter } from "../../index.js";
import type { MediaCache } from "../../types.js";
import { CacheProvider } from "../context.js";
import { useCachedMedia, useCachedUri } from "../use-cached-media.js";
import { useCachedVideo } from "../use-cached-video.js";
import { CachedImage, CachedVideo, CacheBufferBar } from "../components.js";

function createMockFetcher(body = "image-bytes") {
  const encoder = new TextEncoder();
  const data = encoder.encode(body);
  return vi.fn(async () =>
    new Response(data, {
      status: 200,
      headers: {
        "Content-Length": String(data.byteLength),
        "Content-Type": "application/octet-stream",
      },
    })
  );
}

function wrapper(cache: MediaCache) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(CacheProvider, { value: cache }, children);
  };
}

// ─── useCachedUri ──────────────────────────────────────────

describe("useCachedUri", () => {
  let cache: MediaCache;

  beforeEach(() => {
    const storage = new MemoryStorageAdapter();
    const fetcher = createMockFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("returns null initially, then resolves to a URI string", async () => {
    const { result } = renderHook(
      () => useCachedUri("https://cdn.example.com/img.jpg"),
      { wrapper: wrapper(cache) }
    );

    await waitFor(() => {
      expect(result.current).toBeTruthy();
    });

    expect(typeof result.current).toBe("string");
  });

  it("returns null for null URL", () => {
    const { result } = renderHook(() => useCachedUri(null), {
      wrapper: wrapper(cache),
    });
    expect(result.current).toBeNull();
  });

  it("returns null for undefined URL", () => {
    const { result } = renderHook(() => useCachedUri(undefined), {
      wrapper: wrapper(cache),
    });
    expect(result.current).toBeNull();
  });
});

// ─── useCachedMedia — extended ─────────────────────────────

describe("useCachedMedia — extended", () => {
  let storage: MemoryStorageAdapter;
  let fetcher: ReturnType<typeof createMockFetcher>;
  let cache: MediaCache;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher();
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("handles undefined URL — stays idle", () => {
    const { result } = renderHook(
      () => useCachedMedia(undefined),
      { wrapper: wrapper(cache) }
    );
    expect(result.current.status).toBe("idle");
    expect(result.current.uri).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it("populates result metadata after resolution", async () => {
    const { result } = renderHook(
      () => useCachedMedia("https://cdn.example.com/data.bin"),
      { wrapper: wrapper(cache) }
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.result).not.toBeNull();
    expect(result.current.result?.metadata).toBeDefined();
    expect(result.current.result?.metadata.key).toBeTruthy();
  });

  it("URL change triggers a new fetch", async () => {
    let url = "https://cdn.example.com/a.bin";
    const { result, rerender } = renderHook(
      () => useCachedMedia(url),
      { wrapper: wrapper(cache) }
    );

    await waitFor(() => expect(result.current.status).toBe("cached"));

    url = "https://cdn.example.com/b.bin";
    rerender();

    await waitFor(() => expect(result.current.status).toBe("cached"));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

// ─── useCachedVideo — extended ─────────────────────────────

describe("useCachedVideo — extended", () => {
  let cache: MediaCache;
  let fetcher: ReturnType<typeof createMockFetcher>;

  beforeEach(() => {
    const storage = new MemoryStorageAdapter();
    fetcher = createMockFetcher("video-data");
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("reports error on fetch failure", async () => {
    const failFetcher = vi.fn(async () => {
      throw new Error("Video fetch failed");
    });
    const failCache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: failFetcher,
    });

    const { result } = renderHook(
      () => useCachedVideo("https://cdn.example.com/vid.mp4"),
      { wrapper: wrapper(failCache) }
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).not.toBeNull();
    expect(result.current.streamUri).toBeNull();
  });

  it("cancel() is callable and stable", async () => {
    const { result } = renderHook(
      () => useCachedVideo("https://cdn.example.com/vid.mp4"),
      { wrapper: wrapper(cache) }
    );

    expect(typeof result.current.cancel).toBe("function");
    result.current.cancel();
  });
});

// ─── CachedImage component ────────────────────────────────

describe("CachedImage", () => {
  let cache: MediaCache;

  beforeEach(() => {
    const storage = new MemoryStorageAdapter();
    const fetcher = createMockFetcher("image-data");
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("renders fallback while loading", () => {
    render(
      React.createElement(
        CacheProvider,
        { value: cache },
        React.createElement(CachedImage, {
          source: { uri: "https://cdn.example.com/hero.jpg" },
          fallback: React.createElement("span", { "data-testid": "fallback" }, "Loading..."),
          alt: "Hero",
        })
      )
    );

    expect(screen.getByTestId("fallback")).toBeTruthy();
  });

  it("renders img tag after caching", async () => {
    render(
      React.createElement(
        CacheProvider,
        { value: cache },
        React.createElement(CachedImage, {
          source: { uri: "https://cdn.example.com/hero.jpg" },
          alt: "Hero image",
          "data-testid": "cached-img",
        })
      )
    );

    await waitFor(() => {
      expect(screen.getByAltText("Hero image")).toBeTruthy();
    });

    const img = screen.getByAltText("Hero image") as HTMLImageElement;
    expect(img.tagName).toBe("IMG");
    expect(img.src).toBeTruthy();
  });
});

// ─── CachedVideo component ────────────────────────────────

describe("CachedVideo", () => {
  let cache: MediaCache;

  beforeEach(() => {
    const storage = new MemoryStorageAdapter();
    const fetcher = createMockFetcher("video-bytes");
    cache = createMediaCache({ storage, request: fetcher });
  });

  it("renders fallback while loading", () => {
    render(
      React.createElement(
        CacheProvider,
        { value: cache },
        React.createElement(CachedVideo, {
          source: { uri: "https://cdn.example.com/clip.mp4" },
          fallback: React.createElement("span", { "data-testid": "vid-fallback" }, "Loading video..."),
        })
      )
    );

    expect(screen.getByTestId("vid-fallback")).toBeTruthy();
  });

  it("renders video tag after caching", async () => {
    render(
      React.createElement(
        CacheProvider,
        { value: cache },
        React.createElement(CachedVideo, {
          source: { uri: "https://cdn.example.com/clip.mp4" },
          "data-testid": "cached-video",
        })
      )
    );

    await waitFor(() => {
      const videos = document.querySelectorAll("video");
      expect(videos.length).toBeGreaterThan(0);
    });

    const video = document.querySelector("video")!;
    expect(video.src).toBeTruthy();
  });
});

// ─── CacheBufferBar component ─────────────────────────────

describe("CacheBufferBar", () => {
  it("renders nothing when durationMs <= 0", () => {
    const { container } = render(
      React.createElement(CacheBufferBar, {
        timeline: [],
        durationMs: 0,
      })
    );
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing when durationMs is negative", () => {
    const { container } = render(
      React.createElement(CacheBufferBar, {
        timeline: [],
        durationMs: -100,
      })
    );
    expect(container.innerHTML).toBe("");
  });

  it("renders buffered segments", () => {
    const timeline = [
      { startMs: 0, endMs: 5000, percent: 0.5, complete: false },
      { startMs: 7000, endMs: 10000, percent: 0.3, complete: true },
    ];

    const { container } = render(
      React.createElement(CacheBufferBar, {
        timeline,
        durationMs: 10000,
      })
    );

    const track = container.firstElementChild!;
    // 2 segment children (no playhead since currentTimeMs not passed)
    expect(track.children.length).toBe(2);
  });

  it("renders playhead when currentTimeMs is provided", () => {
    const timeline = [
      { startMs: 0, endMs: 10000, percent: 1, complete: true },
    ];

    const { container } = render(
      React.createElement(CacheBufferBar, {
        timeline,
        durationMs: 10000,
        currentTimeMs: 3000,
      })
    );

    const track = container.firstElementChild!;
    // 1 segment + 1 playhead
    expect(track.children.length).toBe(2);
  });

  it("applies custom colors", () => {
    const timeline = [
      { startMs: 0, endMs: 5000, percent: 0.5, complete: false },
    ];

    const { container } = render(
      React.createElement(CacheBufferBar, {
        timeline,
        durationMs: 10000,
        trackColor: "#000",
        bufferedColor: "#f00",
        height: 8,
      })
    );

    const track = container.firstElementChild as HTMLElement;
    expect(track.style.backgroundColor).toBe("rgb(0, 0, 0)");
    expect(track.style.height).toBe("8px");
  });

  it("applies custom className and style", () => {
    const { container } = render(
      React.createElement(CacheBufferBar, {
        timeline: [],
        durationMs: 10000,
        className: "my-bar",
        style: { marginTop: "10px" },
      })
    );

    const track = container.firstElementChild as HTMLElement;
    expect(track.className).toBe("my-bar");
    expect(track.style.marginTop).toBe("10px");
  });
});
