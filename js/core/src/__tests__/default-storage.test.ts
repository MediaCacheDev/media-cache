import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import { CacheApiStorageAdapter } from "../web/storage/cache-api-storage.js";

describe("MediaCache - default storage resolution", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("can be called with no arguments", () => {
    const cache = new MediaCache();
    expect(cache).toBeDefined();
    expect(typeof cache.get).toBe("function");
  });

  it("falls back to in-memory storage when Cache API is unavailable", () => {
    const cache = new MediaCache();
    expect((cache as unknown as { _storage: unknown })._storage).toBeInstanceOf(MemoryStorageAdapter);
  });

  it("uses CacheApiStorageAdapter when Cache API is available on globalThis", () => {
    const fakeCaches = { open: () => Promise.resolve({} as Cache) };
    const original = (globalThis as { caches?: unknown }).caches;
    (globalThis as { caches?: unknown }).caches = fakeCaches;
    try {
      const cache = new MediaCache();
      expect((cache as unknown as { _storage: unknown })._storage).toBeInstanceOf(CacheApiStorageAdapter);
    } finally {
      if (original === undefined) {
        delete (globalThis as { caches?: unknown }).caches;
      } else {
        (globalThis as { caches?: unknown }).caches = original;
      }
    }
  });

  it("respects an explicit storage adapter", () => {
    const memory = new MemoryStorageAdapter();
    const cache = new MediaCache({ storage: memory });
    expect((cache as unknown as { _storage: unknown })._storage).toBe(memory);
  });
});
