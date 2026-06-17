/**
 * Minimal read-only storage interface for the SW handler.
 * Any StorageAdapter that implements `read()` can be used here.
 * The SW instantiates its own adapter (same config as the main thread)
 * so both sides share the same underlying database/bucket.
 */
export interface SWStorageAdapter {
  read(key: string): Promise<ArrayBuffer | null>;
  /** Return the stored Content-Type for a key (e.g. from a `.meta` sidecar). */
  readContentType?(key: string): Promise<string | null>;
}

/**
 * Range serving configuration for streamed video, backed by a `RangeStore`
 * over any worker-visible {@link import("../types.js").StorageAdapter}.
 *
 * When set on `SWHandlerConfig.rangeStorage`, the SW intercepts matching
 * requests and serves `206 Partial Content` from the cache, transparently
 * **filling** missing byte ranges from the network as the player seeks
 * (serve-and-fill).
 *
 * Serving is **manifest-driven**: the SW only range-serves a key once the main
 * thread has registered a streaming manifest for it via `cache.stream()`. A
 * bare `<video src>` that was never streamed falls straight through to the
 * network (uncached) — there is no implicit auto-caching.
 */
export interface SWRangeStorageConfig {
  /**
   * Worker-side storage adapter factory. The SW calls this once and wraps the
   * result in a `RangeStore`. It MUST point at the same backing store the main
   * thread writes to (same OPFS directory / IndexedDB database / Cache bucket).
   *
   * Any persistent adapter works — OPFS, IndexedDB, Cache API, or a custom
   * implementation of `StorageAdapter`. `MemoryStorageAdapter` does **not**
   * work: each thread has its own memory, so the SW would never see the main
   * thread's writes.
   *
   * A factory (not an instance) keeps construction lazy and inside the worker,
   * where `navigator.storage` / `indexedDB` are available.
   *
   * ```ts
   * adapter: () => new OPFSStorageAdapter({ directoryName: "mc-video" })
   * ```
   */
  adapter: () => import("../types.js").StorageAdapter;
  /**
   * Optional pre-filter. When provided, only requests whose URL matches are
   * inspected for a streaming manifest; everything else passes straight
   * through (a cheap fast-path that avoids a storage read per request).
   * Routing stays manifest-driven regardless — a matching URL is served from
   * cache only when `cache.stream()` registered a manifest for it.
   *
   * Omit to inspect every request (one extra storage read per uncached URL).
   */
  urlPatterns?: (string | RegExp)[];
  /**
   * Map request URL to the cache key. **Must** produce the same key the main
   * thread used with `cache.stream()`. Default: identity.
   *
   * Common override:
   * ```ts
   * resolveKey: (url) => new URL(url).pathname
   * ```
   */
  resolveKey?: (url: string) => string;
}

/**
 * Per-instance configuration for multi-instance SW routing.
 * Each instance maps to a separate cache bucket and/or OPFS directory.
 */
export interface SWInstanceConfig {
  /** Cache API bucket name for this instance. */
  cacheName: string;
  /** Optional generic storage adapter (same semantics as top-level `storage`). */
  storage?: SWStorageAdapter;
  /** Key resolver for this instance. Default: identity. */
  resolveKey?: (url: string) => string;
  /** OPFS Range serving config for this instance's video files. */
  rangeStorage?: SWRangeStorageConfig;
}

/** Configuration for the Service Worker fetch handler. */
export interface SWHandlerConfig {
  /**
   * Cache API bucket name. Used by the native Cache API fast path when
   * `storage` is not provided. Must match `CacheApiStorageAdapter`'s `cacheName`.
   */
  cacheName: string;
  /**
   * Optional generic storage adapter for serving cached data. When provided,
   * the handler reads via `storage.read(key)` and wraps the result in a
   * Response. This allows using any StorageAdapter (IndexedDB, OPFS, etc.)
   * with the SW.
   *
   * When omitted, the handler uses the native Cache API fast path
   * (`caches.match()`) which returns a Response directly — zero-copy, no
   * ArrayBuffer materialization. Recommended for best performance.
   *
   * Note: MemoryStorageAdapter is NOT compatible — each thread has its own memory.
   */
  storage?: SWStorageAdapter;
  /**
   * Optional URL patterns to intercept. When provided, only requests whose
   * URL matches at least one pattern are handled; all others pass through.
   * Omit to intercept every GET request.
   */
  urlPatterns?: (string | RegExp)[];
  /**
   * URL patterns to exclude from interception. Evaluated after `urlPatterns` —
   * if a URL matches both an include and an exclude pattern, it is **not**
   * intercepted. Useful for API endpoints, auth callbacks, etc.
   */
  excludePatterns?: (string | RegExp)[];
  /**
   * Transform the incoming request URL into the cache key that media-cache
   * used when storing the data. The result is fed into `keyToUrl()` to look
   * up the synthetic Cache API entry.
   *
   * Default: identity (uses the full request URL as the key).
   *
   * Common override for apps that use relative paths as cache keys:
   * ```ts
   * resolveKey: (url) => new URL(url).pathname
   * ```
   */
  resolveKey?: (url: string) => string;
  /**
   * Optional OPFS Range serving for video files. When configured, matching
   * requests with a `Range` header are served directly from a single OPFS
   * file via `File.slice()` (zero-copy). Requests for uncached byte ranges
   * fall through to the network transparently.
   */
  rangeStorage?: SWRangeStorageConfig;

  /**
   * Multi-instance routing map. Key = instance name (matches `MediaCacheConfig.name`).
   *
   * When the main thread's `cache.get()` returns a URL tagged with `?__mc={name}`,
   * the SW strips the tag and routes the request to the matching instance config.
   * Requests without `__mc` fall back to the top-level config fields above.
   *
   * @example
   * ```ts
   * createMediaCacheSWHandler({
   *   cacheName: "mc-default",
   *   instances: {
   *     images: { cacheName: "mc-images" },
   *     video:  { cacheName: "mc-video", rangeStorage: { ... } },
   *   },
   * });
   * ```
   */
  instances?: Record<string, SWInstanceConfig>;
}

/** Configuration for the main-thread SW registration helper. */
export interface SWRegisterConfig {
  /** SW script scope. Default: "/" */
  scope?: string;
  /**
   * Block until the SW has claimed this client (i.e. is actively controlling
   * fetches). Useful for SPAs that want SW-served resources from the first render.
   * Default: true
   */
  waitForControl?: boolean;
  /** SW registration type. Default: "classic" */
  type?: "classic" | "module";
}
