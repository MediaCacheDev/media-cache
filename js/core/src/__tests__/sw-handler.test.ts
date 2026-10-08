import { describe, it, expect } from "vitest";
import {
  parseRangeHeader,
  buildRangeResponse,
  cacheKeyToUrl,
  urlToCacheKey,
  keyToFilename,
  filenameToKey,
  parseInstanceTag,
} from "../sw/index.js";
import type { SWHandlerConfig } from "../sw/index.js";
import { appendInstanceTag } from "../media-cache.js";

// ─── parseRangeHeader ────────────────────────────────────────

describe("parseRangeHeader", () => {
  const FILE_SIZE = 10000;

  it("parses bytes=X-Y (both bounds)", () => {
    expect(parseRangeHeader("bytes=0-499", FILE_SIZE)).toEqual({ fromBytes: 0, toBytes: 499 });
  });

  it("parses bytes=X- (open-ended)", () => {
    expect(parseRangeHeader("bytes=5000-", FILE_SIZE)).toEqual({ fromBytes: 5000, toBytes: 9999 });
  });

  it("parses bytes=-Y (suffix / last Y bytes)", () => {
    expect(parseRangeHeader("bytes=-500", FILE_SIZE)).toEqual({ fromBytes: 9500, toBytes: 9999 });
  });

  it("suffix larger than file returns from start", () => {
    expect(parseRangeHeader("bytes=-20000", FILE_SIZE)).toEqual({ fromBytes: 0, toBytes: 9999 });
  });

  it("clamps end to fileSize - 1", () => {
    expect(parseRangeHeader("bytes=0-99999", FILE_SIZE)).toEqual({ fromBytes: 0, toBytes: 9999 });
  });

  it("returns null for start >= fileSize", () => {
    expect(parseRangeHeader("bytes=10000-", FILE_SIZE)).toBeNull();
  });

  it("returns null for start > end", () => {
    expect(parseRangeHeader("bytes=500-100", FILE_SIZE)).toBeNull();
  });

  it("returns null for empty range", () => {
    expect(parseRangeHeader("bytes=-", FILE_SIZE)).toBeNull();
  });

  it("returns null for malformed header", () => {
    expect(parseRangeHeader("chars=0-100", FILE_SIZE)).toBeNull();
    expect(parseRangeHeader("", FILE_SIZE)).toBeNull();
    expect(parseRangeHeader("bytes=abc-def", FILE_SIZE)).toBeNull();
  });

  it("returns null for bytes=-0 (zero-length suffix)", () => {
    expect(parseRangeHeader("bytes=-0", FILE_SIZE)).toBeNull();
  });

  it("handles single byte range", () => {
    expect(parseRangeHeader("bytes=0-0", FILE_SIZE)).toEqual({ fromBytes: 0, toBytes: 0 });
  });

  it("handles last byte", () => {
    expect(parseRangeHeader("bytes=9999-9999", FILE_SIZE)).toEqual({ fromBytes: 9999, toBytes: 9999 });
  });
});

// ─── buildRangeResponse ──────────────────────────────────────

describe("buildRangeResponse", () => {
  it("returns 206 with correct headers", async () => {
    const body = new Blob(["hello"]);
    const resp = buildRangeResponse(body, 0, 4, 100, "video/mp4");

    expect(resp.status).toBe(206);
    expect(resp.statusText).toBe("Partial Content");
    expect(resp.headers.get("Content-Range")).toBe("bytes 0-4/100");
    expect(resp.headers.get("Content-Length")).toBe("5");
    expect(resp.headers.get("Content-Type")).toBe("video/mp4");
    expect(resp.headers.get("Accept-Ranges")).toBe("bytes");
  });

  it("body is the passed blob", async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const body = new Blob([data]);
    const resp = buildRangeResponse(body, 10, 13, 1000, "application/octet-stream");

    const buf = await resp.arrayBuffer();
    expect(new Uint8Array(buf)).toEqual(data);
  });
});

// ─── cacheKeyToUrl / urlToCacheKey ─────────────────────────────────────

