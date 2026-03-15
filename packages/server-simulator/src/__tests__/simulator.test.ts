import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSimulator } from "../simulator.js";
import { signUrl } from "../signed-urls.js";
import { handleRangeRequest } from "../range-responses.js";
import { computeLatency } from "../latency.js";
import { buildHeaders } from "../headers.js";
import { validateSignedUrl } from "../signed-urls.js";

// ─── Latency ────────────────────────────────────────────

describe("computeLatency", () => {
  it("returns 0 when no config", () => {
    expect(computeLatency()).toBe(0);
    expect(computeLatency(undefined)).toBe(0);
  });

  it("returns fixed delay", () => {
    expect(computeLatency({ fixedMs: 100 })).toBe(100);
  });

  it("returns value between min and max", () => {
    for (let i = 0; i < 20; i++) {
      const v = computeLatency({ minMs: 10, maxMs: 50 });
      expect(v).toBeGreaterThanOrEqual(10);
      expect(v).toBeLessThanOrEqual(50);
    }
  });
});

// ─── Headers ────────────────────────────────────────────

describe("buildHeaders", () => {
  it("includes Content-Type and Content-Length", () => {
    const h = buildHeaders(undefined, {
      contentType: "video/mp4",
      contentLength: 1024,
    });
    expect(h["Content-Type"]).toBe("video/mp4");
    expect(h["Content-Length"]).toBe("1024");
  });

  it("applies Cache-Control from config", () => {
    const h = buildHeaders(
      { cacheControl: "max-age=3600" },
      { contentLength: 10 }
    );
    expect(h["Cache-Control"]).toBe("max-age=3600");
  });

  it("generates ETag when etag=true", () => {
    const h = buildHeaders({ etag: true }, { etag: "abc123" });
    expect(h["ETag"]).toBe('"abc123"');
  });

  it("uses custom ETag string", () => {
    const h = buildHeaders({ etag: '"custom"' }, {});
    expect(h["ETag"]).toBe('"custom"');
  });

  it("includes Accept-Ranges by default", () => {
    const h = buildHeaders(undefined, {});
    expect(h["Accept-Ranges"]).toBe("bytes");
  });

  it("includes custom headers", () => {
    const h = buildHeaders(
      { customHeaders: { "X-Custom": "value" } },
      {}
    );
    expect(h["X-Custom"]).toBe("value");
  });
});

// ─── Range Responses ────────────────────────────────────

describe("handleRangeRequest", () => {
  const body = new Uint8Array(1000);
  for (let i = 0; i < 1000; i++) body[i] = i % 256;
  const fullBody = body.buffer as ArrayBuffer;

  it("returns 200 with full body when no range header", () => {
    const result = handleRangeRequest(undefined, fullBody, "video/mp4");
    expect(result.status).toBe(200);
    expect(result.body.byteLength).toBe(1000);
  });

  it("returns 206 for valid byte range", () => {
    const result = handleRangeRequest("bytes=0-99", fullBody, "video/mp4");
    expect(result.status).toBe(206);
    expect(result.body.byteLength).toBe(100);
    expect(result.headers["Content-Range"]).toBe("bytes 0-99/1000");
  });

  it("handles open-ended range", () => {
    const result = handleRangeRequest("bytes=900-", fullBody, "video/mp4");
    expect(result.status).toBe(206);
    expect(result.body.byteLength).toBe(100);
    expect(result.headers["Content-Range"]).toBe("bytes 900-999/1000");
  });

  it("handles suffix range", () => {
    const result = handleRangeRequest("bytes=-200", fullBody, "video/mp4");
    expect(result.status).toBe(206);
    expect(result.body.byteLength).toBe(200);
    expect(result.headers["Content-Range"]).toBe("bytes 800-999/1000");
  });

  it("returns 416 for out-of-range request", () => {
    const result = handleRangeRequest("bytes=1500-2000", fullBody, "video/mp4");
    expect(result.status).toBe(416);
  });

  it("returns 416 for invalid range format", () => {
    const result = handleRangeRequest("bytes=abc", fullBody, "video/mp4");
    expect(result.status).toBe(416);
  });
});

// ─── Signed URLs ────────────────────────────────────────

describe("signed URLs", () => {
  const secret = "test-secret-key";

  it("generates and validates a signed URL", () => {
    const signed = signUrl("/media/video.mp4", { secret, ttlSeconds: 3600 });
    expect(signed).toContain("exp=");
    expect(signed).toContain("sig=");

    const result = validateSignedUrl(signed, { secret });
    expect(result.valid).toBe(true);
    expect(result.expired).toBe(false);
    expect(result.path).toBe("/media/video.mp4");
  });

  it("rejects expired signed URL", () => {
    const signed = signUrl("/media/video.mp4", { secret, ttlSeconds: -1 });
    const result = validateSignedUrl(signed, { secret });
    expect(result.valid).toBe(false);
    expect(result.expired).toBe(true);
  });

  it("rejects tampered signature", () => {
    const signed = signUrl("/media/video.mp4", { secret, ttlSeconds: 3600 });
    const tampered = signed.replace(/sig=[^&]+/, "sig=tampered");
    const result = validateSignedUrl(tampered, { secret });
    expect(result.valid).toBe(false);
  });

  it("uses custom parameter names", () => {
    const cfg = { secret, ttlSeconds: 3600, signatureParam: "token", expiryParam: "expires" };
    const signed = signUrl("/media/video.mp4", cfg);
    expect(signed).toContain("expires=");
    expect(signed).toContain("token=");

    const result = validateSignedUrl(signed, cfg);
    expect(result.valid).toBe(true);
  });
});

