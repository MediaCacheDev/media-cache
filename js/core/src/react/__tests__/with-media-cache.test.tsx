// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, cleanup } from "@testing-library/react";
import React, { Component, type ReactNode } from "react";
import { createMediaCache, MemoryStorageAdapter } from "../../index.js";
import { createCacheStore } from "../../state-store.js";
import {
  CacheProvider,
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
  children: ReactNode;
}): React.ReactElement {
  return React.createElement(
    CacheProvider,
    { value: cache },
    React.createElement(StoreProvider, { value: store }, children),
  );
}

describe("React HOCs (class-component wrappers)", () => {
  let cache: MediaCache;
  let store: CacheStore;

  beforeEach(() => {
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: createMockFetcher(),
    });
    store = createCacheStore(cache);
  });

  afterEach(() => cleanup());

  // ─── withMediaCache ──────────────────────────────────────

  it("withMediaCache injects `cache` from CacheProvider", () => {
    const seen: MediaCache[] = [];
    class Probe extends Component<{ cache: MediaCache }> {
      render(): ReactNode {
        seen.push(this.props.cache);
        return null;
      }
    }
    const Wrapped = withMediaCache(Probe);

    render(
      <Providers cache={cache} store={store}>
        <Wrapped />
      </Providers>,
    );
    expect(seen[0]).toBe(cache);
  });

  it("withMediaCache throws without a CacheProvider", () => {
    class Probe extends Component<{ cache: MediaCache }> {
      render(): ReactNode {
        return null;
      }
    }
    const Wrapped = withMediaCache(Probe);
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
      <Providers cache={cache} store={store}>
        <Wrapped />
      </Providers>,
    );
    expect(seen[0]).toBe(store);
  });

  // ─── withCacheState ──────────────────────────────────────

  it("withCacheState re-renders class components when the snapshot changes", async () => {
    const renders: CacheSnapshot[] = [];
    class Probe extends Component<{ cacheState: CacheSnapshot }> {
      render(): ReactNode {
        renders.push(this.props.cacheState);
        return null;
      }
    }
    const Wrapped = withCacheState(Probe);

    render(
      <Providers cache={cache} store={store}>
        <Wrapped />
      </Providers>,
    );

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
      render(): ReactNode {
        last = this.props.cachedMedia;
        return null;
      }
    }
    const Wrapped = withCachedMedia<{ url: string }>((p) => p.url)(Probe);

    render(
      <Providers cache={cache} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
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
      render(): ReactNode {
        last = this.props.cachedSrc;
        return null;
      }
    }
    const Wrapped = withCachedSrc<{ url: string }>((p) => p.url)(Probe);

    render(
      <Providers cache={cache} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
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
      render(): ReactNode {
        seen.push(this.props.cachedEntry);
        return null;
      }
    }
    const Wrapped = withCachedEntry<{ url: string }>((p) => p.url)(Probe);

    render(
      <Providers cache={cache} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    const last = seen[seen.length - 1];
    expect(last?.complete).toBe(true);
    expect(last?.src).toBeTruthy();
  });

  // ─── withCacheDownload ───────────────────────────────────

  it("withCacheDownload injects DownloadState and updates over time", async () => {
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
      <Providers cache={cache} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
    );

    await act(async () => {
      await cache.get("https://cdn/photo.jpg");
      await new Promise((r) => setTimeout(r, 30));
    });

    const terminal = seen.find((s) => s?.status === "complete");
    expect(terminal).toBeDefined();
  });

  it("withCacheDownload accepts SubscribeKeyOptions for throttling", async () => {
    // Smoke test that the throttle option is plumbed through -
    // detailed throttling behaviour is covered in state-store tests.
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
    const Wrapped = withCacheDownload<{ url: string }>(
      (p) => p.url,
      { everyMs: 50 },
    )(Probe);

    render(
      <Providers cache={cache} store={store}>
        <Wrapped url="https://cdn/photo.jpg" />
      </Providers>,
    );

    await act(async () => {
      await cache.get("https://cdn/photo.jpg");
      await new Promise((r) => setTimeout(r, 80));
    });

    expect(seen.some((s) => s?.status === "complete")).toBe(true);
  });

  // ─── Multi-cache registry selection ──────────────────────

  describe("cache selection in a registry", () => {
    // The context HOCs used to call their hooks with no arguments, so a class
    // component was pinned to the `"default"` entry while the curried HOCs
    // beside it could target any of them via `{ cache: "thumbs" }`. These
    // cover the second argument that closed that gap. No <StoreProvider> is
    // mounted anywhere here: an explicit store wins over registry lookup, so
    // it would mask exactly what's under test.
    let thumbs: MediaCache;
    let registry: Record<string, MediaCache>;

    beforeEach(() => {
      thumbs = createMediaCache({
        storage: new MemoryStorageAdapter(),
        request: createMockFetcher("thumb-bytes"),
      });
      registry = { default: cache, thumbs };
    });

    it("withMediaCache picks the named entry, and the default without one", () => {
      const seen: MediaCache[] = [];
      class Probe extends Component<{ cache: MediaCache }> {
        render(): ReactNode {
          seen.push(this.props.cache);
          return null;
        }
      }
      const Named = withMediaCache(Probe, { cache: "thumbs" });
      const Unnamed = withMediaCache(Probe);

      render(
        <CacheProvider value={registry}>
          <Named />
          <Unnamed />
        </CacheProvider>,
      );
      expect(seen[0]).toBe(thumbs);
      expect(seen[1]).toBe(cache);
    });

    it("withCacheStore reads the named cache's store", () => {
      const seen: CacheStore[] = [];
      class Probe extends Component<{ store: CacheStore }> {
        render(): ReactNode {
          seen.push(this.props.store);
          return null;
        }
      }
      const Named = withCacheStore(Probe, { cache: "thumbs" });
      const Unnamed = withCacheStore(Probe);

      render(
        <CacheProvider value={registry}>
          <Named />
          <Unnamed />
        </CacheProvider>,
      );
      // Stores are lazy per-cache singletons, so "different cache" and
      // "different store identity" are the same statement.
      expect(seen[0]).not.toBe(seen[1]);
    });

    it("withCacheState sees only the named cache's entries", async () => {
      const snapshots = new Map<string, CacheSnapshot>();
      function probeFor(label: string) {
        return class Probe extends Component<{ cacheState: CacheSnapshot }> {
          render(): ReactNode {
            snapshots.set(label, this.props.cacheState);
            return null;
          }
        };
      }
      const Named = withCacheState(probeFor("thumbs"), { cache: "thumbs" });
      const Unnamed = withCacheState(probeFor("default"));

      render(
        <CacheProvider value={registry}>
          <Named />
          <Unnamed />
        </CacheProvider>,
      );

      await act(async () => {
        await thumbs.get("https://cdn/thumb.jpg");
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(Object.keys(snapshots.get("thumbs")!.entries)).toContain(
        "https://cdn/thumb.jpg",
      );
      expect(Object.keys(snapshots.get("default")!.entries)).not.toContain(
        "https://cdn/thumb.jpg",
      );
    });
  });
});

