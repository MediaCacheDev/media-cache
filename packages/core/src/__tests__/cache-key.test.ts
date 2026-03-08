import { describe, it, expect } from "vitest";
import { resolveCacheKey, normalizeUrl, resolveFilename } from "../cache-key.js";

describe("normalizeUrl", () => {
  it("strips query parameters", () => {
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
});

describe("resolveCacheKey", () => {
  it("uses explicit cacheKey when provided", () => {
    expect(resolveCacheKey("https://cdn.example.com/img.jpg", { cacheKey: "my-key" }))
      .toBe("my-key");
  });

  it("normalizes URL when no explicit key", () => {
    expect(resolveCacheKey("https://cdn.example.com/img.jpg?token=abc"))
      .toBe("https://cdn.example.com/img.jpg");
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
