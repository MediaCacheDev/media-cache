import type {
  CacheEntryMetadata,
  CacheResult,
  CacheStrategy,
  Fetcher,
  Priority,
  StorageAdapter,
  CacheRequestOptions,
  MediaCacheConfig,
} from "./types.js";
import type { MetadataStore } from "./metadata-store.js";
import type { CacheEventEmitter } from "./event-emitter.js";
import type { DownloadQueue } from "./queue.js";
import { resolveCacheKey, resolveFilename } from "./cache-key.js";
import type { PluginRunner } from "./plugin-runner.js";
import { resolveRetryOptions, withRetry } from "./retry.js";
import { createNamespacedLogger } from "./log.js";
import { normalizeResolverResult, isSignedUrlExpired } from "./signed-url.js";
import {
  SignedUrlExpiredError,
  HttpError,
  ContentLengthMismatchError,
  IntegrityMismatchError,
  MediaCacheError,
} from "./errors.js";

const log = createNamespacedLogger("strategy");

async function verifyIntegritySRI(data: ArrayBuffer, sri: string): Promise<boolean> {
  const dashIdx = sri.indexOf("-");
  if (dashIdx === -1) return false;
  const algo = sri.slice(0, dashIdx);
  const expectedB64 = sri.slice(dashIdx + 1);

  const algoMap: Record<string, string> = {
    sha256: "SHA-256",
    sha384: "SHA-384",
    sha512: "SHA-512",
  };
  const webCryptoAlgo = algoMap[algo];
  if (!webCryptoAlgo || typeof globalThis.crypto?.subtle?.digest !== "function") {
    log.warn("Integrity verification not available for algorithm:", algo);
    return true;
  }

  const hashBuffer = await globalThis.crypto.subtle.digest(webCryptoAlgo, data);
  const hashBytes = new Uint8Array(hashBuffer);
  let binary = "";
  for (const byte of hashBytes) binary += String.fromCharCode(byte);
  const actualB64 = btoa(binary);
  return actualB64 === expectedB64;
}

export interface StrategyContext {
  storage: StorageAdapter;
  metadata: MetadataStore;
  emitter: CacheEventEmitter;
  plugins: PluginRunner;
  config: MediaCacheConfig;
  fetcher: Fetcher;
  /**
   * §P1.5g — per-key in-flight coalescing for the fetch-and-store path.
   * When provided, `fetchAndStore` routes its work through the queue so that
   * K concurrent callers on the same key share one HTTP round-trip + one
   * storage write + one set of download-lifecycle events. Per-caller events
   * (`mediaRequested`, `cacheHit`, `cacheMiss`) are emitted *outside* the
   * queue and remain per-caller.
   *
   * `onQueueHandle` surfaces the leader's queue handle so the caller can
   * forward cancel / setPriority to the shared in-flight work.
   */
  queue?: DownloadQueue;
  onQueueHandle?: (handle: { cancel: () => void; setPriority: (p: Priority) => void }) => void;
}

export interface StrategyOutcome {
  result: CacheResult | null;
  /** Present only for SWR when stale data was returned. Resolves when background revalidation completes. */
  revalidationPromise?: Promise<CacheResult | null>;
}

/**
 * Resolves a request using the given strategy.
 * Each strategy is a function: clean, testable, composable.
 */
