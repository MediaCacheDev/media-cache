// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Component, h, render, type ComponentChildren } from "preact";
import { act, teardown } from "preact/test-utils";
import { createMediaCache, MemoryStorageAdapter } from "../../index.js";
import { createCacheStore } from "../../state-store.js";
import {
  MediaCacheProvider,
  StoreProvider,
  withMediaCache,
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
import type { MediaCache } from "../../types.js";

function createMockFetcher(body = "photo-bytes") {
  const data = new TextEncoder().encode(body);
  return vi.fn(async () =>
    new Response(data, {
      status: 200,
      headers: { "Content-Length": String(data.byteLength) },
    }),
  );
}

function Providers({
  cache,
  store,
  children,
}: {
  cache: MediaCache;
  store: CacheStore;
  children?: ComponentChildren;
}) {
  return h(
    MediaCacheProvider,
    { value: cache },
    h(StoreProvider, { value: store }, children),
  );
}

describe("Preact HOCs (class-component wrappers)", () => {
  let cache: MediaCache;
  let store: CacheStore;
  let container: HTMLDivElement;

  beforeEach(() => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: createMockFetcher(),
    });
    store = createCacheStore(cache);
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    teardown();
    container.remove();
  });

  // ─── withMediaCache ──────────────────────────────────────

  it("withMediaCache injects `cache` from MediaCacheProvider", () => {
    const seen: MediaCache[] = [];
    class Probe extends Component<{ cache: MediaCache }> {
      render() {
        seen.push(this.props.cache);
        return null;
      }
    }
    const Wrapped = withMediaCache(Probe);

    render(
      h(Providers, { cache, store }, h(Wrapped, {})),
      container,
    );
    expect(seen[0]).toBe(cache);
  });

  it("withMediaCache throws without a MediaCacheProvider", () => {
    class Probe extends Component<{ cache: MediaCache }> {
      render() {
        return null;
      }
    }
    const Wrapped = withMediaCache(Probe);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Preact swallows render errors and logs; assert via probe-not-called.
    expect(() => render(h(Wrapped, {}), container)).toThrow(
      /MediaCacheProvider/,
    );
    errSpy.mockRestore();
  });

  // ─── withCacheStore ──────────────────────────────────────

  it("withCacheStore injects `store` from StoreProvider", () => {
    const seen: CacheStore[] = [];
    class Probe extends Component<{ store: CacheStore }> {
      render() {
        seen.push(this.props.store);
        return null;
      }
    }
    const Wrapped = withCacheStore(Probe);

    render(
      h(Providers, { cache, store }, h(Wrapped, {})),
      container,
    );
    expect(seen[0]).toBe(store);
  });

  // ─── withCacheState ──────────────────────────────────────

  it("withCacheState re-renders class components when the snapshot changes", async () => {
    const renders: CacheSnapshot[] = [];
    class Probe extends Component<{ cacheState: CacheSnapshot }> {
      render() {
        renders.push(this.props.cacheState);
        return null;
      }
    }
    const Wrapped = withCacheState(Probe);

    // Wrap the initial mount in act() so the post-render effect (which
    // registers `store.subscribe`) runs before we trigger cache events.
    // Without this, Preact has the subscription queued but not active by
    // the time `cache.get()` settles.
    await act(async () => {
      render(
        h(Providers, { cache, store }, h(Wrapped, {})),
        container,
      );
    });
    const before = renders.length;

    await act(async () => {
      await cache.get("https://cdn/photo.jpg");
    });

    expect(renders.length).toBeGreaterThan(before);
  });

  // ─── withCachedMedia ─────────────────────────────────────

  it("withCachedMedia resolves through the cache and injects the result", async () => {
    let last: UseCachedMediaResult | null = null;
    class Probe extends Component<{
      url: string;
      cachedMedia: UseCachedMediaResult;
    }> {
      render() {
        last = this.props.cachedMedia;
        return null;
      }
    }
    const Wrapped = withCachedMedia<{ url: string }>((p) => p.url)(Probe);

    render(
      h(
        Providers,
        { cache, store },
        h(Wrapped, { url: "https://cdn/photo.jpg" }),
      ),
      container,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(last).not.toBeNull();
    expect(last!.src).toBeTruthy();
  });

  // ─── withCachedSrc ───────────────────────────────────────

  it("withCachedSrc injects just the resolved URL", async () => {
    let last: string | null = null;
    class Probe extends Component<{ url: string; cachedSrc: string | null }> {
      render() {
        last = this.props.cachedSrc;
        return null;
      }
    }
    const Wrapped = withCachedSrc<{ url: string }>((p) => p.url)(Probe);

    render(
      h(
        Providers,
        { cache, store },
        h(Wrapped, { url: "https://cdn/photo.jpg" }),
      ),
      container,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(last).toBeTruthy();
  });

  // ─── withCachedEntry ─────────────────────────────────────

  it("withCachedEntry auto-triggers resolve and exposes the StoreEntry", async () => {
    const seen: (StoreEntry | null)[] = [];
    class Probe extends Component<{
      url: string;
      cachedEntry: StoreEntry | null;
    }> {
      render() {
        seen.push(this.props.cachedEntry);
        return null;
      }
    }
    const Wrapped = withCachedEntry<{ url: string }>((p) => p.url)(Probe);

    render(
      h(
        Providers,
        { cache, store },
        h(Wrapped, { url: "https://cdn/photo.jpg" }),
      ),
      container,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    const last = seen[seen.length - 1];
    expect(last?.complete).toBe(true);
    expect(last?.src).toBeTruthy();
  });

  // ─── withCacheDownload ───────────────────────────────────

  it("withCacheDownload re-renders with the latest DownloadState", async () => {
    const seen: (DownloadState | null)[] = [];
    class Probe extends Component<{
      url: string;
      cacheDownload: DownloadState | null;
    }> {
      render() {
        seen.push(this.props.cacheDownload);
        return null;
      }
    }
    const Wrapped = withCacheDownload<{ url: string }>((p) => p.url)(Probe);

    await act(async () => {
      render(
        h(
          Providers,
          { cache, store },
          h(Wrapped, { url: "https://cdn/photo.jpg" }),
        ),
        container,
      );
    });

    await act(async () => {
      await cache.get("https://cdn/photo.jpg");
    });

    const terminal = seen.find((s) => s?.status === "complete");
    expect(terminal).toBeDefined();
  });

  it("withCacheDownload accepts SubscribeKeyOptions for throttling", () => {
    // Smoke test — detailed throttle behaviour is covered in the
    // shared `subscribeKeyThrottled` tests. We just verify the opts
    // arg is plumbed through without runtime errors.
    class Probe extends Component<{
      url: string;
      cacheDownload: DownloadState | null;
    }> {
      render() {
        return null;
      }
    }
    const Wrapped = withCacheDownload<{ url: string }>((p) => p.url, {
      everyMs: 50,
      deltaPercent: 5,
    })(Probe);

    expect(() =>
      render(
        h(
          Providers,
          { cache, store },
          h(Wrapped, { url: "https://cdn/photo.jpg" }),
        ),
        container,
      ),
    ).not.toThrow();
  });
});