describe("keyToUrl / urlToKey", () => {
  it("strips http(s) scheme from mirror-layout URLs (the hierarchy is preserved as URL path segments)", () => {
    const cacheKey = "https://cdn.example.com/video.mp4";
    // The synthetic URL preserves the URL hierarchy as real path segments
    // so the Cache API can group entries by path. The scheme is intentionally
    // stripped - `urlToCacheKey` is documented as a listing helper, not a perfect
    // inverse of the original input string.
    expect(urlToCacheKey(cacheKeyToUrl(cacheKey))).toBe("cdn.example.com/video.mp4");
  });

  it("round-trips a key with special characters across path segments", () => {
    const cacheKey = "path/with spaces & symbols";
    // Each segment is percent-encoded individually so spaces / ampersands
    // round-trip cleanly. Query/fragment characters are not part of the
    // mirror-layout key shape and are dropped from `cacheKeyToUrl`'s input by
    // upstream `resolveCacheKey` (when `includeQueryString` is false).
    expect(urlToCacheKey(cacheKeyToUrl(cacheKey))).toBe(cacheKey);
  });

  it("round-trips unicode keys", () => {
    const cacheKey = "动画/视频.mp4";
    expect(urlToCacheKey(cacheKeyToUrl(cacheKey))).toBe(cacheKey);
  });

  it("produces a valid URL", () => {
    const url = cacheKeyToUrl("my-key");
    expect(() => new URL(url)).not.toThrow();
    expect(url).toContain("media-cache.internal");
  });
});

// ─── keyToFilename / filenameToKey ───────────────────────────

describe("keyToFilename / filenameToKey", () => {
  it("round-trips a simple key", () => {
    const cacheKey = "https://cdn.example.com/video.mp4";
    expect(filenameToKey(keyToFilename(cacheKey))).toBe(cacheKey);
  });

  it("round-trips a key with slashes", () => {
    const cacheKey = "path/to/deep/resource.bin";
    expect(filenameToKey(keyToFilename(cacheKey))).toBe(cacheKey);
  });

  it("round-trips unicode keys", () => {
    const cacheKey = "日本語/ファイル.mp4";
    expect(filenameToKey(keyToFilename(cacheKey))).toBe(cacheKey);
  });

  it("produces OPFS-safe filenames (no slashes or special chars)", () => {
    const filename = keyToFilename("https://example.com/path/file?q=1");
    expect(filename).not.toContain("/");
    expect(filename).not.toContain("+");
    expect(filename).not.toContain("=");
    expect(filename).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("round-trips empty string", () => {
    expect(filenameToKey(keyToFilename(""))).toBe("");
  });

  it("produces different filenames for different keys", () => {
    expect(keyToFilename("key-a")).not.toBe(keyToFilename("key-b"));
  });
});

// ─── parseInstanceTag ────────────────────────────────────────

describe("parseInstanceTag", () => {
  it("returns null instanceName when no __mc param", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg");
    expect(result.instanceName).toBeNull();
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg");
  });

  it("extracts __mc when it is the only param", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?__mc=images");
    expect(result.instanceName).toBe("images");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg");
  });

  it("extracts __mc and preserves other params", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?w=800&__mc=video&h=600");
    expect(result.instanceName).toBe("video");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg?w=800&h=600");
  });

  it("handles __mc as the first param among others", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?__mc=api&token=abc");
    expect(result.instanceName).toBe("api");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg?token=abc");
  });

  it("handles __mc as the last param", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?token=abc&__mc=media");
    expect(result.instanceName).toBe("media");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg?token=abc");
  });

  it("decodes encoded instance names", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?__mc=my%20cache");
    expect(result.instanceName).toBe("my cache");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg");
  });

  it("preserves fragment", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?__mc=images#section");
    expect(result.instanceName).toBe("images");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg#section");
  });

  it("preserves fragment with other params", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?w=800&__mc=images#top");
    expect(result.instanceName).toBe("images");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg?w=800#top");
  });

  it("returns null for URL with query but no __mc", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?w=800&h=600");
    expect(result.instanceName).toBeNull();
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg?w=800&h=600");
  });

  it("handles __mc with no value", () => {
    const result = parseInstanceTag("https://cdn.example.com/img.jpg?__mc");
    expect(result.instanceName).toBe("");
    expect(result.cleanUrl).toBe("https://cdn.example.com/img.jpg");
  });

  it("returns null cacheKey when no __mck param", () => {
    const result = parseInstanceTag("https://cdn.example.com/v.mp4?__mc=video");
    expect(result.cacheKey).toBeNull();
  });

  it("extracts __mck custom cache key and strips it", () => {
    const result = parseInstanceTag("https://cdn.example.com/v.mp4?__mck=video%3Aabc");
    expect(result.cacheKey).toBe("video:abc");
    expect(result.cleanUrl).toBe("https://cdn.example.com/v.mp4");
  });

  it("extracts both __mc and __mck and preserves other params", () => {
    const result = parseInstanceTag(
      "https://cdn.example.com/v.mp4?w=1&__mc=video&__mck=k%3A1&h=2",
    );
    expect(result.instanceName).toBe("video");
    expect(result.cacheKey).toBe("k:1");
    expect(result.cleanUrl).toBe("https://cdn.example.com/v.mp4?w=1&h=2");
  });

  it("parses __mck on the synthetic URL-less sentinel path", () => {
    const result = parseInstanceTag("/__mc-stream?__mck=video%3Aabc");
    expect(result.cacheKey).toBe("video:abc");
    expect(result.cleanUrl).toBe("/__mc-stream");
  });
});

