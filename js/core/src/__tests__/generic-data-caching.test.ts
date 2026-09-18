// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMediaCache, MemoryStorageAdapter } from "../index.js";
import type { MediaCache, CacheEntry, Fetcher } from "../types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function jsonFetcher(data: unknown) {
  const body = JSON.stringify(data);
  const bytes = encoder.encode(body);
  return vi.fn<Fetcher>(async () =>
    new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(bytes.byteLength),
      },
    })
  );
}

function textFetcher(text: string, contentType = "text/plain; charset=utf-8") {
  const bytes = encoder.encode(text);
  return vi.fn(async () =>
    new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
      },
    })
  );
}

describe("Generic data caching", () => {
  let storage: MemoryStorageAdapter;

  beforeEach(() => {
    storage = new MemoryStorageAdapter();
  });

  describe("JSON round-trip via get()", () => {
    it("stores and returns JSON data with correct Content-Type", async () => {
      const payload = { users: [{ id: 1, name: "Alice" }] };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      const handle = cache.get("https://api.example.com/users");
      const result = await handle;

      expect(result.status).toBe("downloaded");
      expect(result.metadata.contentType).toBe("application/json; charset=utf-8");

      const raw = await storage.read("mediacache::" + result.metadata.key);
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(decoder.decode(raw!));
      expect(parsed).toEqual(payload);
    });

    it("serves JSON from cache on second request", async () => {
      const payload = { count: 42 };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/count");
      const result2 = await cache.get("https://api.example.com/count");

      expect(result2.status).toBe("cached");
      expect(result2.fromCache).toBe(true);
      expect(result2.metadata.contentType).toBe("application/json; charset=utf-8");
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it("preserves Content-Type header in metadata.headers", async () => {
      const fetcher = jsonFetcher({ ok: true });
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/health");
      expect(result.metadata.headers?.["Content-Type"]).toBe(
        "application/json; charset=utf-8"
      );
    });
  });

  describe("text round-trip via get()", () => {
    it("stores text/plain with correct Content-Type", async () => {
      const fetcher = textFetcher("Hello, world!");
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/greeting.txt");
      expect(result.metadata.contentType).toBe("text/plain; charset=utf-8");

      const raw = await storage.read("mediacache::" + result.metadata.key);
      expect(decoder.decode(raw!)).toBe("Hello, world!");
    });

    it("handles text/html", async () => {
      const html = "<h1>Hello</h1>";
      const fetcher = textFetcher(html, "text/html; charset=utf-8");
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/page.html");
      expect(result.metadata.contentType).toBe("text/html; charset=utf-8");
    });
  });

  describe("put() for arbitrary data", () => {
    it("stores and retrieves raw ArrayBuffer", async () => {
      const fetcher = vi.fn(async () => new Response(null, { status: 404 }));
      const cache = createMediaCache({ storage, request: fetcher });

      const data = encoder.encode('{"manual":true}');
      const key = await cache.put("manual://data", data.buffer as ArrayBuffer);
      expect(key).toBeTruthy();

      const raw = await storage.read("mediacache::" + key);
      expect(raw).not.toBeNull();
      expect(JSON.parse(decoder.decode(raw!))).toEqual({ manual: true });
    });

    it("put() entry appears in list()", async () => {
      const fetcher = vi.fn();
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.put("manual://item", encoder.encode("test").buffer as ArrayBuffer);
      const entries = await cache.list();
      expect(entries.length).toBe(1);
      expect(entries[0].url).toBe("manual://item");
    });

    it("put() stores correct size", async () => {
      const fetcher = vi.fn();
      const cache = createMediaCache({ storage, request: fetcher });

      const body = encoder.encode("some-data-here");
      await cache.put("manual://sized", body.buffer as ArrayBuffer);
      const entries = await cache.list();
      expect(entries[0].size).toBe(body.byteLength);
    });

    it("put() contentType defaults to null (not set via put API)", async () => {
      const fetcher = vi.fn();
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.put("manual://no-ct", encoder.encode("x").buffer as ArrayBuffer);
      const entries = await cache.list();
      expect(entries[0].contentType).toBeNull();
    });
  });

  describe("strategy per-request overrides", () => {
    it("network-only does not cache the response", async () => {
      const fetcher = jsonFetcher({ fresh: true });
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/live", {
        strategy: "network-only",
      });
      expect(result.status).toBe("downloaded");

      const entries = await cache.list();
      expect(entries.length).toBe(0);
    });

    it("cache-first falls back to network when not cached", async () => {
      const fetcher = jsonFetcher({ data: 1 });
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/data", {
        strategy: "cache-first",
      });
      expect(result.status).toBe("downloaded");
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it("cache-only rejects when not cached", async () => {
      const fetcher = jsonFetcher({ x: 1 });
      const cache = createMediaCache({ storage, request: fetcher });

      await expect(
        cache.get("https://api.example.com/missing", { strategy: "cache-only" })
      ).rejects.toMatchObject({ code: "CACHE_ONLY_MISS" });
    });

    it("per-request strategy overrides default", async () => {
      const fetcher = jsonFetcher({ ok: true });
      const cache = createMediaCache({
        storage,
        request: fetcher,
        defaultStrategy: "cache-first",
      });

      await cache.get("https://api.example.com/a");
      expect(fetcher).toHaveBeenCalledTimes(1);

      await cache.get("https://api.example.com/a", { strategy: "network-first" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
  });

  describe("per-request headers forwarding", () => {
    it("passes custom headers to the fetcher", async () => {
      const fetcher = jsonFetcher({ authed: true });
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/me", {
        headers: { Authorization: "Bearer tok123" },
      });

      const call = fetcher.mock.calls[0];
      const reqInit = call[1] as RequestInit;
      const headers = reqInit.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer tok123");
    });
  });

  describe("tags and TTL on generic data", () => {
    it("supports tags for get()", async () => {
      const fetcher = jsonFetcher({ tagged: true });
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/tagged", { tags: ["api", "v1"] });
      const entries = await cache.list();
      expect(entries[0].tags).toEqual(["api", "v1"]);
    });

    it("supports TTL for put()", async () => {
      const fetcher = vi.fn();
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.put("manual://ttl", encoder.encode("x").buffer as ArrayBuffer, {
        ttl: 60,
      });
      const entries = await cache.list();
      expect(entries[0].expiresAt).toBeGreaterThan(Date.now());
    });
  });

  describe("list() returns top-level entries only", () => {
    it("lists fetched generic data entries", async () => {
      const fetcher = jsonFetcher({ x: 1 });
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/a");
      await cache.get("https://api.example.com/b");

      const entries = await cache.list();
      expect(entries.length).toBe(2);
      const urls = entries.map((e: CacheEntry) => e.url);
      expect(urls).toContain("https://api.example.com/a");
      expect(urls).toContain("https://api.example.com/b");
    });
  });

  // ─── CachedMedia body methods (.data / .text / .json) ──────────────

  describe("CachedMedia body methods", () => {
    it(".json() parses JSON response", async () => {
      const payload = { users: [{ id: 1 }], total: 1 };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/users");
      const parsed = await result.json<{ users: { id: number }[]; total: number }>();

      expect(parsed).toEqual(payload);
    });

    it(".text() returns UTF-8 string", async () => {
      const fetcher = textFetcher("Hello, world!");
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/greeting.txt");
      const text = await result.text();

      expect(text).toBe("Hello, world!");
    });

    it(".data() returns raw ArrayBuffer", async () => {
      const fetcher = textFetcher("binary-ish");
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/raw.bin");
      const buf = await result.data();

      expect(buf).toBeInstanceOf(ArrayBuffer);
      expect(decoder.decode(buf)).toBe("binary-ish");
    });

    it(".json() works on cache hit", async () => {
      const payload = { cached: true };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/data");
      const cached = await cache.get("https://api.example.com/data");

      expect(cached.fromCache).toBe(true);
      expect(await cached.json()).toEqual(payload);
    });

    it("fresh download .json() uses pre-seeded data - no extra storage.read()", async () => {
      const fetcher = jsonFetcher({ lazy: true });
      const cache = createMediaCache({ storage, request: fetcher });
      const readSpy = vi.spyOn(storage, "read");

      const result = await cache.get("https://api.example.com/lazy");
      const readsBefore = readSpy.mock.calls.length;

      await result.json();
      expect(readSpy.mock.calls.length).toBe(readsBefore);
    });

    it("repeated .text() reuses cached promise (single storage read)", async () => {
      const fetcher = textFetcher("once");
      const cache = createMediaCache({ storage, request: fetcher });
      const readSpy = vi.spyOn(storage, "read");

      const result = await cache.get("https://cdn.example.com/once.txt");
      await result.text();
      const readsAfterFirst = readSpy.mock.calls.length;

      const t2 = await result.text();
      expect(t2).toBe("once");
      expect(readSpy.mock.calls.length).toBe(readsAfterFirst);
    });

    it("network-only .json() reads from response, not storage", async () => {
      const payload = { net: "only" };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/live", {
        strategy: "network-only",
      });

      expect(result.status).toBe("downloaded");
      expect(await result.json()).toEqual(payload);
    });

    it(".json() with complex nested data", async () => {
      const payload = {
        items: [{ id: 1, tags: ["a", "b"] }, { id: 2, tags: [] }],
        meta: { page: 1, total: 100 },
      };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://api.example.com/complex");
      expect(await result.json()).toEqual(payload);
    });

    it(".text() with HTML content", async () => {
      const html = "<html><body><h1>Test</h1></body></html>";
      const fetcher = textFetcher(html, "text/html; charset=utf-8");
      const cache = createMediaCache({ storage, request: fetcher });

      const result = await cache.get("https://cdn.example.com/page.html");
      expect(await result.text()).toBe(html);
    });

    it("cache-hit .data() also uses pre-seeded data - no extra storage.read()", async () => {
      const payload = { cached: true };
      const fetcher = jsonFetcher(payload);
      const cache = createMediaCache({ storage, request: fetcher });

      await cache.get("https://api.example.com/preseeded");
      const readSpy = vi.spyOn(storage, "read");

      const cached = await cache.get("https://api.example.com/preseeded");
      const readsForGet = readSpy.mock.calls.length;

      const buf = await cached.data();
      expect(readSpy.mock.calls.length).toBe(readsForGet);

      const decoded = JSON.parse(new TextDecoder().decode(buf));
      expect(decoded).toEqual(payload);
    });
  });
});
