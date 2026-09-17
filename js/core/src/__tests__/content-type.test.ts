import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { MediaCache, StorageWriteOptions } from "../types.js";

const PNG_BODY = new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer as ArrayBuffer;
const JSON_BODY = new TextEncoder().encode('{"ok":true}').buffer as ArrayBuffer;

function createTypedFetcher(body: ArrayBuffer, contentType: string) {
  return vi.fn(async () =>
    new Response(body, {
      status: 200,
      headers: {
        "Content-Length": String(body.byteLength),
        "Content-Type": contentType,
      },
    }),
  );
}

// ─── Storage spy that records write options ──────────────────────────

class SpyStorageAdapter extends MemoryStorageAdapter {
  public writeCalls: { key: string; size: number; options?: StorageWriteOptions }[] = [];

  async write(key: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
    this.writeCalls.push({ key, size: data.byteLength, options });
    return super.write(key, data);
  }

  writeCallFor(keySubstring: string) {
    return this.writeCalls.find((c) => c.key.includes(keySubstring));
  }
}

// ─── Metadata contentType ────────────────────────────────────────────

describe("Content-Type preservation", () => {
  let storage: SpyStorageAdapter;
  let cache: MediaCache;

  describe("metadata records contentType from network response", () => {
    it("stores image/png contentType in metadata", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(PNG_BODY, "image/png");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/logo.png");

      expect(result.metadata.contentType).toBe("image/png");
    });

    it("stores application/json contentType in metadata", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(JSON_BODY, "application/json");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/data.json");

      expect(result.metadata.contentType).toBe("application/json");
    });

    it("stores Content-Type with charset in metadata", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(JSON_BODY, "text/html; charset=utf-8");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/page.html");

      expect(result.metadata.contentType).toBe("text/html; charset=utf-8");
    });

    it("stores contentType in headers map too", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(PNG_BODY, "image/webp");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/photo.webp");

      expect(result.metadata.headers["Content-Type"]).toBe("image/webp");
    });
  });

  // ─── storage.write() receives contentType option ────────────────────

  describe("storage.write() receives contentType option", () => {
    beforeEach(() => {
      storage = new SpyStorageAdapter();
    });

    it("passes contentType to storage.write when server sends Content-Type", async () => {
      const fetcher = createTypedFetcher(PNG_BODY, "image/png");
      cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://cdn.example.com/logo.png");

      const call = storage.writeCallFor("logo.png");
      expect(call).toBeDefined();
      expect(call!.options?.contentType).toBe("image/png");
    });

    it("passes video/mp4 to storage.write", async () => {
      const body = new Uint8Array([0, 0, 0, 1]).buffer as ArrayBuffer;
      const fetcher = createTypedFetcher(body, "video/mp4");
      cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://cdn.example.com/clip.mp4");

      const call = storage.writeCallFor("clip.mp4");
      expect(call).toBeDefined();
      expect(call!.options?.contentType).toBe("video/mp4");
    });

    it("omits contentType option when server sends no Content-Type", async () => {
      const body = new Uint8Array([1, 2, 3]).buffer as ArrayBuffer;
      const fetcher = vi.fn(async () =>
        new Response(body, { status: 200, headers: { "Content-Length": "3" } }),
      );
      cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://cdn.example.com/mystery.bin");

      const call = storage.writeCallFor("mystery.bin");
      expect(call).toBeDefined();
      expect(call!.options).toBeUndefined();
    });
  });

  // ─── SW generic storage serving ────────────────────────────────────

  describe("SW serveFromGenericStorage equivalent", () => {
    it("uses readContentType when the adapter supports it", async () => {
      const adapter = {
        read: vi.fn(async (_key: string) => PNG_BODY),
        readContentType: vi.fn(async (_key: string) => "image/png"),
      };

      const data = await adapter.read("key");
      const ct = adapter.readContentType
        ? await adapter.readContentType("key")
        : null;
      const contentType = ct ?? "application/octet-stream";
      const response = new Response(data, {
        status: 200,
        headers: { "Content-Type": contentType, "Content-Length": String(data!.byteLength) },
      });

      expect(response.headers.get("Content-Type")).toBe("image/png");
    });

    it("falls back to application/octet-stream without readContentType", async () => {
      const adapter = {
        read: vi.fn(async (_key: string) => PNG_BODY),
      };

      const data = await adapter.read("key");
      const ct = "readContentType" in adapter
        ? await (adapter as any).readContentType("key")
        : null;
      const contentType = ct ?? "application/octet-stream";
      const response = new Response(data, {
        status: 200,
        headers: { "Content-Type": contentType, "Content-Length": String(data!.byteLength) },
      });

      expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    });
  });

  // ─── CachedMedia body methods (.data/.text/.json) ──────────────────

  describe("CachedMedia .data(), .text(), .json()", () => {
    it(".data() returns raw ArrayBuffer", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(PNG_BODY, "image/png");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/logo.png");
      const buf = await result.data();

      expect(buf).toBeInstanceOf(ArrayBuffer);
      expect(new Uint8Array(buf)).toEqual(new Uint8Array(PNG_BODY));
    });

    it(".text() returns UTF-8 string", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(JSON_BODY, "application/json");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/data.json");
      const text = await result.text();

      expect(text).toBe('{"ok":true}');
    });

    it(".json() parses body as JSON", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(JSON_BODY, "application/json");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/data.json");
      const parsed = await result.json<{ ok: boolean }>();

      expect(parsed).toEqual({ ok: true });
    });

    it("fresh download .data() uses pre-seeded data - no extra storage.read()", async () => {
      storage = new SpyStorageAdapter();
      const readSpy = vi.spyOn(storage, "read");
      const fetcher = createTypedFetcher(JSON_BODY, "application/json");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/lazy.json");
      const readsBefore = readSpy.mock.calls.length;

      await result.text();
      expect(readSpy.mock.calls.length).toBe(readsBefore);
    });

    it("repeated calls return the same cached promise", async () => {
      storage = new SpyStorageAdapter();
      const readSpy = vi.spyOn(storage, "read");
      const fetcher = createTypedFetcher(JSON_BODY, "text/plain");
      cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/repeat.txt");
      const t1 = await result.text();
      const callsAfterFirst = readSpy.mock.calls.length;
      const t2 = await result.text();

      expect(t1).toBe(t2);
      expect(readSpy.mock.calls.length).toBe(callsAfterFirst);
    });

    it("works on cached results too", async () => {
      storage = new SpyStorageAdapter();
      const fetcher = createTypedFetcher(JSON_BODY, "application/json");
      cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/data.json");
      const cached = await cache.get("https://api.example.com/data.json");

      expect(cached.fromCache).toBe(true);
      const parsed = await cached.json();
      expect(parsed).toEqual({ ok: true });
    });
  });
});
