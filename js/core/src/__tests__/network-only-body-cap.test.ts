import { describe, it, expect, vi, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { BodyTooLargeError } from "../errors.js";
import { DEFAULT_MAX_IN_MEMORY_BODY_BYTES, resolveMaxInMemoryBodyBytes } from "../strategy.js";
import { MemoryRangeStore } from "../video/memory-range-store.js";
import type { MediaCacheConfig } from "../types.js";

const URL_ = "https://cdn.example.com/body.bin";
const BODY = "more than sixteen bytes of body";

function origin({ announceLength = true } = {}) {
  const encoded = new TextEncoder().encode(BODY);
  return vi.fn(async () => {
    // A stream body sends no Content-Length of its own, unlike a typed array.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.slice(0, 8));
        controller.enqueue(encoded.slice(8));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: announceLength ? { "Content-Length": String(encoded.byteLength) } : {},
    });
  });
}

let cache: MediaCache | null = null;
function makeCache(config: Partial<MediaCacheConfig>, fetcher = origin()) {
  cache = new MediaCache({ storage: new MemoryStorageAdapter(), request: fetcher as never, ...config });
  return cache;
}

afterEach(() => {
  cache?.destroy();
  cache = null;
});

describe("maxInMemoryBodyBytes", () => {
  it("resolves the request, then the cache, then the 100 MB default", () => {
    expect(DEFAULT_MAX_IN_MEMORY_BODY_BYTES).toBe(100 * 1024 * 1024);
    expect(resolveMaxInMemoryBodyBytes({ maxInMemoryBodyBytes: 10 }, { maxInMemoryBodyBytes: 20 })).toBe(10);
    expect(resolveMaxInMemoryBodyBytes({}, { maxInMemoryBodyBytes: 20 })).toBe(20);
    expect(resolveMaxInMemoryBodyBytes({ maxInMemoryBodyBytes: 0 }, {})).toBe(DEFAULT_MAX_IN_MEMORY_BODY_BYTES);
    expect(resolveMaxInMemoryBodyBytes(undefined, undefined)).toBe(DEFAULT_MAX_IN_MEMORY_BODY_BYTES);
  });

  it("rejects reading a network-only body announced over the cap, but keeps its src", async () => {
    const media = await makeCache({ maxInMemoryBodyBytes: 16 }).get(URL_, { strategy: "network-only" });

    expect(media.src).toBe(URL_);
    await expect(media.data()).rejects.toBeInstanceOf(BodyTooLargeError);
    await expect(media.text()).rejects.toMatchObject({ code: "BODY_TOO_LARGE", maxBytes: 16 });
  });

  it("rejects a body with no Content-Length once the streamed bytes pass the cap", async () => {
    const c = makeCache({ maxInMemoryBodyBytes: 16 }, origin({ announceLength: false }));
    const media = await c.get(URL_, { strategy: "network-only" });

    await expect(media.data()).rejects.toMatchObject({ code: "BODY_TOO_LARGE" });
  });

  it("lets a per-request cap override the cache-level one", async () => {
    const c = makeCache({ maxInMemoryBodyBytes: 16 });

    const raised = await c.get(URL_, { strategy: "network-only", maxInMemoryBodyBytes: 1024 });
    expect(await raised.text()).toBe(BODY);
  });

  it("does not cap a stored body", async () => {
    const media = await makeCache({ maxInMemoryBodyBytes: 16 }).get(URL_, { strategy: "cache-first" });

    expect(await media.text()).toBe(BODY);
  });

  it("sizes the network-only video memory store from the same setting", () => {
    expect(new MemoryRangeStore().maxBytes).toBe(DEFAULT_MAX_IN_MEMORY_BODY_BYTES);
    expect(new MemoryRangeStore(2048).maxBytes).toBe(2048);
  });
});
