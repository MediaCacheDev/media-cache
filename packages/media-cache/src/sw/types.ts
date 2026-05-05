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
 * OPFS-backed Range serving configuration for video files.
 *
 * When set on `SWHandlerConfig.rangeStorage`, the SW will intercept matching
 * requests, read the file from OPFS, and return 206 Partial Content responses
 * using zero-copy `File.slice()`.
 */
export interface SWRangeStorageConfig {
  /** OPFS directory name. Must match `OPFSStorageAdapter`'s `directoryName`. Default: "media-cache" */
  directoryName?: string;
  /** URL patterns eligible for Range serving. Required — only matching URLs are handled. */
  urlPatterns: (string | RegExp)[];
  /**
   * Map request URL to the OPFS cache key. Default: identity.
   *
   * Common override:
   * ```ts
   * resolveKey: (url) => new URL(url).pathname
   * ```
   */
  resolveKey?: (url: string) => string;
  /**
   * On-disk layout for cached entries inside the OPFS root. **Must match
   * the `layout` configured on the corresponding `OPFSStorageAdapter`** so
   * the main thread can read what the SW writes (and vice versa).
   *
   * Default: `"mirror"` — same as `OPFSStorageAdapter`.
   *
   * - `"mirror"`: e.g. `<root>/cdn/video/test.mp4`. Real nested folders.
   * - `"flat"`:   single OPFS folder with basename-only files.
   * - `"hashed"`: `<root>/<fnv1a64-hex(key)>/<basename>`.
   *
   * See `OPFSStorageAdapter` for the canonical description of each layout.
   */
  layout?: import("../types.js").StorageLayout;
  /**
   * When true, cache misses are fetched from the network and the response
   * is written to OPFS in the background (stream-while-cache). Subsequent
   * requests for the same byte range are served from OPFS.
   *
   * The `.meta` sidecar is updated with `totalSize`, `contentType`, and a
   * `ranges` array tracking which byte ranges are cached. This enables
   * sparse caching — seeks to uncached positions trigger a network fetch
   * that is also cached for later.
   *
   * Default: false (legacy behavior — cache miss falls through to network
   * without caching).
   */
  enableStreamCache?: boolean;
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
