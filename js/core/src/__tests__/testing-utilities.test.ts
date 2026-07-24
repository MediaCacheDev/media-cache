import { describe, it, expect, vi } from "vitest";
import { createTestCache, createMockNetwork } from "../testing.js";

describe("createMockNetwork", () => {
  it("returns default 200 for unregistered URLs", async () => {
    const network = createMockNetwork();
    const response = await network.fetch("https://unknown.com/file.bin");
    expect(response.status).toBe(200);
  });

  it("returns configured response body", async () => {
    const network = createMockNetwork();
    network
      .onGet("https://cdn.example.com/hero.jpg")
      .respond({ body: "fake-image-data" });

    const response = await network.fetch("https://cdn.example.com/hero.jpg");
    const text = new TextDecoder().decode(await response.arrayBuffer());
    expect(text).toBe("fake-image-data");
  });

  it("throws configured errors", async () => {
    const network = createMockNetwork();
    network
      .onGet("https://cdn.example.com/broken.jpg")
      .fail(new Error("Connection refused"));

    await expect(
      network.fetch("https://cdn.example.com/broken.jpg")
    ).rejects.toThrow("Connection refused");
  });

  it("simulates delays", async () => {
    const network = createMockNetwork();
    network
      .onGet("https://cdn.example.com/slow.jpg")
      .delay(50)
      .respond({ body: "delayed-data" });

    const start = Date.now();
    await network.fetch("https://cdn.example.com/slow.jpg");
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(40); // account for timer imprecision
  });

  it("tracks call count", async () => {
    const network = createMockNetwork();
    network.onGet("https://cdn.example.com/a.jpg").respond({ body: "a" });

    expect(network.callCount).toBe(0);
    await network.fetch("https://cdn.example.com/a.jpg");
    await network.fetch("https://cdn.example.com/a.jpg");
    expect(network.callCount).toBe(2);
  });

  it("resets all state", async () => {
    const network = createMockNetwork();
    network.onGet("https://cdn.example.com/a.jpg").respond({ body: "a" });
    await network.fetch("https://cdn.example.com/a.jpg");

    network.reset();
    expect(network.callCount).toBe(0);
  });

  it("returns custom headers", async () => {
    const network = createMockNetwork();
    network.onGet("https://cdn.example.com/a.jpg").respond({
      body: "image",
      headers: { "X-Custom": "value", "Content-Type": "image/jpeg" },
    });

    const response = await network.fetch("https://cdn.example.com/a.jpg");
    expect(response.headers.get("X-Custom")).toBe("value");
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("returns custom status codes", async () => {
    const network = createMockNetwork();
    network.onGet("https://cdn.example.com/gone.jpg").respond({
      status: 410,
      body: "gone",
    });

    const response = await network.fetch("https://cdn.example.com/gone.jpg");
    expect(response.status).toBe(410);
  });
});

describe("createTestCache", () => {
  it("creates a working cache without configuration", async () => {
    const cache = createTestCache();
    expect(cache).toBeDefined();
    expect(typeof cache.get).toBe("function");
    expect(typeof cache.seed).toBe("function");
  });

  it("seeds data and serves it from cache", async () => {
    const cache = createTestCache();
    await cache.seed("https://cdn.example.com/hero.jpg", {
      data: "fake-image-bytes",
    });

    const result = await cache.get("https://cdn.example.com/hero.jpg");
    expect(result.fromCache).toBe(true);
    expect(result.status).toBe("cached");
  });

  it("tracks download count", async () => {
    const network = createMockNetwork();
    network.onGet("https://cdn.example.com/a.jpg").respond({ body: "img" });

    const cache = createTestCache({ request: network.fetch });
    expect(cache.getDownloadCount()).toBe(0);

    await cache.get("https://cdn.example.com/a.jpg");
    expect(cache.getDownloadCount()).toBe(1);

    // Second request should be a cache hit
    await cache.get("https://cdn.example.com/a.jpg");
    expect(cache.getDownloadCount()).toBe(1);
  });

  it("tracks hit count", async () => {
    const network = createMockNetwork();
    network.onGet("https://cdn.example.com/a.jpg").respond({ body: "img" });

    const cache = createTestCache({ request: network.fetch });
    expect(cache.getHitCount()).toBe(0);

    await cache.get("https://cdn.example.com/a.jpg");
    expect(cache.getHitCount()).toBe(0); // first was a miss

    await cache.get("https://cdn.example.com/a.jpg");
    expect(cache.getHitCount()).toBe(1);
  });
});
