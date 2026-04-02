/** Configuration for the Service Worker fetch handler. */
export interface SWHandlerConfig {
  /**
   * Cache API bucket name — must match the `cacheName` passed to
   * `CacheApiStorageAdapter` on the main thread.
   */
  cacheName: string;
  /**
   * Optional URL patterns to intercept. When provided, only requests whose
   * URL matches at least one pattern are handled; all others pass through.
   * Omit to intercept every GET request.
   */
  urlPatterns?: (string | RegExp)[];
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