// ─── Full Simulator ─────────────────────────────────────

describe("createSimulator", () => {
  const assets = [
    { path: "/media/video.mp4", size: 5000, contentType: "video/mp4" },
    { path: "/media/image.jpg", size: 2000, contentType: "image/jpeg" },
  ];

  it("returns 404 for unknown asset", async () => {
    const sim = createSimulator({ assets });
    const resp = await sim.handleRequest({ url: "https://cdn.test/unknown" });
    expect(resp.status).toBe(404);
  });

  it("returns 200 for known asset", async () => {
    const sim = createSimulator({ assets });
    const resp = await sim.handleRequest({ url: "https://cdn.test/media/video.mp4" });
    expect(resp.status).toBe(200);
    expect(resp.headers["Content-Type"]).toBe("video/mp4");
    expect((resp.body as ArrayBuffer).byteLength).toBe(5000);
  });

  it("returns 206 for range request", async () => {
    const sim = createSimulator({ assets });
    const resp = await sim.handleRequest({
      url: "https://cdn.test/media/video.mp4",
      headers: { range: "bytes=0-499" },
    });
    expect(resp.status).toBe(206);
    expect((resp.body as ArrayBuffer).byteLength).toBe(500);
    expect(resp.headers["Content-Range"]).toBe("bytes 0-499/5000");
  });

  it("handles conditional requests (304)", async () => {
    const sim = createSimulator({
      assets,
      headers: { etag: true },
    });

    const resp1 = await sim.handleRequest({ url: "https://cdn.test/media/video.mp4" });
    const etag = resp1.headers["ETag"];
    expect(etag).toBeDefined();

    const resp2 = await sim.handleRequest({
      url: "https://cdn.test/media/video.mp4",
      headers: { "if-none-match": etag },
    });
    expect(resp2.status).toBe(304);
  });

  it("applies signed URL validation", async () => {
    const signedUrlConfig = { secret: "s3cret", ttlSeconds: 3600 };
    const sim = createSimulator({ assets, signedUrl: signedUrlConfig });

    // Unsigned request
    const resp1 = await sim.handleRequest({ url: "https://cdn.test/media/video.mp4" });
    expect(resp1.status).toBe(401);

    // Signed request
    const signed = signUrl("/media/video.mp4", signedUrlConfig);
    const resp2 = await sim.handleRequest({ url: `https://cdn.test${signed}` });
    expect(resp2.status).toBe(200);
  });

  it("rejects expired signed URLs with 403", async () => {
    const signedUrlConfig = { secret: "s3cret", ttlSeconds: -1 };
    const sim = createSimulator({ assets, signedUrl: signedUrlConfig });

    const signed = signUrl("/media/video.mp4", signedUrlConfig);
    const resp = await sim.handleRequest({ url: `https://cdn.test${signed}` });
    expect(resp.status).toBe(403);
  });

  it("addAsset and removeAsset work", async () => {
    const sim = createSimulator();
    sim.addAsset({ path: "/dynamic.bin", size: 100 });

    const resp = await sim.handleRequest({ url: "https://cdn.test/dynamic.bin" });
    expect(resp.status).toBe(200);
    expect((resp.body as ArrayBuffer).byteLength).toBe(100);

    sim.removeAsset("/dynamic.bin");
    const resp2 = await sim.handleRequest({ url: "https://cdn.test/dynamic.bin" });
    expect(resp2.status).toBe(404);
  });

  it("listAssets returns registered paths", () => {
    const sim = createSimulator({ assets });
    expect(sim.listAssets()).toEqual(["/media/video.mp4", "/media/image.jpg"]);
  });

  it("forced error status overrides normal handling", async () => {
    const sim = createSimulator({
      assets,
      errors: { forceStatus: 500 },
    });
    const resp = await sim.handleRequest({ url: "https://cdn.test/media/video.mp4" });
    expect(resp.status).toBe(500);
  });

  it("returns throttled ReadableStream when throttle config is set", async () => {
    const sim = createSimulator({
      assets: [{ path: "/small.bin", size: 100 }],
      throttle: { bytesPerSecond: 100000, chunkSize: 50 },
    });

    const resp = await sim.handleRequest({ url: "https://cdn.test/small.bin" });
    expect(resp.status).toBe(200);
    expect(resp.body).toBeInstanceOf(ReadableStream);

    // Read all chunks
    const reader = (resp.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    expect(total).toBe(100);
  });
});
