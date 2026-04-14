import { describe, it, expect } from "vitest";
import { resolveCacheKey, normalizeUrl, resolveFilename } from "../cache-key.js";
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
});

describe("resolveCacheKey", () => {
  it("uses explicit cacheKey when provided", () => {
    expect(resolveCacheKey("https://cdn.example.com/img.jpg", { cacheKey: "my-key" }))
      .toBe("my-key");
  });

  it("normalizes URL when no explicit key (strips query by default)", () => {
    expect(resolveCacheKey("https://cdn.example.com/img.jpg?token=abc"))
      .toBe("https://cdn.example.com/img.jpg");
  });

  it("includes query string with per-request cacheKeyStrategy", () => {
    const key = resolveCacheKey("https://cdn.example.com/img.jpg?page=2", {
      cacheKeyStrategy: { includeQueryString: true },
    });
    expect(key).toBe("https://cdn.example.com/img.jpg?page=2");
  });

  it("includes query string with global cacheKeyStrategy", () => {
    const config = stubConfig({
      cacheKeyStrategy: { includeQueryString: true },
    });
    const key = resolveCacheKey(
      "https://cdn.example.com/img.jpg?page=2",
      {},
      config
    );
    expect(key).toBe("https://cdn.example.com/img.jpg?page=2");
  });

  it("per-request strategy overrides global strategy", () => {
    const config = stubConfig({
      cacheKeyStrategy: { includeQueryString: true },
    });
    const key = resolveCacheKey(
      "https://cdn.example.com/img.jpg?page=2",
      { cacheKeyStrategy: { includeQueryString: false } },
      config
    );
    expect(key).toBe("https://cdn.example.com/img.jpg");
  });

  it("folds request headers into cache key when configured", () => {
    const key = resolveCacheKey("https://cdn.example.com/img.jpg", {
      headers: { Accept: "image/webp", "X-Custom": "foo" },
      cacheKeyStrategy: { includeHeaders: ["Accept"] },
    });
    expect(key).toBe("https://cdn.example.com/img.jpg|accept=image/webp");
  });

  it("includes multiple headers sorted alphabetically", () => {
    const key = resolveCacheKey("https://cdn.example.com/img.jpg", {
      headers: { "Accept": "image/webp", "Accept-Language": "en" },
      cacheKeyStrategy: { includeHeaders: ["Accept-Language", "Accept"] },
    });
    expect(key).toBe("https://cdn.example.com/img.jpg|accept-language=en|accept=image/webp");
  });

  it("ignores headers not present in the request", () => {
    const key = resolveCacheKey("https://cdn.example.com/img.jpg", {
      headers: { Accept: "image/webp" },
      cacheKeyStrategy: { includeHeaders: ["Accept", "X-Missing"] },
    });
    expect(key).toBe("https://cdn.example.com/img.jpg|accept=image/webp");
  });

  it("different query strings produce different keys with includeQueryString", () => {
    const opts = { cacheKeyStrategy: { includeQueryString: true } };
    const key1 = resolveCacheKey("https://cdn.example.com/list?page=1", opts);
    const key2 = resolveCacheKey("https://cdn.example.com/list?page=2", opts);
    expect(key1).not.toBe(key2);
  });

  it("Authorization header produces per-user cache keys", () => {
    const opts = (token: string) => ({
      headers: { Authorization: `Bearer ${token}` },
      cacheKeyStrategy: { includeHeaders: ["Authorization"] },
    });
    const keyUser1 = resolveCacheKey("https://api.example.com/me", opts("tok-user1"));
    const keyUser2 = resolveCacheKey("https://api.example.com/me", opts("tok-user2"));
    const keyNoAuth = resolveCacheKey("https://api.example.com/me", {
      cacheKeyStrategy: { includeHeaders: ["Authorization"] },
    });

    expect(keyUser1).not.toBe(keyUser2);
    expect(keyUser1).toContain("authorization=Bearer tok-user1");
    expect(keyUser2).toContain("authorization=Bearer tok-user2");
    expect(keyNoAuth).not.toContain("authorization");
  });

  it("Authorization + query string isolation", () => {
    const opts = (token: string) => ({
      headers: { Authorization: `Bearer ${token}` },
      cacheKeyStrategy: { includeHeaders: ["Authorization"], includeQueryString: true },
    });
    const k1 = resolveCacheKey("https://api.example.com/data?page=1", opts("a"));
    const k2 = resolveCacheKey("https://api.example.com/data?page=1", opts("b"));
    const k3 = resolveCacheKey("https://api.example.com/data?page=2", opts("a"));

    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k2).not.toBe(k3);
  });

  it("explicit cacheKey still overrides all strategy", () => {
    const key = resolveCacheKey("https://cdn.example.com/img.jpg?token=abc", {
      cacheKey: "products-hero",
      cacheKeyStrategy: { includeQueryString: true },
    });
    expect(key).toBe("products-hero");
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