export async function resolveWithStrategy(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<StrategyOutcome> {
  const strategy = options.strategy ?? ctx.config.defaultStrategy ?? "cache-first";

  switch (strategy) {
    case "cache-first":
      return { result: await cacheFirst(url, options, ctx) };
    case "network-first":
      return { result: await networkFirst(url, options, ctx) };
    case "stale-while-revalidate":
      return staleWhileRevalidate(url, options, ctx);
    case "cache-only":
      return { result: await cacheOnly(url, options, ctx) };
    case "network-only":
      return { result: await networkOnly(url, options, ctx) };
    default:
      throw new MediaCacheError("UNKNOWN_STRATEGY", `Unknown cache strategy: ${strategy as string}`);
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
    const t0 = performance.now();
    const data = await ctx.storage.read(key);
    if (data) {
      const cacheLatency = performance.now() - t0;
      ctx.metadata.updateLastAccess(key);
      emitHit(ctx, key, url, data.byteLength, cacheLatency);
      return buildResult(key, entry, "cached", true, ctx.storage, data);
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
      const t0 = performance.now();
      const data = await ctx.storage.read(key);
      if (data) {
        const cacheLatency = performance.now() - t0;
        ctx.metadata.updateLastAccess(key);
        emitHit(ctx, key, url, data.byteLength, cacheLatency);
        return buildResult(key, entry, "cached", true, ctx.storage, data);
      }
    }
    throw error;
  }
}

/**
 * Stale-while-revalidate: implements the 3-state HTTP SWR model:
 *   1. Fresh (age < max-age) → serve cache, NO network
 *   2. Stale-in-window (max-age < age < max-age + swr) → serve stale + bg revalidate
 *   3. Too-stale (age > max-age + swr) → blocking fetch
 * When swrExpiresAt is null (server didn't send swr header), treat as unlimited window
 * for backward compat (user explicitly chose SWR strategy).
 */
async function staleWhileRevalidate(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<StrategyOutcome> {
  const key = await resolveKey(url, options, ctx);
  const entry = ctx.metadata.get(key);

  if (entry) {
    const t0 = performance.now();
    const data = await ctx.storage.read(key);
    if (data) {
      const expired = isExpired(entry);
      const requiresRevalidation = entry.stale;

      // STATE 1: Fresh and no revalidation flag — serve from cache, no network
      if (!expired && !requiresRevalidation) {
        const cacheLatency = performance.now() - t0;
        ctx.metadata.updateLastAccess(key);
        emitHit(ctx, key, url, data.byteLength, cacheLatency);
        return { result: buildResult(key, entry, "cached", true, ctx.storage, data) };
      }

      // Determine if we're within the SWR window
      // swrExpiresAt === null means no server-provided window → unlimited
      let inSwrWindow = true;
      if (expired && entry.swrExpiresAt !== null) {
        inSwrWindow = Date.now() < entry.swrExpiresAt;
      }

      if (requiresRevalidation || inSwrWindow) {
        // STATE 2: Stale but within SWR window — serve stale + bg revalidate
        const cacheLatency = performance.now() - t0;
        ctx.metadata.updateLastAccess(key);
        emitHit(ctx, key, url, data.byteLength, cacheLatency);

        const revalidationPromise = fetchAndStore(url, key, options, ctx).catch((err) => {
          log.debug("SWR background revalidation failed for", key, String(err));
          return null;
        });

        return {
          result: buildResult(key, entry, "cached", true, ctx.storage, data),
          revalidationPromise,
        };
      }

      // STATE 3: Too stale (past SWR window) — fall through to blocking fetch
    }
  }

  return { result: await fetchAndStore(url, key, options, ctx) };
}

/**
 * Cache-only: only return cached data. Never touch the network.
 * Returns `null` when nothing is cached (or the entry is expired/stale).
 */
async function cacheOnly(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult | null> {
  const key = await resolveKey(url, options, ctx);
  const entry = ctx.metadata.get(key);

  if (entry && !isExpired(entry)) {
    const t0 = performance.now();
    const data = await ctx.storage.read(key);
    if (data) {
      const cacheLatency = performance.now() - t0;
      ctx.metadata.updateLastAccess(key);
      emitHit(ctx, key, url, data.byteLength, cacheLatency);
      return buildResult(key, entry, "cached", true, ctx.storage, data);
    }
  }

  emitMiss(ctx, key, url);
  return null;
}

/**
 * Network-only: always fetch from network. Never read or write cache.
 * Pure passthrough — matches Workbox semantics.
 */
async function networkOnly(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  const key = await resolveKey(url, options, ctx);
  const headers = mergeHeaders(ctx.config.headers, options.headers);
  const method = options.method ?? ctx.config.method ?? "GET";

  ctx.emitter.emit({ type: "downloadStarted", timestamp: Date.now(), key, url });

  const retryOptions = resolveRetryOptions(options.retry, ctx.config.retry);

  let response: Response;
  const fetchStart = performance.now();
  try {
    const doFetch = async (): Promise<Response> => {
      const credentials = options.credentials ?? ctx.config.credentials;
      const resp = await ctx.fetcher(url, {
        method,
        headers,
        body: options.body as BodyInit | undefined,
        signal: options.signal,
        credentials,
      });
      if (!resp.ok && isRetryableStatus(resp.status)) {
        throw new HttpError(resp.status, url);
      }
      return resp;
    };

    if (retryOptions) {
      response = await withRetry(doFetch, retryOptions, options.signal, (attempt, error, delayMs) => {
        ctx.emitter.emit({ type: "downloadFailed", timestamp: Date.now(), key, url });
        log.debug(`RETRY ${url} attempt ${attempt + 1}/${retryOptions.maxRetries} in ${delayMs}ms (${error.message})`);
      });
    } else {
      response = await doFetch();
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    ctx.emitter.emit({ type: "downloadFailed", timestamp: Date.now(), key, url });
    throw err;
  }

  if (!response.ok) {
    ctx.emitter.emit({ type: "downloadFailed", timestamp: Date.now(), key, url });
    throw new HttpError(response.status, url);
  }

  const size = parseInt(response.headers.get("Content-Length") ?? "0", 10) || 0;
  const fetchLatency = performance.now() - fetchStart;
  ctx.emitter.emit({
    type: "downloadCompleted",
    timestamp: Date.now(),
    key,
    url,
    size,
    latencyMs: fetchLatency,
  });

  let cachedRead: Promise<ArrayBuffer> | null = null;
  function readOnce(): Promise<ArrayBuffer> {
    if (!cachedRead) cachedRead = response.arrayBuffer();
    return cachedRead;
  }

  return {
    uri: url,
    status: "downloaded",
    metadata: {
      key,
      url,
      filename: resolveFilename(url, options),
      contentType: response.headers.get("Content-Type"),
      size: size || null,
      totalBytes: null,
      headers: extractCacheHeaders(response),
    } as CacheEntryMetadata,
    fromCache: false,
    data: () => readOnce(),
    text: () => readOnce().then((buf) => new TextDecoder().decode(buf)),
    json: <T = unknown>() => readOnce().then((buf) => JSON.parse(new TextDecoder().decode(buf)) as T),
  };
}

// ─── Shared Helpers ─────────────────────────────────────────────

async function resolveKey(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<string> {
  const rawKey = resolveCacheKey(url, options, ctx.config);
  return ctx.plugins.runCacheKeyWillResolve(url, rawKey, options);
}

async function fetchAndStore(
  url: string,
  key: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  // §P1.5g: `cacheMiss` is per-caller observability — emit before the
  // queue gate so subscribers who piggyback on an existing in-flight fetch
  // still record their miss.
  emitMiss(ctx, key, url);

  // When a queue is wired in, coalesce the actual work (network fetch,
  // storage write, download-lifecycle events). K concurrent callers share
  // one execution of `doFetchAndStoreLeader`.
  if (ctx.queue) {
    const priority = (options.priority ?? "normal") as Priority;
    const handle = ctx.queue.enqueue(key, priority, async (signal) => {
      return doFetchAndStoreLeader(url, key, { ...options, signal }, ctx);
    });
    ctx.onQueueHandle?.({ cancel: handle.cancel, setPriority: handle.setPriority });
    return handle.promise;
  }

  // Fallback path (unit tests / direct strategy calls without a queue):
  // run the leader body inline. Same semantics as before the split.
  return doFetchAndStoreLeader(url, key, options, ctx);
}

async function doFetchAndStoreLeader(
  url: string,
  key: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CacheResult> {
  await ctx.plugins.runDownloadWillStart(url, key, options);

  const resolver = options.resolveSignedUrl ?? ctx.config.resolveSignedUrl;
  let currentFetchUrl: string;
  let signedUrlExpiresAt: number | undefined;

  if (resolver) {
    const existing = ctx.metadata.get(key);
    if (existing?.url && !isSignedUrlExpired(existing.signedUrlExpiresAt)) {
      currentFetchUrl = existing.url;
      signedUrlExpiresAt = existing.signedUrlExpiresAt ?? undefined;
    } else {
      const resolved = normalizeResolverResult(await resolver(key));
      currentFetchUrl = resolved.url;
      signedUrlExpiresAt = resolved.expiresAt;
    }
  } else {
    currentFetchUrl = url;
  }

  const headers = mergeHeaders(ctx.config.headers, options.headers);
  const method = options.method ?? ctx.config.method ?? "GET";

  // Conditional request: use stored ETag/Last-Modified for revalidation.
  // Skip for network-only — that strategy always wants a full fresh response.
  const effectiveStrategy = options.strategy ?? ctx.config.defaultStrategy ?? "cache-first";
  const existingEntry = ctx.metadata.get(key);
  if (effectiveStrategy !== "network-only") {
    if (existingEntry?.etag) {
      headers["If-None-Match"] = existingEntry.etag;
    }
    if (existingEntry?.lastModified) {
      headers["If-Modified-Since"] = existingEntry.lastModified;
    }
  }

  ctx.emitter.emit({
    type: "downloadStarted",
    timestamp: Date.now(),
    key,
    url,
  });

  const retryOptions = resolveRetryOptions(options.retry, ctx.config.retry);

  let response: Response;
  const fetchStart = performance.now();
  try {
    const credentials = options.credentials ?? ctx.config.credentials;
    const doFetch = async (): Promise<Response> => {
      const resp = await ctx.fetcher(currentFetchUrl, {
        method,
        headers,
        body: options.body as BodyInit | undefined,
        signal: options.signal,
        credentials,
      });

      // 403 with a signed URL resolver means the signature likely expired —
      // re-resolve before the retry loop fires again
      if (resp.status === 403 && resolver) {
        const resolved = normalizeResolverResult(await resolver(key));
        currentFetchUrl = resolved.url;
        signedUrlExpiresAt = resolved.expiresAt;
        throw new SignedUrlExpiredError(key);
      }

      if (!resp.ok && resp.status !== 304 && isRetryableStatus(resp.status)) {
        throw new HttpError(resp.status, currentFetchUrl);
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
          log.debug(`RETRY ${url} attempt ${attempt + 1}/${retryOptions.maxRetries} in ${delayMs}ms (${error.message})`);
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
    const revalTtl = resolveTtl(response, options, ctx.config);
    if (revalTtl.ttl !== undefined && revalTtl.ttl !== null) {
      existingEntry.expiresAt = Date.now() + revalTtl.ttl * 1000;
      if (revalTtl.swrSeconds != null && revalTtl.swrSeconds >= 0) {
        existingEntry.swrExpiresAt = existingEntry.expiresAt + revalTtl.swrSeconds * 1000;
      }
    }
    existingEntry.stale = revalTtl.stale === true;
    existingEntry.lastAccessedAt = Date.now();
    ctx.metadata.set(key, existingEntry);
    await ctx.metadata.persist();

    return buildResult(key, existingEntry, "revalidated", true, ctx.storage);
  }

  if (!response.ok) {
    const err = new HttpError(response.status, url);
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
    const err = new ContentLengthMismatchError(url, totalBytes, data.byteLength);
    await ctx.plugins.runDownloadDidFail(url, key, options, err);
    throw err;
  }

  // Let plugins transform data before writing
  const finalData = await ctx.plugins.runCacheWillWrite(url, key, options, data);

  const storedUrl = resolver ? currentFetchUrl : url;
  const filename = resolveFilename(url || currentFetchUrl, options);
  const ttlResult = resolveTtl(response, options, ctx.config);

  // no-store: skip storage entirely, return the fetched result without caching
  if (ttlResult.skipStore) {
    const fetchLatency = performance.now() - fetchStart;
    ctx.emitter.emit({
      type: "downloadCompleted",
      timestamp: Date.now(),
      key,
      url,
      size: finalData.byteLength,
      latencyMs: fetchLatency,
    });

    const passEntry = ctx.metadata.createEntry(key, storedUrl, filename, {
      strategy: options.strategy ?? ctx.config.defaultStrategy,
      ttl: null,
      contentType: response.headers.get("Content-Type"),
      size: finalData.byteLength,
      totalBytes,
      headers: extractCacheHeaders(response),
    });
    return buildResult(key, passEntry, "downloaded", false, ctx.storage, finalData);
  }

  const ct = response.headers.get("Content-Type") ?? undefined;
  await ctx.storage.write(key, finalData, ct ? { contentType: ct } : undefined);

  if (options.integrity) {
    const verified = await verifyIntegritySRI(finalData, options.integrity);
    if (!verified) {
      await ctx.storage.delete(key);
      throw new IntegrityMismatchError(key, options.integrity);
    }
  }

  const entry = ctx.metadata.createEntry(key, storedUrl, filename, {
    strategy: options.strategy ?? ctx.config.defaultStrategy,
    ttl: ttlResult.ttl,
    tags: options.tags,
    version: options.version,
    integrity: options.integrity,
    contentType: response.headers.get("Content-Type"),
    size: finalData.byteLength,
    totalBytes,
    headers: extractCacheHeaders(response),
    signedUrlExpiresAt: signedUrlExpiresAt ?? null,
  });

  entry.etag = response.headers.get("ETag");
  entry.lastModified = response.headers.get("Last-Modified");

  if (ttlResult.stale) {
    entry.stale = true;
  }

  if (ttlResult.swrSeconds != null && ttlResult.swrSeconds >= 0 && entry.expiresAt !== null) {
    entry.swrExpiresAt = entry.expiresAt + ttlResult.swrSeconds * 1000;
  }

  if (options.pinned) {
    entry.pinned = true;
  }

  ctx.metadata.set(key, entry);
  await ctx.metadata.persist();

  await ctx.plugins.runDownloadDidComplete(url, key, options);
  await ctx.plugins.runCacheDidWrite(url, key, options);

  const fetchLatency = performance.now() - fetchStart;
  ctx.emitter.emit({
    type: "downloadCompleted",
    timestamp: Date.now(),
    key,
    url,
    size: finalData.byteLength,
    latencyMs: fetchLatency,
  });

  ctx.emitter.emit({
    type: "cacheStored",
    timestamp: Date.now(),
    key,
    url,
  });

  return buildResult(key, entry, "downloaded", false, ctx.storage, finalData);
}

function buildResult(
  key: string,
  metadata: CacheEntryMetadata,
  status: CacheResult["status"],
  fromCache: boolean,
  storage: StorageAdapter,
  preloadedData?: ArrayBuffer,
): CacheResult {
  let cachedRead: Promise<ArrayBuffer> | null =
    preloadedData ? Promise.resolve(preloadedData) : null;

  function readOnce(): Promise<ArrayBuffer> {
    if (!cachedRead) {
      cachedRead = storage.read(key).then((buf) => {
        if (!buf) throw new MediaCacheError("BODY_UNAVAILABLE", `Body unavailable for key "${key}"`);
        return buf;
      });
    }
    return cachedRead;
  }

  return {
    uri: key,
    status,
    metadata,
    fromCache,
    data: () => readOnce(),
    text: () => readOnce().then((buf) => new TextDecoder().decode(buf)),
    json: <T = unknown>() => readOnce().then((buf) => JSON.parse(new TextDecoder().decode(buf)) as T),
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

interface TtlResult {
  ttl: number | null;
  swrSeconds?: number;
  stale?: boolean;
  skipStore?: boolean;
}

function parseSwrSeconds(cc: string): number | undefined {
  const m = cc.match(/stale-while-revalidate=(\d+)/);
  return m ? parseInt(m[1], 10) : undefined;
}

function resolveTtl(
  response: Response,
  options: CacheRequestOptions,
  config: MediaCacheConfig
): TtlResult {
  // User-first: explicit TTL short-circuits — headers are never consulted
  if (options.ttl !== undefined && options.ttl !== null) return { ttl: options.ttl };
  if (config.defaultTtl !== undefined && config.defaultTtl !== null) return { ttl: config.defaultTtl };

  // No TTL set — check if headers are ignored (Cache-Everything Mode)
  if (options.ignoreServerHeaders || config.ignoreServerHeaders) return { ttl: null };

  // Server-Driven Mode: parse Cache-Control / Expires
  const cacheControl = response.headers.get("Cache-Control");
  if (cacheControl) {
    const cc = cacheControl.toLowerCase();
    const swrSeconds = parseSwrSeconds(cc);

    if (cc.includes("immutable")) return { ttl: null };

    const needsRevalidation = cc.includes("no-cache") || cc.includes("must-revalidate");
    if (cc.includes("no-store") && !needsRevalidation) return { ttl: null, skipStore: true };

    if (needsRevalidation) {
      const maxAgeMatch = cc.match(/max-age=(\d+)/);
      const ttl = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) : null;
      return { ttl, swrSeconds, stale: true };
    }

    if (cc.includes("no-store")) return { ttl: null, skipStore: true };

    const maxAgeMatch = cc.match(/max-age=(\d+)/);
    if (maxAgeMatch) return { ttl: parseInt(maxAgeMatch[1], 10), swrSeconds };
  }

  const expires = response.headers.get("Expires");
  if (expires) {
    const expiresTime = new Date(expires).getTime();
    const ttlMs = expiresTime - Date.now();
    return { ttl: Math.max(0, Math.floor(ttlMs / 1000)) };
  }

  return { ttl: null };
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
  size: number,
  latencyMs: number = 0,
): void {
  ctx.emitter.emit({
    type: "cacheHit",
    timestamp: Date.now(),
    key,
    url,
    size,
    latencyMs,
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
