// @vitest-environment jsdom
/**
 * Performance benchmark suite for MediaCache.
 *
 * Measures cache read/write latency and strategy overhead to establish
 * baseline numbers and detect regressions. These aren't network latency
 * tests — they measure our caching layer's overhead only.
 *
 * Run with: npx vitest bench packages/media-cache/src/__tests__/bench.test.ts
 */
import { describe, bench, beforeAll } from "vitest";
import { createMediaCache, MemoryStorageAdapter } from "../index.js";
import type { MediaCache } from "../types.js";

const encoder = new TextEncoder();

function createFetcher(sizeBytes: number) {
  const data = new Uint8Array(sizeBytes);
  for (let i = 0; i < data.length; i++) data[i] = i & 0xff;
  return async () =>
    new Response(data, {
      status: 200,
      headers: {
        "Content-Length": String(sizeBytes),
        "Content-Type": "application/octet-stream",
      },
    });
}

describe("Cache write (MemoryStorage)", () => {
  const sizes = [1024, 64 * 1024, 1024 * 1024];

  for (const size of sizes) {
    const label = size >= 1024 * 1024 ? `${size / (1024 * 1024)}MB` : `${size / 1024}KB`;
    bench(`put ${label}`, async () => {
      const storage = new MemoryStorageAdapter();
      const cache = createMediaCache({ storage, request: createFetcher(0) });
      const data = new ArrayBuffer(size);
      await cache.put(`bench://write-${size}`, data);
    });
  }
});

describe("Cache read — MemoryStorage (cache-first hit)", () => {
  let cache: MediaCache;
  const sizes = [1024, 64 * 1024, 1024 * 1024];

  for (const size of sizes) {
    const label = size >= 1024 * 1024 ? `${size / (1024 * 1024)}MB` : `${size / 1024}KB`;
    const url = `https://bench.example.com/read-${size}`;

    bench(`get ${label} (cache hit)`, async () => {
      await cache.get(url, { strategy: "cache-first" });
    }, {
      async setup() {
        const storage = new MemoryStorageAdapter();
        cache = createMediaCache({ storage, request: createFetcher(size) });
        await cache.get(url, { strategy: "cache-first" });
      },
    });
  }
});

describe("Strategy overhead — cache-first vs network-only", () => {
  let cfCache: MediaCache;
  let noCache: MediaCache;
  const url = "https://bench.example.com/strategy-test";

  bench("cache-first (hit)", async () => {
    await cfCache.get(url, { strategy: "cache-first" });
  }, {
    async setup() {
      const storage = new MemoryStorageAdapter();
      cfCache = createMediaCache({ storage, request: createFetcher(4096) });
      await cfCache.get(url, { strategy: "cache-first" });
    },
  });

  bench("network-only (passthrough)", async () => {
    await noCache.get(url, { strategy: "network-only" });
  }, {
    async setup() {
      const storage = new MemoryStorageAdapter();
      noCache = createMediaCache({ storage, request: createFetcher(4096) });
    },
  });
});

describe("Metadata operations", () => {
  let cache: MediaCache;

  bench("list() with 100 entries", async () => {
    await cache.list();
  }, {
    async setup() {
      const storage = new MemoryStorageAdapter();
      cache = createMediaCache({ storage, request: createFetcher(64) });
      for (let i = 0; i < 100; i++) {
        await cache.put(`bench://entry-${i}`, new ArrayBuffer(64));
      }
    },
  });

  bench("getMetrics() snapshot", async () => {
    cache.getMetrics();
  }, {
    async setup() {
      const storage = new MemoryStorageAdapter();
      cache = createMediaCache({ storage, request: createFetcher(1024) });
      for (let i = 0; i < 50; i++) {
        await cache.get(`https://bench.example.com/m-${i}`, { strategy: "cache-first" });
      }
    },
  });
});

describe("Multi-instance isolation", () => {
  bench("create + put + list on separate instances", async () => {
    const s1 = new MemoryStorageAdapter();
    const c1 = createMediaCache({ name: "bench-a", storage: s1, request: createFetcher(0) });
    const s2 = new MemoryStorageAdapter();
    const c2 = createMediaCache({ name: "bench-b", storage: s2, request: createFetcher(0) });

    await c1.put("shared-key", new ArrayBuffer(128));
    await c2.put("shared-key", new ArrayBuffer(256));

    const l1 = await c1.list();
    const l2 = await c2.list();
  });
});
