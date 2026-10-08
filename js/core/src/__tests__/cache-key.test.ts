import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { resolveCacheKey, normalizeUrl, resolveFilename } from "../cache-key.js";
import { MediaCache } from "../media-cache.js";
import type { MediaCacheConfig } from "../types.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";

const stubConfig = (overrides: Partial<MediaCacheConfig> = {}): MediaCacheConfig => ({
  storage: new MemoryStorageAdapter(),
  ...overrides,
});

describe("normalizeUrl", () => {
  it("strips query parameters by default", () => {
    expect(normalizeUrl("https://cdn.example.com/hero.jpg?token=abc123"))
      .toBe("https://cdn.example.com/hero.jpg");
  });

  it("strips fragment identifiers", () => {
    expect(normalizeUrl("https://cdn.example.com/page.html#section"))
      .toBe("https://cdn.example.com/page.html");
  });

  it("preserves path", () => {
    expect(normalizeUrl("https://cdn.example.com/images/photo.jpg"))
      .toBe("https://cdn.example.com/images/photo.jpg");
  });

  it("handles invalid URLs gracefully", () => {
    expect(normalizeUrl("not-a-url")).toBe("not-a-url");
  });

  it("includes query string when opted in", () => {
    expect(normalizeUrl("https://cdn.example.com/img.jpg?width=800&format=webp", true))
      .toBe("https://cdn.example.com/img.jpg?format=webp&width=800");
  });

  it("sorts query parameters for stability", () => {
    const a = normalizeUrl("https://cdn.example.com/img.jpg?z=1&a=2", true);
    const b = normalizeUrl("https://cdn.example.com/img.jpg?a=2&z=1", true);
    expect(a).toBe(b);
  });

  it("canonicalizes hosts only the full URL parser can, where the runtime has one", () => {
    expect(normalizeUrl("https://Bücher.example/a")).toBe("https://xn--bcher-kva.example/a");
    expect(normalizeUrl("http://127.1/a")).toBe("http://127.0.0.1/a");
    expect(normalizeUrl("http://[0:0::1]/a")).toBe("http://[::1]/a");
    expect(normalizeUrl("https://%41.example/a")).toBe("https://a.example/a");
    expect(normalizeUrl("https://a%00b.example/a")).toBe("https://a%00b.example/a");
  });
});

interface ConformanceCase {
  name: string;
  url: string;
  cacheKey: string;
  cacheKeyWithoutQuery?: string;
}

const conformance: { cases: ConformanceCase[] } = JSON.parse(
  readFileSync(new URL("../../../../conformance/cache-keys.json", import.meta.url), "utf8"),
);

