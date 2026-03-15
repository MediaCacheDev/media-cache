import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  parseSignedUrlExpiry,
  isSignedUrlExpired,
  normalizeResolverResult,
} from "../signed-url.js";

describe("parseSignedUrlExpiry", () => {
  it("parses AWS S3 signed URL expiry", () => {
    const url =
      "https://bucket.s3.amazonaws.com/file.jpg?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600&X-Amz-Signature=abc";
    const expiry = parseSignedUrlExpiry(url);
    const expected = new Date("2023-12-15T12:00:00Z").getTime() + 3600 * 1000;
    expect(expiry).toBe(expected);
  });

  it("parses Google Cloud Storage signed URL expiry", () => {
    const url =
      "https://storage.googleapis.com/bucket/file.jpg?X-Goog-Date=20231215T120000Z&X-Goog-Expires=7200";
    const expiry = parseSignedUrlExpiry(url);
    const expected = new Date("2023-12-15T12:00:00Z").getTime() + 7200 * 1000;
    expect(expiry).toBe(expected);
  });

  it("parses Azure SAS token expiry", () => {
    const url =
      "https://account.blob.core.windows.net/container/file.jpg?se=2023-12-15T13:00:00Z&sig=abc";
    const expiry = parseSignedUrlExpiry(url);
    expect(expiry).toBe(new Date("2023-12-15T13:00:00Z").getTime());
  });

  it("parses Cloudflare/generic exp parameter", () => {
    const url =
      "https://cdn.example.com/file.jpg?exp=1702648800";
    const expiry = parseSignedUrlExpiry(url);
    expect(expiry).toBe(1702648800 * 1000);
  });

  it("returns undefined for URLs without expiry info", () => {
    expect(parseSignedUrlExpiry("https://cdn.example.com/file.jpg")).toBeUndefined();
  });

  it("returns undefined for non-URL strings", () => {
    expect(parseSignedUrlExpiry("not-a-url")).toBeUndefined();
  });
});

describe("isSignedUrlExpired", () => {
  it("returns false when expiresAt is null", () => {
    expect(isSignedUrlExpired(null)).toBe(false);
  });

  it("returns false when expiresAt is undefined", () => {
    expect(isSignedUrlExpired(undefined)).toBe(false);
  });

  it("returns false when expiry is far in the future", () => {
    expect(isSignedUrlExpired(Date.now() + 600_000)).toBe(false);
  });

  it("returns true when expiry is in the past", () => {
    expect(isSignedUrlExpired(Date.now() - 1000)).toBe(true);
  });

  it("returns true when within 30s buffer of expiry", () => {
    expect(isSignedUrlExpired(Date.now() + 15_000)).toBe(true);
  });

  it("returns false when just beyond 30s buffer", () => {
    expect(isSignedUrlExpired(Date.now() + 60_000)).toBe(false);
  });
});

describe("normalizeResolverResult", () => {
  it("wraps string result into SignedUrlResult", () => {
    const result = normalizeResolverResult("https://cdn.example.com/file.jpg");
    expect(result.url).toBe("https://cdn.example.com/file.jpg");
    expect(result.expiresAt).toBeUndefined();
  });

  it("preserves object result with expiresAt", () => {
    const result = normalizeResolverResult({
      url: "https://cdn.example.com/file.jpg",
      expiresAt: 1702648800000,
    });
    expect(result.url).toBe("https://cdn.example.com/file.jpg");
    expect(result.expiresAt).toBe(1702648800000);
  });

  it("auto-parses expiry from AWS-style signed URL string", () => {
    const url =
      "https://bucket.s3.amazonaws.com/file.jpg?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600";
    const result = normalizeResolverResult(url);
    const expected = new Date("2023-12-15T12:00:00Z").getTime() + 3600 * 1000;
    expect(result.expiresAt).toBe(expected);
  });

  it("auto-parses expiry from object result without explicit expiresAt", () => {
    const url =
      "https://bucket.s3.amazonaws.com/file.jpg?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600";
    const result = normalizeResolverResult({ url });
    const expected = new Date("2023-12-15T12:00:00Z").getTime() + 3600 * 1000;
    expect(result.expiresAt).toBe(expected);
  });

  it("explicit expiresAt takes precedence over auto-parsed", () => {
    const url =
      "https://bucket.s3.amazonaws.com/file.jpg?X-Amz-Date=20231215T120000Z&X-Amz-Expires=3600";
    const result = normalizeResolverResult({ url, expiresAt: 999999 });
    expect(result.expiresAt).toBe(999999);
  });
});
