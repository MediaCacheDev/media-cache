import type {
  CacheEntryMetadata,
  CacheResult,
  CacheStrategy,
  Fetcher,
  StorageAdapter,
  CacheRequestOptions,
  MediaCacheConfig,
} from "./types.js";
import type { MetadataStore } from "./metadata-store.js";
import type { CacheEventEmitter } from "./event-emitter.js";
import { resolveCacheKey, resolveFilename } from "./cache-key.js";
import type { PluginRunner } from "./plugin-runner.js";
import { resolveRetryOptions, withRetry } from "./retry.js";

export interface StrategyContext {
  storage: StorageAdapter;
  metadata: MetadataStore;
  emitter: CacheEventEmitter;
  plugins: PluginRunner;
  config: MediaCacheConfig;
  fetcher: Fetcher;
}

/**
 * Resolves a request using the given strategy.
 * Each strategy is a function: clean, testable, composable.
 */
export async function resolveWithStrategy(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const strategy = options.strategy ?? ctx.config.defaultStrategy ?? "cache-first";

  switch (strategy) {
    case "cache-first":
      return cacheFirst(url, options, ctx);
    case "network-first":
      return networkFirst(url, options, ctx);
    case "stale-while-revalidate":
      return staleWhileRevalidate(url, options, ctx);
    case "cache-only":
      return cacheOnly(url, options, ctx);
    case "network-only":
      return networkOnly(url, options, ctx);
    default:
      throw new Error(`Unknown cache strategy: ${strategy as string}`);
  }
}

/**
 * Cache-first: return cached data if available, otherwise fetch from network.
 * The most common strategy for static media.
 */
async function cacheFirst(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const key = await resolveKey(url, options, ctx);
  const entry = ctx.metadata.get(key);

  if (entry && !entry.stale && !isExpired(entry)) {
    const data = await ctx.storage.read(key);
    if (data) {
      ctx.metadata.updateLastAccess(key);
      emitHit(ctx, key, url, data.byteLength);
      return buildResult(key, entry, "cached", true);
    }
  }

  return fetchAndStore(url, key, options, ctx);
}

/**
 * Network-first: try network, fall back to cache on failure.
 * Ensures freshness when connectivity allows.
 */
async function networkFirst(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const key = await resolveKey(url, options, ctx);

  try {
    return await fetchAndStore(url, key, options, ctx);
  } catch (error) {
    const entry = ctx.metadata.get(key);
    if (entry) {
      const data = await ctx.storage.read(key);
      if (data) {
        ctx.metadata.updateLastAccess(key);
        emitHit(ctx, key, url, data.byteLength);
        return buildResult(key, entry, "cached", true);
      }
    }
    throw error;
  }
}

/**
 * Stale-while-revalidate: return cached data immediately,
 * then revalidate in the background. The next request gets fresh data.
 */
async function staleWhileRevalidate(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const key = await resolveKey(url, options, ctx);
  const entry = ctx.metadata.get(key);

  if (entry) {
    const data = await ctx.storage.read(key);
    if (data) {
      ctx.metadata.updateLastAccess(key);
      emitHit(ctx, key, url, data.byteLength);

      // Revalidate in the background — fire and forget
      fetchAndStore(url, key, options, ctx).catch(() => {
        // Background revalidation failed silently
      });

      return buildResult(key, entry, "cached", true);
    }
  }

  return fetchAndStore(url, key, options, ctx);
}

/**
 * Cache-only: only return cached data. Never touch the network.
 */
async function cacheOnly(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const key = await resolveKey(url, options, ctx);
  const entry = ctx.metadata.get(key);

  if (entry) {
    const data = await ctx.storage.read(key);
    if (data) {
      ctx.metadata.updateLastAccess(key);
      emitHit(ctx, key, url, data.byteLength);
      return buildResult(key, entry, "cached", true);
    }
  }

  emitMiss(ctx, key, url);
  throw new Error(
    `[MediaCache] Cache-only: no cached entry for "${url}" (key: "${key}")`
  );
}

