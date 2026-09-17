/**
 * Tests that config.headers, config.credentials, and per-request overrides
 * are forwarded to all fetch paths (strategies + video/range).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache } from "../types.js";

const BODY = new TextEncoder().encode("ok");
const URL_A = "https://cdn.test/protected.dat";

function captureFetcher() {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    return new Response(BODY, {
      status: 200,
      headers: {
        "Content-Length": String(BODY.byteLength),
        "Content-Type": "application/octet-stream",
      },
    });
  });
}

// ─── Global headers ──────────────────────────────────────────

describe("Credentials & Headers - global config.headers", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("forwards global headers to cache-first fetch", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      headers: { Authorization: "Bearer token123" },
    });

    await cache.get(URL_A, { strategy: "cache-first" });
    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders.Authorization).toBe("Bearer token123");
  });

  it("forwards global headers to network-first fetch", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      headers: { "X-API-Key": "secret" },
    });

    await cache.get(URL_A, { strategy: "network-first" });
    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders["X-API-Key"]).toBe("secret");
  });

  it("forwards global headers to network-only fetch", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      headers: { Authorization: "Bearer abc" },
    });

    await cache.get(URL_A, { strategy: "network-only" });
    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders.Authorization).toBe("Bearer abc");
  });
});

// ─── Per-request header override ─────────────────────────────

describe("Credentials & Headers - per-request overrides", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("per-request headers override global headers", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      headers: { Authorization: "Bearer global" },
    });

    await cache.get(URL_A, {
      strategy: "cache-first",
      headers: { Authorization: "Bearer per-request" },
    });

    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders.Authorization).toBe("Bearer per-request");
  });

  it("per-request adds headers alongside global", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      headers: { Authorization: "Bearer token" },
    });

    await cache.get(URL_A, {
      strategy: "cache-first",
      headers: { "X-Custom": "value" },
    });

    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders.Authorization).toBe("Bearer token");
    expect(sentHeaders["X-Custom"]).toBe("value");
  });
});

// ─── Credentials ─────────────────────────────────────────────

describe("Credentials & Headers - credentials forwarding", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("forwards global credentials to cache-first fetch", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      credentials: "include",
    });

    await cache.get(URL_A, { strategy: "cache-first" });
    expect(fetcher.mock.calls[0][1]?.credentials).toBe("include");
  });

  it("forwards global credentials to network-only fetch", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      credentials: "include",
    });

    await cache.get(URL_A, { strategy: "network-only" });
    expect(fetcher.mock.calls[0][1]?.credentials).toBe("include");
  });

  it("per-request credentials override global", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      credentials: "same-origin",
    });

    await cache.get(URL_A, {
      strategy: "cache-first",
      credentials: "include",
    });

    expect(fetcher.mock.calls[0][1]?.credentials).toBe("include");
  });

  it("no credentials when not configured", async () => {
    const fetcher = captureFetcher();
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
    });

    await cache.get(URL_A, { strategy: "cache-first" });
    expect(fetcher.mock.calls[0][1]?.credentials).toBeUndefined();
  });
});

// ─── Stale-while-revalidate ──────────────────────────────────

describe("Credentials & Headers - stale-while-revalidate", () => {
  let cache: MediaCache;
  afterEach(() => cache?.destroy());

  it("background revalidation includes global headers", async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      return new Response(BODY, {
        status: 200,
        headers: {
          "Content-Length": String(BODY.byteLength),
          "Content-Type": "application/octet-stream",
          "Cache-Control": "max-age=0",
        },
      });
    });
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      headers: { Authorization: "Bearer swr" },
    });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    const sentHeaders = fetcher.mock.calls[0][1]?.headers as Record<string, string>;
    expect(sentHeaders.Authorization).toBe("Bearer swr");
  });

  it("background revalidation includes credentials", async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      return new Response(BODY, {
        status: 200,
        headers: {
          "Content-Length": String(BODY.byteLength),
          "Content-Type": "application/octet-stream",
          "Cache-Control": "max-age=0",
        },
      });
    });
    cache = createMediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      credentials: "include",
    });

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });
    fetcher.mockClear();

    await cache.get(URL_A, { strategy: "stale-while-revalidate" });

    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    expect(fetcher.mock.calls[0][1]?.credentials).toBe("include");
  });
});