// ─── appendInstanceTag ───────────────────────────────────────

describe("appendInstanceTag", () => {
  it("appends to bare URL", () => {
    expect(appendInstanceTag("https://cdn.com/img.jpg", "images")).toBe(
      "https://cdn.com/img.jpg?__mc=images",
    );
  });

  it("appends to URL with existing query string", () => {
    expect(appendInstanceTag("https://cdn.com/img.jpg?w=800", "images")).toBe(
      "https://cdn.com/img.jpg?w=800&__mc=images",
    );
  });

  it("preserves fragment", () => {
    expect(appendInstanceTag("https://cdn.com/img.jpg#top", "images")).toBe(
      "https://cdn.com/img.jpg?__mc=images#top",
    );
  });

  it("preserves existing QS and fragment", () => {
    expect(appendInstanceTag("https://cdn.com/img.jpg?w=800#top", "media")).toBe(
      "https://cdn.com/img.jpg?w=800&__mc=media#top",
    );
  });

  it("encodes special characters in name", () => {
    const result = appendInstanceTag("https://cdn.com/img.jpg", "my cache");
    expect(result).toBe("https://cdn.com/img.jpg?__mc=my%20cache");
  });

  it("round-trips with parseInstanceTag", () => {
    const tagged = appendInstanceTag("https://cdn.com/img.jpg?w=800", "video");
    const { instanceName, cleanUrl } = parseInstanceTag(tagged);
    expect(instanceName).toBe("video");
    expect(cleanUrl).toBe("https://cdn.com/img.jpg?w=800");
  });

  it("round-trips with fragment", () => {
    const tagged = appendInstanceTag("https://cdn.com/page#section", "api");
    const { instanceName, cleanUrl } = parseInstanceTag(tagged);
    expect(instanceName).toBe("api");
    expect(cleanUrl).toBe("https://cdn.com/page#section");
  });
});

// ─── excludePatterns type contract ────────────────────────────────

describe("excludePatterns config", () => {
  it("SWHandlerConfig accepts excludePatterns as string[]", () => {
    const config: SWHandlerConfig = {
      cacheName: "mc",
      urlPatterns: [/^https:\/\/cdn\.example\.com/],
      excludePatterns: ["https://cdn.example.com/api/"],
    };
    expect(config.excludePatterns).toHaveLength(1);
  });

  it("SWHandlerConfig accepts excludePatterns as RegExp[]", () => {
    const config: SWHandlerConfig = {
      cacheName: "mc",
      excludePatterns: [/\/api\//, /\/auth\//],
    };
    expect(config.excludePatterns).toHaveLength(2);
  });

  it("SWHandlerConfig accepts mixed string and RegExp excludePatterns", () => {
    const config: SWHandlerConfig = {
      cacheName: "mc",
      excludePatterns: ["https://cdn.example.com/api/", /\.json$/],
    };
    expect(config.excludePatterns).toHaveLength(2);
  });

  it("SWHandlerConfig works without excludePatterns", () => {
    const config: SWHandlerConfig = {
      cacheName: "mc",
    };
    expect(config.excludePatterns).toBeUndefined();
  });
});

// ─── matchesPatterns logic (same algorithm as handler uses) ─────

function matchesPatterns(url: string, patterns?: (string | RegExp)[]): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((p) =>
    typeof p === "string" ? url.startsWith(p) : p.test(url),
  );
}

describe("matchesPatterns + excludePatterns behavior", () => {
  const includePatterns = [/^https:\/\/cdn\.example\.com/];
  const excludePatterns: (string | RegExp)[] = [
    "https://cdn.example.com/api/",
    /\/auth\//,
  ];

  function shouldIntercept(url: string): boolean {
    if (!matchesPatterns(url, includePatterns)) return false;
    if (excludePatterns.length > 0 && matchesPatterns(url, excludePatterns)) return false;
    return true;
  }

  it("intercepts matching CDN URL", () => {
    expect(shouldIntercept("https://cdn.example.com/images/hero.jpg")).toBe(true);
  });

  it("does NOT intercept excluded API path", () => {
    expect(shouldIntercept("https://cdn.example.com/api/users")).toBe(false);
  });

  it("does NOT intercept excluded auth path", () => {
    expect(shouldIntercept("https://cdn.example.com/auth/callback")).toBe(false);
  });

  it("does NOT intercept non-matching URL", () => {
    expect(shouldIntercept("https://other.example.com/image.jpg")).toBe(false);
  });

  it("intercepts CDN URL not matching any exclude pattern", () => {
    expect(shouldIntercept("https://cdn.example.com/videos/movie.mp4")).toBe(true);
  });
});
