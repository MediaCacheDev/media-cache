import { describe, it, expect } from "vitest";
import {
  parseRangeHeader,
  buildRangeResponse,
  keyToUrl,
  urlToKey,
  keyToFilename,
  filenameToKey,
} from "../sw/index.js";

// ─── parseRangeHeader ────────────────────────────────────────

describe("parseRangeHeader", () => {
  const FILE_SIZE = 10000;

  it("parses bytes=X-Y (both bounds)", () => {
    expect(parseRangeHeader("bytes=0-499", FILE_SIZE)).toEqual({ start: 0, end: 499 });
  });

  it("parses bytes=X- (open-ended)", () => {
    expect(parseRangeHeader("bytes=5000-", FILE_SIZE)).toEqual({ start: 5000, end: 9999 });
  });

  it("parses bytes=-Y (suffix / last Y bytes)", () => {
    expect(parseRangeHeader("bytes=-500", FILE_SIZE)).toEqual({ start: 9500, end: 9999 });
  });

  it("suffix larger than file returns from start", () => {
    expect(parseRangeHeader("bytes=-20000", FILE_SIZE)).toEqual({ start: 0, end: 9999 });
  });

  it("clamps end to fileSize - 1", () => {
    expect(parseRangeHeader("bytes=0-99999", FILE_SIZE)).toEqual({ start: 0, end: 9999 });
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
    expect(parseRangeHeader("bytes=0-0", FILE_SIZE)).toEqual({ start: 0, end: 0 });
  });

  it("handles last byte", () => {
    expect(parseRangeHeader("bytes=9999-9999", FILE_SIZE)).toEqual({ start: 9999, end: 9999 });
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

// ─── keyToUrl / urlToKey ─────────────────────────────────────

describe("keyToUrl / urlToKey", () => {
  it("round-trips a simple key", () => {
    const key = "https://cdn.example.com/video.mp4";
    expect(urlToKey(keyToUrl(key))).toBe(key);
  });

  it("round-trips a key with special characters", () => {
    const key = "path/with spaces & symbols?query=1#hash";
    expect(urlToKey(keyToUrl(key))).toBe(key);
  });

  it("round-trips unicode keys", () => {
    const key = "动画/视频.mp4";
    expect(urlToKey(keyToUrl(key))).toBe(key);
  });

  it("produces a valid URL", () => {
    const url = keyToUrl("my-key");
    expect(() => new URL(url)).not.toThrow();
    expect(url).toContain("media-cache.internal");
  });
});

// ─── keyToFilename / filenameToKey ───────────────────────────

describe("keyToFilename / filenameToKey", () => {
  it("round-trips a simple key", () => {
    const key = "https://cdn.example.com/video.mp4";
    expect(filenameToKey(keyToFilename(key))).toBe(key);
  });

  it("round-trips a key with slashes", () => {
    const key = "path/to/deep/resource.bin";
    expect(filenameToKey(keyToFilename(key))).toBe(key);
  });

  it("round-trips unicode keys", () => {
    const key = "日本語/ファイル.mp4";
    expect(filenameToKey(keyToFilename(key))).toBe(key);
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