/**
 * Network-only: always fetch from network. Never read from cache.
 * Still writes to cache for future use.
 */
async function networkOnly(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const key = await resolveKey(url, options, ctx);
  return fetchAndStore(url, key, options, ctx);
}

// ─── Shared Helpers ─────────────────────────────────────────────

async function resolveKey(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<string> {
  const rawKey = resolveCacheKey(url, options, ctx.config.debug);
  return ctx.plugins.runCacheKeyWillResolve(url, rawKey, options);
}

async function fetchAndStore(
  url: string,
  key: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  emitMiss(ctx, key, url);

  await ctx.plugins.runDownloadWillStart(url, key, options);

  const resolver = options.resolveSignedUrl ?? ctx.config.resolveSignedUrl;
  let currentFetchUrl = resolver ? await resolver(key) : url;

  const headers = mergeHeaders(ctx.config.headers, options.headers);
  const method = options.method ?? ctx.config.method ?? "GET";

  // Conditional request: use stored ETag/Last-Modified for revalidation
  const existingEntry = ctx.metadata.get(key);
  if (existingEntry?.etag) {
    headers["If-None-Match"] = existingEntry.etag;
  }
  if (existingEntry?.lastModified) {
    headers["If-Modified-Since"] = existingEntry.lastModified;
  }

  ctx.emitter.emit({
    type: "downloadStarted",
    timestamp: Date.now(),
    key,
    url,
  });

  const retryOptions = resolveRetryOptions(options.retry, ctx.config.retry);

  let response: Response;
  try {
    const doFetch = async (): Promise<Response> => {
      const resp = await ctx.fetcher(currentFetchUrl, {
        method,
        headers,
        body: options.body as BodyInit | undefined,
        signal: options.signal,
      });

      // 403 with a signed URL resolver means the signature likely expired —
      // re-resolve before the retry loop fires again
      if (resp.status === 403 && resolver) {
        currentFetchUrl = await resolver(key);
        throw new Error(
          `[MediaCache] HTTP 403 (signed URL expired) for "${key}" — re-resolving`
        );
      }

      if (!resp.ok && resp.status !== 304 && isRetryableStatus(resp.status)) {
        throw new Error(`[MediaCache] HTTP ${resp.status} for "${currentFetchUrl}"`);
      }
      return resp;
    };

    if (retryOptions) {
      response = await withRetry(
        doFetch,
        retryOptions,
        options.signal,
        (attempt, error, delayMs) => {
          ctx.emitter.emit({
            type: "downloadFailed",
            timestamp: Date.now(),
            key,
            url,
          });
          if (ctx.config.debug) {
            console.log(
              `[MediaCache] RETRY ${url} attempt ${attempt + 1}/${retryOptions.maxRetries} in ${delayMs}ms (${error.message})`
            );
          }
        }
      );
    } else {
      response = await doFetch();
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    await ctx.plugins.runDownloadDidFail(url, key, options, err);
    ctx.emitter.emit({
      type: "downloadFailed",
      timestamp: Date.now(),
      key,
      url,
    });
    throw err;
  }

  // 304 Not Modified — revalidation successful
  if (response.status === 304 && existingEntry) {
    const ttl = options.ttl ?? ctx.config.defaultTtl ?? null;
    if (ttl) {
      existingEntry.expiresAt = Date.now() + ttl * 1000;
    }
    existingEntry.stale = false;
    existingEntry.lastAccessedAt = Date.now();
    ctx.metadata.set(key, existingEntry);
    await ctx.metadata.persist();

    return buildResult(key, existingEntry, "revalidated", true);
  }

  if (!response.ok) {
    const err = new Error(
      `[MediaCache] HTTP ${response.status} for "${url}"`
    );
    await ctx.plugins.runDownloadDidFail(url, key, options, err);
    ctx.emitter.emit({
      type: "downloadFailed",
      timestamp: Date.now(),
      key,
      url,
    });
    throw err;
  }

  const contentLength = response.headers.get("Content-Length");
  const totalBytes = contentLength ? parseInt(contentLength, 10) : null;
  const data = await response.arrayBuffer();

  // Content-Length verification
  if (totalBytes !== null && data.byteLength !== totalBytes) {
    const err = new Error(
      `[MediaCache] Content-Length mismatch for "${url}": ` +
        `expected ${totalBytes}, received ${data.byteLength}`
    );
    await ctx.plugins.runDownloadDidFail(url, key, options, err);
    throw err;
  }

  // Let plugins transform data before writing
  const finalData = await ctx.plugins.runCacheWillWrite(url, key, options, data);

  await ctx.storage.write(key, finalData);

  const filename = resolveFilename(url, options);
  const ttl = resolveTtl(response, options, ctx.config);
  const entry = ctx.metadata.createEntry(key, url, filename, {
    strategy: options.strategy ?? ctx.config.defaultStrategy,
    ttl,
    tags: options.tags,
    version: options.version,
    integrity: options.integrity,
    contentType: response.headers.get("Content-Type"),
    size: finalData.byteLength,
    totalBytes,
    headers: extractCacheHeaders(response),
  });

  entry.etag = response.headers.get("ETag");
  entry.lastModified = response.headers.get("Last-Modified");

  ctx.metadata.set(key, entry);
  await ctx.metadata.persist();

  await ctx.plugins.runDownloadDidComplete(url, key, options);
  await ctx.plugins.runCacheDidWrite(url, key, options);

  ctx.emitter.emit({
    type: "downloadCompleted",
    timestamp: Date.now(),
    key,
    url,
  });

  ctx.emitter.emit({
    type: "cacheStored",
    timestamp: Date.now(),
    key,
    url,
  });

  return buildResult(key, entry, "downloaded", false);
}

function buildResult(
  key: string,
  metadata: CacheEntryMetadata,
  status: CacheResult["status"],
  fromCache: boolean
): CacheResult {
  return {
    uri: key,
    status,
    metadata,
    fromCache,
  };
}

function isExpired(entry: CacheEntryMetadata): boolean {
  if (entry.expiresAt === null) return false;
  return Date.now() >= entry.expiresAt;
}

function mergeHeaders(
  global?: Record<string, string>,
  perRequest?: Record<string, string>
): Record<string, string> {
  return { ...global, ...perRequest };
}

function resolveTtl(
  response: Response,
  options: CacheRequestOptions,
  config: MediaCacheConfig
): number | null {
  // Client TTL takes precedence
  if (options.ttl !== undefined) return options.ttl;
  if (config.defaultTtl !== undefined) return config.defaultTtl;

  // Respect HTTP headers unless told not to
  if (options.ignoreServerHeaders || config.ignoreServerHeaders) return null;

  const cacheControl = response.headers.get("Cache-Control");
  if (cacheControl) {
    if (cacheControl.includes("immutable")) return null; // cache forever
    if (cacheControl.includes("no-store")) return 0;

    const maxAgeMatch = cacheControl.match(/max-age=(\d+)/);
    if (maxAgeMatch) return parseInt(maxAgeMatch[1], 10);
  }

  const expires = response.headers.get("Expires");
  if (expires) {
    const expiresTime = new Date(expires).getTime();
    const ttlMs = expiresTime - Date.now();
    return Math.max(0, Math.floor(ttlMs / 1000));
  }

  return null;
}

function extractCacheHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  const relevant = [
    "Cache-Control",
    "ETag",
    "Last-Modified",
    "Expires",
    "Content-Type",
    "Content-Length",
    "Accept-Ranges",
    "Vary",
  ];
  for (const name of relevant) {
    const value = response.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

function emitHit(
  ctx: StrategyContext,
  key: string,
  url: string,
  size: number
): void {
  ctx.emitter.emit({
    type: "cacheHit",
    timestamp: Date.now(),
    key,
    url,
    size,
    latencyMs: 0,
  });
}

function emitMiss(ctx: StrategyContext, key: string, url: string): void {
  ctx.emitter.emit({
    type: "cacheMiss",
    timestamp: Date.now(),
    key,
    url,
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
