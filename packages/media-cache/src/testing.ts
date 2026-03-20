import { MemoryStorageAdapter } from "./storage/memory-storage.js";
import { createMediaCache } from "./media-cache.js";
import type { MediaCacheConfig, MediaCache } from "./types.js";

export { MemoryStorageAdapter } from "./storage/memory-storage.js";
export { createMediaCache } from "./media-cache.js";

export type {
  StorageAdapter,
  MediaCacheConfig,
  CacheRequestOptions,
  CacheResult,
  MediaCache,
} from "./types.js";

// ─── Test Cache ─────────────────────────────────────────

export interface TestCache extends MediaCache {
  /** Pre-populate the cache with data for testing. */
  seed(
    url: string,
    options?: {
      data?: ArrayBuffer | string;
      metadata?: { size?: number; contentType?: string };
    }
  ): Promise<void>;
  /** Number of network fetches that occurred. */
  getDownloadCount(): number;
  /** Number of cache hits. */
  getHitCount(): number;
}

/**
 * Creates a pre-configured test cache with in-memory storage,
 * mock network, and cache seeding support.
 */
export function createTestCache(
  overrides: Partial<MediaCacheConfig> = {}
): TestCache {
  const storage = new MemoryStorageAdapter();
  const network = createMockNetwork();
  let downloadCount = 0;
  let hitCount = 0;

  const effectiveStorage = overrides.storage ?? storage;
  const cache = createMediaCache({
    ...overrides,
    storage: effectiveStorage,
    request: overrides.request ?? network.fetch,
  });

  const originalOn = cache.on.bind(cache);
  originalOn("downloadCompleted", () => downloadCount++);
  originalOn("cacheHit", () => hitCount++);

  return {
    ...cache,
    async seed(url, options = {}) {
      const encoder = new TextEncoder();
      const data =
        typeof options.data === "string"
          ? (encoder.encode(options.data).buffer as ArrayBuffer)
          : options.data ?? new ArrayBuffer(0);

      const key = url.replace(/\?.*$/, "");
      let normalizedKey: string;
      try {
        const parsed = new URL(key);
        normalizedKey = `${parsed.origin}${parsed.pathname}`;
      } catch {
        normalizedKey = key;
      }
      await storage.write(normalizedKey, data);

      // Create minimal metadata so cache.get() finds it
      const now = Date.now();
      const metadataJson = await storage.read("__meta_index__");
      const entries = metadataJson
        ? JSON.parse(new TextDecoder().decode(metadataJson))
        : [];

      entries.push({
        key: normalizedKey,
        url,
        filename: url.split("/").pop() ?? "seeded",
        size: data.byteLength,
        contentType: options.metadata?.contentType ?? "application/octet-stream",
        etag: null,
        lastModified: null,
        createdAt: now,
        lastAccessedAt: now,
        expiresAt: null,
        ttl: null,
        strategy: "cache-first",
        tags: [],
        version: null,
        integrity: null,
        storedHash: null,
        headers: {},
        bytesReceived: data.byteLength,
        totalBytes: data.byteLength,
        complete: true,
        stale: false,
      });

      const indexData = encoder.encode(JSON.stringify(entries)).buffer as ArrayBuffer;
      await storage.write("__meta_index__", indexData);
    },
    getDownloadCount: () => downloadCount,
    getHitCount: () => hitCount,
  };
}

// ─── Mock Network ───────────────────────────────────────

interface MockRoute {
  status: number;
  headers: Record<string, string>;
  body: ArrayBuffer;
  delayMs: number;
  error: Error | null;
}

interface MockRouteBuilder {
  respond(options: {
    status?: number;
    headers?: Record<string, string>;
    body?: ArrayBuffer | string;
  }): MockRouteBuilder;
  fail(error: Error): MockRouteBuilder;
  delay(ms: number): MockRouteBuilder;
}

export interface MockNetwork {
  /** The mock fetch function to pass to createMediaCache. */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** Register a GET handler for a URL. */
  onGet(url: string): MockRouteBuilder;
  /** Reset all registered routes. */
  reset(): void;
  /** How many fetch calls have been made. */
  callCount: number;
}

/**
 * Creates a mock network for testing cache behaviour without real HTTP.
 * Register routes with onGet(), then pass mock.fetch to createMediaCache.
 */
export function createMockNetwork(): MockNetwork {
  const routes = new Map<string, MockRoute>();
  let callCount = 0;

  function onGet(url: string): MockRouteBuilder {
    const route: MockRoute = {
      status: 200,
      headers: {},
      body: new ArrayBuffer(0),
      delayMs: 0,
      error: null,
    };
    routes.set(url, route);

    const builder: MockRouteBuilder = {
      respond(options) {
        route.status = options.status ?? 200;
        route.headers = options.headers ?? {};
        if (typeof options.body === "string") {
          route.body = new TextEncoder().encode(options.body).buffer as ArrayBuffer;
        } else if (options.body) {
          route.body = options.body;
        }
        if (!route.headers["Content-Length"]) {
          route.headers["Content-Length"] = String(route.body.byteLength);
        }
        return builder;
      },
      fail(error: Error) {
        route.error = error;
        return builder;
      },
      delay(ms: number) {
        route.delayMs = ms;
        return builder;
      },
    };

    return builder;
  }

  async function mockFetch(url: string): Promise<Response> {
    callCount++;

    const route = routes.get(url);

    // Default: return 200 with empty body for unregistered URLs
    if (!route) {
      return new Response(new ArrayBuffer(0), {
        status: 200,
        headers: { "Content-Length": "0" },
      });
    }

    if (route.delayMs > 0) {
      await new Promise((r) => setTimeout(r, route.delayMs));
    }

    if (route.error) {
      throw route.error;
    }

    return new Response(route.body, {
      status: route.status,
      headers: route.headers,
    });
  }

  return {
    fetch: mockFetch,
    onGet,
    reset: () => {
      routes.clear();
      callCount = 0;
    },
    get callCount() {
      return callCount;
    },
  };
}