describe("normalizeUrl conformance (conformance/cache-keys.json)", () => {
  it.each(conformance.cases)("$name", ({ url, cacheKey, cacheKeyWithoutQuery }) => {
    expect(normalizeUrl(url, true)).toBe(cacheKey);
    expect(normalizeUrl(url, false)).toBe(cacheKeyWithoutQuery ?? cacheKey);
  });

  const browserParsed = conformance.cases.flatMap((c) => {
    if (!/^[\u0000-\u0020]*[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(c.url)) return [];
    try {
      return [{ ...c, href: new URL(c.url).href }];
    } catch {
      return [];
    }
  });

  it.each(browserParsed)("$name: the browser's parse gives the same key", ({ href, cacheKey, cacheKeyWithoutQuery }) => {
    expect(normalizeUrl(href, true)).toBe(cacheKey);
    expect(normalizeUrl(href, false)).toBe(cacheKeyWithoutQuery ?? cacheKey);
  });

  it("the key is idempotent", () => {
    for (const { cacheKey } of conformance.cases) expect(normalizeUrl(cacheKey, true)).toBe(cacheKey);
  });
});

describe("resolveCacheKey", () => {
  it("uses explicit cacheKey when provided", () => {
    expect(resolveCacheKey("https://cdn.example.com/img.jpg", { cacheKey: "my-key" }))
      .toBe("my-key");
  });

  it("includes query string by default (includeQueryString defaults to true)", () => {
    expect(resolveCacheKey("https://cdn.example.com/img.jpg?page=2"))
      .toBe("https://cdn.example.com/img.jpg?page=2");
  });

  it("strips query string with per-request includeQueryString: false", () => {
    const cacheKey = resolveCacheKey("https://cdn.example.com/img.jpg?token=abc", {
      includeQueryString: false,
    });
    expect(cacheKey).toBe("https://cdn.example.com/img.jpg");
  });

  it("strips query string with global includeQueryString: false", () => {
    const config = stubConfig({
      includeQueryString: false,
    });
    const cacheKey = resolveCacheKey(
      "https://cdn.example.com/img.jpg?token=abc",
      {},
      config
    );
    expect(cacheKey).toBe("https://cdn.example.com/img.jpg");
  });

  it("per-request includeQueryString overrides global config", () => {
    const config = stubConfig({
      includeQueryString: false,
    });
    const cacheKey = resolveCacheKey(
      "https://cdn.example.com/img.jpg?page=2",
      { includeQueryString: true },
      config
    );
    expect(cacheKey).toBe("https://cdn.example.com/img.jpg?page=2");
  });

  it("per-request false overrides global true", () => {
    const config = stubConfig({
      includeQueryString: true,
    });
    const cacheKey = resolveCacheKey(
      "https://cdn.example.com/img.jpg?page=2",
      { includeQueryString: false },
      config
    );
    expect(cacheKey).toBe("https://cdn.example.com/img.jpg");
  });

  it("different query strings produce different keys by default", () => {
    const key1 = resolveCacheKey("https://cdn.example.com/list?page=1");
    const key2 = resolveCacheKey("https://cdn.example.com/list?page=2");
    expect(key1).not.toBe(key2);
  });

  it("same query strings produce same key regardless of param order", () => {
    const key1 = resolveCacheKey("https://cdn.example.com/list?a=1&b=2");
    const key2 = resolveCacheKey("https://cdn.example.com/list?b=2&a=1");
    expect(key1).toBe(key2);
  });

  it("explicit cacheKey overrides includeQueryString", () => {
    const cacheKey = resolveCacheKey("https://cdn.example.com/img.jpg?token=abc", {
      cacheKey: "products-hero",
      includeQueryString: true,
    });
    expect(cacheKey).toBe("products-hero");
  });

  it("signed URL tokens are stripped when includeQueryString is false", () => {
    const config = stubConfig({ includeQueryString: false });
    const key1 = resolveCacheKey(
      "https://cdn.example.com/img.jpg?token=abc&expires=123",
      {},
      config
    );
    const key2 = resolveCacheKey(
      "https://cdn.example.com/img.jpg?token=xyz&expires=456",
      {},
      config
    );
    expect(key1).toBe(key2);
    expect(key1).toBe("https://cdn.example.com/img.jpg");
  });
});

describe("includeQueryString integration (full cache roundtrip)", () => {
  const encoder = new TextEncoder();

  function pageFetcher() {
    return vi.fn(async (url: string) => {
      const page = new URL(url).searchParams.get("page") ?? "unknown";
      const body = encoder.encode(JSON.stringify({ page }));
      return new Response(body, {
        status: 200,
        headers: { "Content-Length": String(body.byteLength), "Content-Type": "application/json" },
      });
    });
  }

  it("different query strings produce separate cache entries by default", async () => {
    const fetcher = pageFetcher();
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
    });

    const r1 = await cache.get("https://api.example.com/data?page=1");
    const r2 = await cache.get("https://api.example.com/data?page=2");

    expect(r1.status).toBe("downloaded");
    expect(r2.status).toBe("downloaded");
    expect(fetcher).toHaveBeenCalledTimes(2);

    const d1 = await r1.json();
    const d2 = await r2.json();
    expect(d1).toEqual({ page: "1" });
    expect(d2).toEqual({ page: "2" });
  });

  it("same query string serves from cache", async () => {
    const fetcher = pageFetcher();
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
    });

    await cache.get("https://api.example.com/data?page=1");
    const r2 = await cache.get("https://api.example.com/data?page=1");

    expect(r2.status).toBe("cached");
    expect(r2.fromCache).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("with includeQueryString: false, different query strings share entry", async () => {
    const fetcher = pageFetcher();
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      includeQueryString: false,
    });

    const r1 = await cache.get("https://api.example.com/data?page=1");
    const r2 = await cache.get("https://api.example.com/data?page=2");

    expect(r1.status).toBe("downloaded");
    expect(r2.status).toBe("cached");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("per-request override isolates entries despite global false", async () => {
    const fetcher = pageFetcher();
    const cache = new MediaCache({
      storage: new MemoryStorageAdapter(),
      request: fetcher,
      includeQueryString: false,
    });

    const r1 = await cache.get("https://api.example.com/data?page=1", {
      includeQueryString: true,
    });
    const r2 = await cache.get("https://api.example.com/data?page=2", {
      includeQueryString: true,
    });

    expect(r1.status).toBe("downloaded");
    expect(r2.status).toBe("downloaded");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("resolveFilename", () => {
  it("extracts filename from URL", () => {
    expect(resolveFilename("https://cdn.example.com/images/hero.jpg"))
      .toBe("hero.jpg");
  });

  it("uses explicit filename option", () => {
    expect(resolveFilename("https://cdn.example.com/x.jpg", { filename: "custom.jpg" }))
      .toBe("custom.jpg");
  });

  it("generates UUID filename in privacy mode", () => {
    const name = resolveFilename("https://cdn.example.com/hero.jpg", { naming: "uuid" });
    expect(name).toMatch(/^[0-9a-f-]+\.jpg$/);
  });

  it("handles URLs without extension", () => {
    const name = resolveFilename("https://cdn.example.com/file", { naming: "uuid" });
    expect(name).toMatch(/^[0-9a-f-]+$/);
  });
});
