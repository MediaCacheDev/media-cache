import type {
  CacheEntry,
  CachedMedia,
  CacheStrategy,
  Fetcher,
  FetcherInit,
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
import { isOnline, resolveRetryOptions, withRetry, type RetryOptions } from "./retry.js";
import { resolveTimeouts } from "./transport-timeouts.js";
import { createRetryLog, type Log } from "./logging/index.js";
import { normalizeResolverResult, isSignedUrlExpired } from "./signed-url.js";
import {
  BodyTooLargeError,
  HttpError,
  ContentLengthMismatchError,
  MediaCacheError,
  SuppressedRequestError,
  asError,
  createAbortError,
  isAbortError,
} from "./errors.js";
import {
  DeadlineExceededError,
  resolveMaxInMemoryBodyBytes,
  strategyTypeOf,
  type CacheMatchOptions,
  type FetchAndCachePutOptions,
  type Freshness,
  type Strategy,
  type StrategyHandler,
  type StrategyRegistry,
} from "./strategy.js";
import {
  classifyFailure,
  isFailureOnlyEntry,
  isSuppressed,
  parseServerHint,
  recordFailure,
  resolveNegativeCacheOptions,
  type NegativeCacheOptions,
} from "./negative-cache.js";
import { ttlIsSet } from "./ttl.js";
import { objectUrlFor, resolveWholeEntrySrc } from "./src-resolution.js";

/**
 * Build the `init.onProgress` callback wired into the fetcher when at
 * least one listener has subscribed for `downloadProgress` on this key.
 *
 * Adapters that have native byte-progress (XHR `onprogress`, axios
 * `onDownloadProgress`, RN bridge fetchers) call this from inside the
 * fetcher; the forwarder both records that the adapter took ownership of
 * progress (`delivered()` flips to `true`) AND emits the cache event so
 * `cache.on(...)` / `handle.on(...)` subscribers receive it.
 *
 * When `delivered()` is `true` after the fetcher resolves, the cache reads
 * the body via `arrayBuffer()` instead of running its own chunked stream
 * loop - saving a per-chunk read/await pair and (for RN/Capacitor bridge
 * fetchers) the JS↔native serialisation hop on every chunk.
 */
/**
 * Per-download emit-side coalescer for `downloadProgress`, mirroring the native
 * core's `ProgressGate`: rate-limit by interval (ms) **and** a min byte advance,
 * terminal (100%) always flushes. State is local to a single download
 * invocation (one key, one fetch), so no per-key map is needed. Both conditions
 * must pass to emit; `intervalMs <= 0` / `minBytes <= 0` disable that condition.
 */
function makeProgressGate(getIntervalMs: () => number, minBytes: number) {
  let lastMs = 0;
  let lastBytes = 0;
  return (bytesReceived: number, terminal: boolean): boolean => {
    if (terminal) {
      lastMs = Date.now();
      lastBytes = bytesReceived;
      return true;
    }
    // Interval is resolved per tick: subscriptions can retune the source
    // cadence live (design §10), so we read the current effective value each
    // time rather than capturing it at download start.
    const intervalMs = getIntervalMs();
    const now = Date.now();
    const intervalOk = intervalMs <= 0 || now - lastMs >= intervalMs;
    const bytesOk = minBytes <= 0 || bytesReceived - lastBytes >= minBytes;
    if (!(intervalOk && bytesOk)) return false;
    lastMs = now;
    lastBytes = bytesReceived;
    return true;
  };
}

/**
 * Resolve the effective `downloadProgress` producer interval for `cacheKey`:
 * the finest of the cache-configured default and any live subscriber request
 * (`min(default, minSubscriberEveryMs)`). A `defaultIntervalMs` of 0 (emit per
 * chunk) always wins. See design §10.6.
 */
function resolveDownloadInterval(
  emitter: CacheEventEmitter,
  cacheKey: string,
  defaultIntervalMs: number,
): number {
  const sub = emitter.minProgressInterval("downloadProgress", cacheKey);
  return sub === null ? defaultIntervalMs : Math.min(defaultIntervalMs, sub);
}

function makeProgressForwarder(
  emitter: CacheEventEmitter,
  cacheKey: string,
  url: string,
  defaultIntervalMs: number,
  minBytes: number,
): {
  onProgress: NonNullable<FetcherInit["onProgress"]>;
  delivered: () => boolean;
} {
  let delivered = false;
  const gate = makeProgressGate(
    () => resolveDownloadInterval(emitter, cacheKey, defaultIntervalMs),
    minBytes,
  );
  return {
    onProgress: (e) => {
      delivered = true;
      const terminal = !!e.totalBytes && e.bytesReceived >= e.totalBytes;
      if (!gate(e.bytesReceived, terminal)) return;
      emitter.emit({
        type: "downloadProgress",
        timestamp: Date.now(),
        cacheKey,
        url,
        bytesReceived: e.bytesReceived,
        totalBytes: e.totalBytes,
        percent: e.totalBytes ? e.bytesReceived / e.totalBytes : null,
      });
    },
    delivered: () => delivered,
  };
}

/**
 * Whether a download may bypass the JS heap entirely via the storage
 * adapter's native `downloadToStorage` (network → disk, no bridge round-trip).
 *
 * Eligible only when ALL hold:
 *   1. the storage adapter implements `downloadToStorage`,
 *   2. no custom `Fetcher` is configured - native download bypasses
 *      `config.request`, so honouring it would silently ignore the user's
 *      transport seam,
 *   3. no `cacheWillWrite` plugin is registered - those rewrite the bytes in
 *      JS (encryption, recompression), so the bytes must land in the heap.
 *
 * When false, behaviour is byte-identical to the standard fetch path. SWR is
 * NOT a blocker (revalidation uses ETag/304, not byte diffing).
 */
function isEligibleForNativeDownload(ctx: StrategyContext): boolean {
  return (
    typeof ctx.storage.downloadToStorage === "function" &&
    ctx.config.request == null &&
    !ctx.plugins.hasWriteTransform()
  );
}

/**
 * Read a response body, optionally streaming progress as `downloadProgress`
 * events to the emitter. Gated on `hasListenersFor("downloadProgress", cacheKey)`
 * so callers pay zero overhead when nobody is listening - neither the
 * streaming reader nor the per-chunk event allocation.
 *
 * Falls back to `response.arrayBuffer()` when:
 *   • no listeners are subscribed for this key,
 *   • the fetcher already drove progress via `init.onProgress`
 *     (`fetcherDeliveredProgress === true`),
 *   • the response has no readable body (HEAD / opaque / Node-fetch with
 *     no `body` polyfill), or
 *   • `getReader()` throws (locked, unsupported runtime).
 *
 * `Content-Length` drives `totalBytes` / `percent` on each event; when the
 * server omits it (chunked transfer encoding), `totalBytes` is null and
 * `percent` is null.
 *
 * With `maxBytes`, a body over it rejects with {@link BodyTooLargeError}: before
 * any byte is read when `Content-Length` announces it, else as soon as the
 * streamed bytes pass it. Capping needs the reader, so it streams even when
 * nobody listens for progress.
 */
async function readBodyWithProgress(
  response: Response,
  cacheKey: string,
  url: string,
  emitter: CacheEventEmitter,
  fetcherDeliveredProgress: boolean,
  intervalMs: number,
  minBytes: number,
  log: Log,
  maxBytes?: number,
): Promise<ArrayBuffer> {
  const cl = response.headers.get("Content-Length");
  const totalBytes = cl ? parseInt(cl, 10) || null : null;
  const tooLarge = (bytes: number) => maxBytes !== undefined && bytes > maxBytes;
  if (totalBytes != null && tooLarge(totalBytes)) {
    void response.body?.cancel().catch(() => {});
    throw new BodyTooLargeError(cacheKey, maxBytes!);
  }
  const readWhole = async () => {
    const buf = await response.arrayBuffer();
    if (tooLarge(buf.byteLength)) throw new BodyTooLargeError(cacheKey, maxBytes!);
    return buf;
  };

  const emitting = !fetcherDeliveredProgress && emitter.hasListenersFor("downloadProgress", cacheKey);
  if (!emitting && maxBytes === undefined) return response.arrayBuffer();
  const body = response.body;
  if (!body) return readWhole();

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch (err) {
    // Without a reader the bytes still arrive, but in one piece - so no progress
    // events fire for this download and any progress UI stays at zero.
    if (emitting) {
      log.warn("config.option_downgraded", {
        field: "onProgress",
        cacheKey: cacheKey,
        reason: "stream-reader-unavailable",
        error: asError(err),
        message: "the body is read in one piece, so no progress events are emitted",
      });
    }
    return readWhole();
  }

  const gate = makeProgressGate(
    () => resolveDownloadInterval(emitter, cacheKey, intervalMs),
    minBytes,
  );
  const emitProgress = (received: number) =>
    emitter.emit({
      type: "downloadProgress",
      timestamp: Date.now(),
      cacheKey,
      url,
      bytesReceived: received,
      totalBytes,
      percent: totalBytes ? received / totalBytes : null,
    });

  const chunks: Uint8Array[] = [];
  let received = 0;
  let lastEmittedBytes = -1;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      if (tooLarge(received)) {
        void reader.cancel().catch(() => {});
        throw new BodyTooLargeError(cacheKey, maxBytes!);
      }
      chunks.push(value);
      if (!emitting) continue;
      const terminal = totalBytes != null && received >= totalBytes;
      if (gate(received, terminal)) {
        emitProgress(received);
        lastEmittedBytes = received;
      }
    }
  }
  // Guarantee a terminal emit carrying the final byte count when coalescing
  // dropped the last chunk (e.g. unknown Content-Length → no byte-terminal).
  if (emitting && received > 0 && lastEmittedBytes !== received) {
    emitProgress(received);
  }

  // Concatenate without an extra allocation by sizing the destination once.
  const out = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out.buffer;
}

export interface StrategyContext {
  storage: StorageAdapter;
  metadata: MetadataStore;
  emitter: CacheEventEmitter;
  plugins: PluginRunner;
  config: MediaCacheConfig;
  fetcher: Fetcher;
  /** The owning cache's strategies, resolved by type (design §5.2). */
  strategies: StrategyRegistry;
  /** The owning cache's log. Carried here so this layer never reaches for module state. */
  log: Log;
  /**
   * §P1.5g - per-key in-flight coalescing for the fetch-and-store path.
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
  /**
   * Called once per *scheduled* retry - the hook the `totalRetries` counter
   * hangs off. It has to be explicit rather than derived from the bus: the
   * non-terminal `downloadFailed` emitted alongside is per-attempt, but the
   * streaming paths emit that same shape for failures no retry follows, so
   * counting those events would inflate the number.
   */
  onRetryScheduled?: () => void;
}

export interface StrategyOutcome {
  result: CachedMedia;
  /**
   * Present when a cached result was served while a download for the same
   * request is still running - SWR's background revalidation, or a
   * network-first download that outlived its `fallbackAfterMs`. Resolves when
   * that download completes; null if it failed.
   */
  revalidationPromise?: Promise<CachedMedia | null>;
}

/**
 * Resolves a whole-asset request: pick the strategy (request > entry > cache,
 * through the cache's registry), hand it a handler bound to this request, and
 * check that what it resolved with came from that handler.
 */
export async function resolveWithStrategy(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<StrategyOutcome> {
  const cacheKey = await resolveKey(url, options, ctx);
  const strategy = ctx.strategies.select(options.strategy, ctx.metadata.get(cacheKey));
  const handler = new RequestStrategyHandler(strategy, url, cacheKey, options, ctx);
  let result: CachedMedia;
  try {
    result = await strategy.handle(handler);
  } catch (error) {
    // The network blocks emit `cacheMiss` themselves. A strategy that gave up
    // without reaching them - cache-only, or a custom one refusing the
    // network - still missed, and observers counting misses must hear it.
    if (!handler.wentToNetwork && !isAbortError(error)) emitMiss(ctx, cacheKey, url);
    throw error;
  }
  if (!handler.produced(result)) {
    throw new MediaCacheError(
      "STRATEGY_RESULT_INVALID",
      `strategy "${strategy.type}" resolved "${cacheKey}" with a result its handler did not produce`,
    );
  }
  return { result, revalidationPromise: handler.revalidationFor(result) };
}

/**
 * Where an entry sits on the freshness curve. `stale` covers both reasons an
 * entry is usable but due for revalidation: the `stale` flag (`no-cache`,
 * `must-revalidate`, `invalidate()`), and expiry inside the
 * `stale-while-revalidate` window. No server window (`swrExpiresAt === null`)
 * counts as unlimited: whoever asks for stale reads picked SWR explicitly, so
 * "always serve stale and revalidate" is the right default without server
 * guidance.
 */
function freshnessOf(entry: CacheEntry | null): Freshness {
  if (!entry) return "missing";
  const expired = isExpired(entry);
  if (!expired && !entry.stale) return "fresh";
  if (entry.stale || !expired) return "stale";
  if (entry.swrExpiresAt === null || Date.now() < entry.swrExpiresAt) return "stale";
  return "expired";
}

function cacheMatchAccepts(entry: CacheEntry, opts: CacheMatchOptions): boolean {
  const freshness = freshnessOf(entry);
  if (freshness === "fresh") return true;
  if (opts.acceptStale && freshness === "stale") return true;
  return !!opts.acceptMustRevalidate && !isExpired(entry);
}

/**
 * The building blocks bound to one request. Every result-producing block
 * records what it produced, so the engine can reject a result from anywhere
 * else - another request's, or one the strategy built itself.
 */
class RequestStrategyHandler implements StrategyHandler {
  readonly entry: Readonly<CacheEntry> | null;
  readonly signal: AbortSignal;
  /** Whether a network block ran, so the engine knows a miss was already reported. */
  wentToNetwork = false;

  private readonly results = new WeakSet<object>();
  private readonly downloads: { promise: Promise<CachedMedia>; settled: boolean }[] = [];
  private revalidation: Promise<CachedMedia | null> | undefined;
  /** The download handed over as this request's revalidation, so its failure is logged once. */
  private revalidationSource: Promise<CachedMedia> | undefined;

  constructor(
    private readonly strategy: Strategy,
    readonly url: string,
    readonly cacheKey: string,
    readonly options: CacheRequestOptions,
    private readonly ctx: StrategyContext,
  ) {
    const entry = servable(ctx.metadata.get(cacheKey));
    this.entry = entry ? { ...entry } : null;
    this.signal = options.signal ?? new AbortController().signal;
  }

  get freshness(): Freshness {
    return freshnessOf(servable(this.ctx.metadata.get(this.cacheKey)));
  }

  async cacheMatch(opts: CacheMatchOptions = {}): Promise<CachedMedia | null> {
    this.throwIfAborted();
    const { ctx, cacheKey, url, options } = this;
    const entry = servable(ctx.metadata.get(cacheKey));
    if (!entry || !cacheMatchAccepts(entry, opts)) return null;

    const t0 = performance.now();
    const data = await ctx.storage.read(cacheKey);
    if (!data) {
      // Lazy self-heal (design §9.7): a whole-file entry whose blob has vanished
      // is a dead row - drop it so the index stays truthful, `has()` doesn't
      // lie, and the refetch that follows isn't sent conditionally for bytes we
      // no longer have. Coverage-backed entries (composite / range / streamed)
      // never store a blob at `cacheKey`; their presence is validated by
      // `sync()`/the range path, not this read.
      if (!isCoverageBackedEntry(entry)) ctx.metadata.delete(cacheKey);
      return null;
    }

    const cacheLatency = performance.now() - t0;
    ctx.metadata.updateLastAccess(cacheKey);
    applyRequestDefaultsToEntry(entry, options);
    ctx.metadata.set(cacheKey, entry);
    emitHit(ctx, cacheKey, url, data.byteLength, cacheLatency);
    const out = await ctx.plugins.runCacheWillRead(url, cacheKey, options, data);
    return this.own(await buildResult(cacheKey, entry, "cached", true, ctx.storage, ctx.log, out));
  }

  fetchAndCachePut(opts: FetchAndCachePutOptions = {}): Promise<CachedMedia> {
    this.wentToNetwork = true;
    const download = fetchAndStore(this.url, this.cacheKey, this.options, this.ctx).then((r) =>
      this.own(r),
    );
    const record = { promise: download, settled: false };
    const settle = () => {
      record.settled = true;
    };
    download.then(settle, settle);
    this.downloads.push(record);

    const { deadlineMs } = opts;
    if (deadlineMs === undefined || !(deadlineMs >= 0)) return download;
    return withDeadline(download, deadlineMs, this.cacheKey);
  }

  async fetch(): Promise<CachedMedia> {
    this.wentToNetwork = true;
    return this.own(await networkOnly(this.url, this.cacheKey, this.options, this.ctx));
  }

  async serveStale(error: unknown): Promise<CachedMedia | null> {
    const fallback = await tryServeStaleOnError(this.url, this.cacheKey, this.options, this.ctx, error);
    return fallback ? this.own(fallback) : null;
  }

  revalidate(): void {
    if (this.revalidation) return;
    this.revalidation = this.asRevalidation(this.fetchAndCachePut());
  }

  waitUntil(work: Promise<unknown>): void {
    work.catch((err: unknown) => {
      if (work === this.revalidationSource || isAbortError(err)) return;
      this.ctx.log.warn("strategy.background_failed", {
        strategy: this.strategy.type,
        cacheKey: this.cacheKey,
        url: this.url,
        error: asError(err),
      });
    });
  }

  produced(result: unknown): result is CachedMedia {
    return typeof result === "object" && result !== null && this.results.has(result);
  }

  /**
   * The revalidation to report for `result`: the one `revalidate()` started,
   * or - when a cached result is served while one of this request's downloads
   * is still running - that download, which is about to replace the bytes the
   * caller was just given.
   */
  revalidationFor(result: CachedMedia): Promise<CachedMedia | null> | undefined {
    if (this.revalidation) return this.revalidation;
    if (!result.fromCache) return undefined;
    const pending = this.downloads.find((d) => !d.settled);
    if (!pending) return undefined;
    this.revalidationSource = pending.promise;
    return this.asRevalidation(pending.promise);
  }

  private asRevalidation(download: Promise<CachedMedia>): Promise<CachedMedia | null> {
    const { ctx, cacheKey, url } = this;
    return download
      .then((fresh) => {
        // The C++ core emits EntryRevalidated from its SWR background path
        // for both outcomes - the 304 and the 200 that replaced the bytes
        // (strategy_engine.cpp). Here only the 304 announces itself, from
        // inside `fetchAndStore`, which is backwards: the 304 is the case
        // where nothing a consumer can see changed, and the 200 is the one
        // that swapped the bytes under them. Anything reacting to this
        // event - `watchMedia`, and the reactive `src` it drives - would sit
        // still through exactly the update it exists to catch.
        //
        // Emitted here rather than in `fetchAndStore` because that is also
        // the plain first-download path, where nothing was revalidated.
        if (fresh.status !== "revalidated") {
          ctx.emitter.emit({ type: "entryRevalidated", timestamp: Date.now(), cacheKey, url });
        }
        return fresh;
      })
      .catch((err) => {
        // Recovered, but not invisible: the caller got stale-but-valid bytes while
        // the refresh behind them failed, and only a log can say so.
        ctx.log.warn("revalidate.failed", { cacheKey: cacheKey, error: asError(err) });
        return null;
      });
  }

  private own(result: CachedMedia): CachedMedia {
    this.results.add(result);
    return result;
  }

  private throwIfAborted(): void {
    if (this.signal.aborted) throw createAbortError("Download cancelled");
  }
}

function withDeadline(
  download: Promise<CachedMedia>,
  deadlineMs: number,
  cacheKey: string,
): Promise<CachedMedia> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new DeadlineExceededError(cacheKey, deadlineMs, download)),
      deadlineMs,
    );
    download.then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Network-only: always fetch from network. Never read or write cache.
 * Pure passthrough. Reading the body into memory is capped at
 * `maxInMemoryBodyBytes`; `src` is the origin URL and is not.
 */
async function networkOnly(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CachedMedia> {
  const entry = ctx.metadata.get(cacheKey);
  const fctx = resolveFetchContext(options, entry ?? null, ctx.config);
  const headers = fctx.headers;
  const method = options.method ?? ctx.config.method ?? "GET";

  // `network-only` is suppressed like any other strategy. Its contract is "do
  // not read the cache", and a suppression window is a cache read - but a
  // network-only render loop against a dead asset is precisely the pathology
  // this exists for, so the traffic wins. `{ negativeCache: { consult: false } }`
  // is the per-request way out.
  guardSuppressed(url, cacheKey, options, ctx);

  ctx.emitter.emit({ type: "downloadStarted", timestamp: Date.now(), cacheKey, url });

  const retryOptions = resolveRetryOptions(fctx.retry, undefined);
  const retryLog = createRetryLog(ctx.log, {
    cacheKey: cacheKey,
    url,
    maxAttempts: retryOptions?.http.maxRetries,
  });

  // Wire `init.onProgress` only when at least one listener has subscribed
  // for this key - saves the closure allocation when nobody cares. Adapters
  // that natively expose progress (XHR, RN bridges) call it; otherwise we
  // fall back to streaming `response.body` ourselves in `readBodyWithProgress`.
  const wantProgress = ctx.emitter.hasListenersFor("downloadProgress", cacheKey);
  const progress = wantProgress
    ? makeProgressForwarder(
        ctx.emitter,
        cacheKey,
        url,
        ctx.config.downloadProgressIntervalMs ?? 100,
        ctx.config.downloadProgressMinBytes ?? 0,
      )
    : null;

  let response: Response;
  const fetchStart = performance.now();
  try {
    const doFetch = async (): Promise<Response> => {
      const credentials = fctx.credentials;
      const resp = await ctx.fetcher(url, {
        method,
        headers,
        body: options.body as BodyInit | undefined,
        signal: options.signal,
        credentials,
        onProgress: progress?.onProgress,
        timeouts: options.timeouts,
      });
      if (!resp.ok && isRetryableStatus(resp.status, retryOptions)) {
        throw new HttpError(resp.status, url);
      }
      return resp;
    };

    if (retryOptions) {
      response = await withRetry(doFetch, retryOptions, options.signal, {
        onEvent: (ev) => {
          if (ev.kind === "scheduled") {
            // The bus event is per-attempt by design; subscribers count
            // attempts. The log record for a *terminal* failure is emitted once,
            // from the catch below.
            ctx.emitter.emit({ type: "downloadFailed", timestamp: Date.now(), cacheKey, url });
            ctx.onRetryScheduled?.();
          }
          retryLog.onEvent(ev);
        },
      });
    } else {
      response = await doFetch();
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    ctx.emitter.emit({
      type: "downloadFailed",
      timestamp: Date.now(),
      cacheKey,
      url,
      terminal: true,
    } as import("./types.js").CacheDownloadFailedEvent);
    // Surfaced to the caller, so it is reported once at `error` - except for a
    // cancellation, which is what the caller asked for, not a fault.
    if (isAbortError(err)) {
      ctx.log.debug("download.cancelled", { cacheKey: cacheKey, url });
    } else {
      ctx.log.error("download.failed", {
        cacheKey: cacheKey,
        url,
        error: err,
        ...(retryLog.attempts() > 0 ? { attempt: retryLog.attempts() } : {}),
      });
    }
    rememberFailure(url, cacheKey, options, ctx, err);
    throw err;
  }

  if (!response.ok) {
    const err = new HttpError(response.status, url);
    ctx.emitter.emit({
      type: "downloadFailed",
      timestamp: Date.now(),
      cacheKey,
      url,
      terminal: true,
      status: response.status,
    } as import("./types.js").CacheDownloadFailedEvent);
    ctx.log.error("download.failed", { cacheKey: cacheKey, url, httpStatus: response.status });
    rememberFailure(url, cacheKey, options, ctx, err, response);
    throw err;
  }

  // The origin answered, so anything remembered about this asset is void.
  clearFailure(url, cacheKey, options, ctx);

  const size = parseInt(response.headers.get("Content-Length") ?? "0", 10) || 0;
  const fetchLatency = performance.now() - fetchStart;
  ctx.emitter.emit({
    type: "downloadCompleted",
    timestamp: Date.now(),
    cacheKey,
    url,
    size,
    latencyMs: fetchLatency,
  });

  let cachedRead: Promise<ArrayBuffer> | null = null;
  function readOnce(): Promise<ArrayBuffer> {
    if (!cachedRead) {
      cachedRead = readBodyWithProgress(
        response,
        cacheKey,
        url,
        ctx.emitter,
        progress?.delivered() ?? false,
        ctx.config.downloadProgressIntervalMs ?? 100,
        ctx.config.downloadProgressMinBytes ?? 0,
        ctx.log,
        resolveMaxInMemoryBodyBytes(options, ctx.config),
      );
    }
    return cachedRead;
  }

  const media: CachedMedia = {
    src: url,
    status: "downloaded",
    metadata: {
      cacheKey,
      url,
      filename: resolveFilename(url, options, ctx.config),
      contentType: response.headers.get("Content-Type"),
      size: size || null,
      totalBytes: null,
      headers: extractCacheHeaders(response),
    } as CacheEntry,
    fromCache: false,
    data: () => readOnce(),
    text: () => readOnce().then((buf) => new TextDecoder().decode(buf)),
    json: <T = unknown>() => readOnce().then((buf) => JSON.parse(new TextDecoder().decode(buf)) as T),
    objectUrl: () =>
      objectUrlFor(
        media,
        readOnce,
        response.headers.get("Content-Type") ?? "application/octet-stream",
      ),
  };
  return media;
}

// ─── Shared Helpers ─────────────────────────────────────────────

async function resolveKey(
  url: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<string> {
  const rawKey = resolveCacheKey(url, options, ctx.config, ctx.log);
  return ctx.plugins.runCacheKeyWillResolve(url, rawKey, options);
}

async function fetchAndStore(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext
): Promise<CachedMedia> {
  // Before anything else, and before the queue: a suppressed request must not
  // even take a queue slot. Sits here rather than in each strategy so all three
  // network-going strategies are covered at one choke point - and note it is
  // *after* the fresh-hit checks in those strategies, so a good cached copy is
  // always served whatever the last revalidation did.
  guardSuppressed(url, cacheKey, options, ctx);

  // §P1.5g: `cacheMiss` is per-caller observability - emit before the
  // queue gate so subscribers who piggyback on an existing in-flight fetch
  // still record their miss.
  emitMiss(ctx, cacheKey, url);

  return runStoreLeader(url, cacheKey, options, ctx, true);
}

/**
 * Fetch a stored entry again and store the answer - `cache.revalidate()`.
 *
 * The same coalesced path as a `get()` that goes to the network, so a call for
 * a key already downloading joins that download and takes its answer. Not a
 * cache miss: the caller holds a copy and asked for a newer one. With
 * `conditional: false` no validators are sent, so the origin has to answer
 * with the full body.
 */
export async function refetchEntry(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
  conditional: boolean,
): Promise<CachedMedia> {
  guardSuppressed(url, cacheKey, options, ctx);
  return runStoreLeader(url, cacheKey, options, ctx, conditional);
}

function runStoreLeader(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
  conditional: boolean,
): Promise<CachedMedia> {
  // When a queue is wired in, coalesce the actual work (network fetch,
  // storage write, download-lifecycle events). K concurrent callers share
  // one execution of `doFetchAndStoreLeader`.
  if (ctx.queue) {
    const peekEntry = ctx.metadata.get(cacheKey);
    const priority = (options.priority ?? peekEntry?.priority ?? "normal") as Priority;
    const handle = ctx.queue.enqueue(cacheKey, priority, async (signal) => {
      return doFetchAndStoreLeader(url, cacheKey, { ...options, signal }, ctx, conditional);
    });
    ctx.onQueueHandle?.({ cancel: handle.cancel, setPriority: handle.setPriority });
    return handle.promise;
  }

  // Fallback path (unit tests / direct strategy calls without a queue):
  // run the leader body inline. Same semantics as before the split.
  return doFetchAndStoreLeader(url, cacheKey, options, ctx, conditional);
}

async function doFetchAndStoreLeader(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
  conditional: boolean,
): Promise<CachedMedia> {
  const resolver = options.resolveSignedUrl ?? ctx.config.resolveSignedUrl;
  let currentFetchUrl: string;
  let signedUrlExpiresAt: number | undefined;
  // Tracks whether the single, free signed-URL re-resolution has been spent.
  // Initialised to `true` when we had to mint a *fresh* URL at the start of
  // this get() - a 403 on a just-signed URL is a genuine authorization
  // failure, not a staleness symptom, so it gets no free re-resolve and is
  // governed directly by the retry policy. When we *reused* a cached signed
  // URL (or there's no resolver) it starts `false`, so the first 403 buys one
  // free re-resolution before the policy takes over.
  //
  // `reresolveFreshSignedUrlOn403` opts out of that distinction, for resolvers
  // that mint from their own token cache and so can hand back a URL that is
  // fresh here and already dead at the origin.
  let signedUrlReresolved = false;

  if (resolver) {
    const existing = ctx.metadata.get(cacheKey);
    if (existing?.url && !isSignedUrlExpired(existing.signedUrlExpiresAt)) {
      currentFetchUrl = existing.url;
      signedUrlExpiresAt = existing.signedUrlExpiresAt ?? undefined;
    } else {
      const resolved = normalizeResolverResult(await resolver(cacheKey));
      currentFetchUrl = resolved.url;
      signedUrlExpiresAt = resolved.expiresAt;
      signedUrlReresolved = !ctx.config.reresolveFreshSignedUrlOn403;
    }
  } else {
    currentFetchUrl = url;
  }

  const existingEntry = ctx.metadata.get(cacheKey);
  const fctx = resolveFetchContext(options, existingEntry ?? null, ctx.config);
  const headers = fctx.headers;
  const method = options.method ?? ctx.config.method ?? "GET";

  // Conditional request: use stored ETag/Last-Modified for revalidation. Only
  // this storing path is conditional - a 304 refreshes bytes we hold, and
  // `networkOnly` holds none, so it always asks for the full response.
  let willSendConditional = false;
  if (conditional && existingEntry?.etag) {
    headers["If-None-Match"] = existingEntry.etag;
    willSendConditional = true;
  }
  if (conditional && existingEntry?.lastModified) {
    headers["If-Modified-Since"] = existingEntry.lastModified;
    willSendConditional = true;
  }

  // Native direct-to-disk download eligibility. We additionally exclude
  // conditional requests: a 304 (empty body) would leave the staged file empty
  // with nothing to commit. Revalidation responses are tiny, so keeping them on
  // the JS path is cheap and correct.
  const useNativeDownload =
    isEligibleForNativeDownload(ctx) && !willSendConditional;
  // Staging key for the native path: the download streams straight to disk
  // under `<cacheKey>.part` and is only committed (moved) onto `cacheKey` after the
  // response is verified 2xx. A 403/4xx/5xx discards the staging file and
  // leaves any pre-existing cached file at `cacheKey` completely untouched.
  const stagingKey = `${cacheKey}.part`;
  // Set by the native branch once bytes are persisted straight to disk.
  let nativePersistedSize: number | null = null;

  ctx.emitter.emit({
    type: "downloadStarted",
    timestamp: Date.now(),
    cacheKey,
    url,
  });

  const retryOptions = resolveRetryOptions(fctx.retry, undefined);
  const retryLog = createRetryLog(ctx.log, {
    cacheKey: cacheKey,
    url,
    maxAttempts: retryOptions?.http.maxRetries,
  });

  // See `networkOnly` for the rationale: only build the forwarder when
  // someone is listening for `downloadProgress` on this key.
  const wantProgress = ctx.emitter.hasListenersFor("downloadProgress", cacheKey);
  const progress = wantProgress
    ? makeProgressForwarder(
        ctx.emitter,
        cacheKey,
        url,
        ctx.config.downloadProgressIntervalMs ?? 100,
        ctx.config.downloadProgressMinBytes ?? 0,
      )
    : null;

  // Discard a staged native download (error body or stale bytes). The live
  // cache file at `cacheKey` is never touched - only the `.part` sibling. Declared
  // out here so the catch below can reach it: an abort or a dropped socket
  // strands a staging file too, and nothing else ever comes back for it.
  const discardStaging = async (): Promise<void> => {
    if (!useNativeDownload) return;
    await safeDelete(ctx, stagingKey);
    nativePersistedSize = null;
  };

  let response: Response;
  const fetchStart = performance.now();
  try {
    const credentials = fctx.credentials;
    // Single network round-trip against `currentFetchUrl`. The native branch
    // streams straight to the `.part` staging file; the JS branch buffers via
    // the fetcher. No status interpretation here - `doFetch` owns that.
    const transport = async (): Promise<Response> => {
      if (useNativeDownload) {
        const dl = await ctx.storage.downloadToStorage!(stagingKey, currentFetchUrl, {
          headers,
          signal: options.signal,
          timeouts: resolveTimeouts(options.timeouts, ctx.config.timeouts),
          onProgress: progress
            ? (received, total) =>
                progress.onProgress({ bytesReceived: received, totalBytes: total })
            : undefined,
        });
        nativePersistedSize = dl.size;
        return new Response(null, { status: dl.status, headers: dl.headers });
      }
      return ctx.fetcher(currentFetchUrl, {
        method,
        headers,
        body: options.body as BodyInit | undefined,
        signal: options.signal,
        onProgress: progress?.onProgress,
        credentials,
        timeouts: options.timeouts,
      });
    };

    const doFetch = async (): Promise<Response> => {
      let resp = await transport();

      // ── Layer 1: one free signed-URL recovery ──
      // A 403 on a *reused* signed URL almost always means the signature went
      // stale. Mint a fresh URL and refetch exactly once - free of charge: it
      // is not counted against the retry budget and runs even when retries are
      // disabled. `signedUrlReresolved` makes this single-shot, so a freshly
      // signed URL that *still* 403s falls through to Layer 2 as a real error.
      if (resp.status === 403 && resolver && !signedUrlReresolved) {
        signedUrlReresolved = true;
        await discardStaging();
        // Worth `warn`: it means the app handed us a URL whose signature had
        // already expired. We recover for free, but someone caching URLs too
        // long only ever finds out from this record.
        ctx.log.warn("signed_url.expired", {
          cacheKey: cacheKey,
          reason: "stale-signature",
          httpStatus: resp.status,
        });
        const resolved = normalizeResolverResult(await resolver(cacheKey));
        currentFetchUrl = resolved.url;
        signedUrlExpiresAt = resolved.expiresAt;
        resp = await transport();
      }

      // ── Layer 2: real status → obey the retry policy ──
      // Any non-2xx that survived Layer 1 is genuine. Discard the staged error
      // body, then defer to `perStatusCode`/defaults: a retryable status throws
      // `HttpError` (the loop reuses `currentFetchUrl` - no re-resolve), a
      // non-retryable one returns so the post-loop code rejects with the status.
      if (!resp.ok && resp.status !== 304) {
        await discardStaging();
        if (isRetryableStatus(resp.status, retryOptions)) {
          throw new HttpError(resp.status, currentFetchUrl);
        }
      }
      return resp;
    };

    if (retryOptions) {
      response = await withRetry(doFetch, retryOptions, options.signal, {
        onEvent: (ev) => {
          if (ev.kind === "scheduled") {
            ctx.emitter.emit({
              type: "downloadFailed",
              timestamp: Date.now(),
              cacheKey,
              url,
            });
            ctx.onRetryScheduled?.();
          }
          retryLog.onEvent(ev);
        },
      });
    } else {
      response = await doFetch();
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    // Whatever reached the staging file is a truncated copy of the asset that
    // nothing resumes from, and it is keyed where no metadata row points at it,
    // so leaving it behind is a file that never gets read and never gets swept.
    await discardStaging();
    ctx.emitter.emit({
      type: "downloadFailed",
      timestamp: Date.now(),
      cacheKey,
      url,
      terminal: true,
    } as import("./types.js").CacheDownloadFailedEvent);
    if (isAbortError(err)) {
      ctx.log.debug("download.cancelled", { cacheKey: cacheKey, url });
    } else {
      ctx.log.error("download.failed", {
        cacheKey: cacheKey,
        url,
        error: err,
        ...(retryLog.attempts() > 0 ? { attempt: retryLog.attempts() } : {}),
      });
    }
    // No response to read server guidance from: the request never completed,
    // or its error body was already discarded above.
    rememberFailure(url, cacheKey, options, ctx, err);
    throw err;
  }

  // 304 Not Modified - revalidation successful
  if (response.status === 304 && existingEntry) {
    const ttlOpts = { ...options, ignoreServerHeaders: fctx.ignoreServerHeaders };
    const revalTtl = resolveTtl(response, ttlOpts, ctx.config);
    if (revalTtl.ttl !== undefined && revalTtl.ttl !== null) {
      existingEntry.expiresAt = Date.now() + revalTtl.ttl * 1000;
      if (revalTtl.swrSeconds != null && revalTtl.swrSeconds >= 0) {
        existingEntry.swrExpiresAt = existingEntry.expiresAt + revalTtl.swrSeconds * 1000;
      }
    }
    existingEntry.stale = revalTtl.stale === true;
    existingEntry.lastAccessedAt = Date.now();
    applyRequestDefaultsToEntry(existingEntry, options);
    ctx.metadata.set(cacheKey, existingEntry);
    // A 304 is the origin answering, so a failing revalidation has recovered.
    clearFailure(url, cacheKey, options, ctx);
    await ctx.metadata.persist();

    // Parity with the C++ core: surface a successful conditional revalidation
    // (304) as a first-class bus event, not just handle state, so SWR is
    // observable identically across cores.
    ctx.emitter.emit({ type: "entryRevalidated", timestamp: Date.now(), cacheKey, url });

    return await buildResult(cacheKey, existingEntry, "revalidated", true, ctx.storage, ctx.log);
  }

  if (!response.ok) {
    const err = new HttpError(response.status, url);
    ctx.emitter.emit({
      type: "downloadFailed",
      timestamp: Date.now(),
      cacheKey,
      url,
      terminal: true,
      status: response.status,
    } as import("./types.js").CacheDownloadFailedEvent);
    ctx.log.error("download.failed", { cacheKey: cacheKey, url, httpStatus: response.status, error: err });
    // The error response is in hand, so `Retry-After` / `Cache-Control` on it
    // can set the window instead of our defaults.
    rememberFailure(url, cacheKey, options, ctx, err, response);
    throw err;
  }

  const contentLength = response.headers.get("Content-Length");
  const totalBytes = contentLength ? parseInt(contentLength, 10) : null;

  // `finalData` holds the body in JS only on the standard path. On the native
  // direct-to-disk path the bytes are already on disk and never enter the heap
  // (`finalData` stays null; `buildResult` lazily reads from disk on demand).
  let finalData: ArrayBuffer | null;
  let storedSize: number;

  if (useNativeDownload) {
    storedSize = nativePersistedSize ?? 0;
    // Content-Length verification against the on-disk (staged) size. On a
    // mismatch we discard the staging file; the live key stays intact.
    if (totalBytes !== null && storedSize !== totalBytes) {
      await safeDelete(ctx, stagingKey);
      throw new ContentLengthMismatchError(url, totalBytes, storedSize);
    }
    finalData = null;
  } else {
    const data = await readBodyWithProgress(
      response,
      cacheKey,
      url,
      ctx.emitter,
      progress?.delivered() ?? false,
      ctx.config.downloadProgressIntervalMs ?? 100,
      ctx.config.downloadProgressMinBytes ?? 0,
      ctx.log,
    );

    // Content-Length verification
    if (totalBytes !== null && data.byteLength !== totalBytes) {
      const err = new ContentLengthMismatchError(url, totalBytes, data.byteLength);
      throw err;
    }

    // Let plugins transform data before writing
    finalData = await ctx.plugins.runCacheWillWrite(url, cacheKey, options, data);
    storedSize = finalData.byteLength;
  }

  const storedUrl = resolver ? currentFetchUrl : url;
  const filename = resolveFilename(url || currentFetchUrl, options, ctx.config);
  const ttlOpts = { ...options, ignoreServerHeaders: fctx.ignoreServerHeaders };
  const ttlResult = resolveTtl(response, ttlOpts, ctx.config);

  const ct = response.headers.get("Content-Type") ?? undefined;
  if (!useNativeDownload) {
    await ctx.storage.write(cacheKey, finalData!, ct ? { contentType: ct } : undefined);
  } else {
    // Commit the staged download onto its final key now that the response is
    // verified 2xx + length-checked. Until this point any pre-existing file at
    // `cacheKey` was untouched, so a failed/aborted download never corrupts it.
    await commitStaging(ctx, stagingKey, cacheKey);
  }

  const entry = ctx.metadata.createEntry(cacheKey, storedUrl, filename, {
    strategy: strategyTypeOf(options.strategy ?? ctx.config.strategy),
    ttl: ttlResult.ttl,
    tags: options.tags,
    version: options.version,
    contentType: response.headers.get("Content-Type"),
    size: storedSize,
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

  applyRequestDefaultsToEntry(entry, options);

  // Bytes are committed, so the asset has genuinely recovered. Before the
  // replacement below, which would drop the record silently - the row needs to
  // go through `clearFailure` for the event and the counter to stay honest.
  clearFailure(url, cacheKey, options, ctx);

  ctx.metadata.set(cacheKey, entry);
  await ctx.metadata.persist();

  const fetchLatency = performance.now() - fetchStart;
  ctx.emitter.emit({
    type: "downloadCompleted",
    timestamp: Date.now(),
    cacheKey,
    url,
    size: storedSize,
    latencyMs: fetchLatency,
  });

  ctx.emitter.emit({
    type: "cacheStored",
    timestamp: Date.now(),
    cacheKey,
    url,
  });

  return await buildResult(cacheKey, entry, "downloaded", false, ctx.storage, ctx.log, finalData ?? undefined);
}

async function buildResult(
  cacheKey: string,
  metadata: CacheEntry,
  status: CachedMedia["status"],
  fromCache: boolean,
  storage: StorageAdapter,
  log: Log,
  preloadedData?: ArrayBuffer,
): Promise<CachedMedia> {
  let cachedRead: Promise<ArrayBuffer> | null =
    preloadedData ? Promise.resolve(preloadedData) : null;

  function readOnce(): Promise<ArrayBuffer> {
    if (!cachedRead) {
      cachedRead = storage.read(cacheKey).then((buf) => {
        if (!buf) throw new MediaCacheError("BODY_UNAVAILABLE", `Body unavailable for key "${cacheKey}"`);
        return buf;
      });
    }
    return cachedRead;
  }

  // On the web the key is the honest placeholder rather than the final answer:
  // blobbing here would force an eager read of every entry on every `get()`,
  // so the handle path does it lazily instead (see `handle.ts`).
  const src = await resolveWholeEntrySrc({ storage, cacheKey, webFallback: cacheKey, log });

  const media: CachedMedia = {
    src,
    status,
    metadata,
    fromCache,
    data: () => readOnce(),
    text: () => readOnce().then((buf) => new TextDecoder().decode(buf)),
    json: <T = unknown>() => readOnce().then((buf) => JSON.parse(new TextDecoder().decode(buf)) as T),
    objectUrl: () =>
      objectUrlFor(media, readOnce, metadata.contentType ?? "application/octet-stream"),
  };
  return media;
}

function isExpired(entry: CacheEntry): boolean {
  if (entry.expiresAt === null) return false;
  return Date.now() >= entry.expiresAt;
}

/**
 * stale-if-error gate (RFC 5861): may an EXPIRED entry be served as a
 * last-resort fallback after a failed network attempt?
 *
 *   - `true` (default) - yes, with no time bound.
 *   - `false`          - never; expiry is a hard correctness boundary.
 *   - number N         - only within N seconds past `expiresAt`.
 *
 * Resolution: per-call `options.staleIfError` > `config.staleIfError` > true.
 * Only consulted for expired entries - a fresh entry is always an acceptable
 * fallback.
 */
function staleIfErrorAllows(
  entry: CacheEntry,
  options: CacheRequestOptions,
  config: MediaCacheConfig,
): boolean {
  const v = options.staleIfError ?? config.staleIfError ?? true;
  if (v === false) return false;
  if (v === true) return true;
  if (entry.expiresAt === null) return true;
  return Date.now() < entry.expiresAt + v * 1000;
}

/** Cancellation is not a network failure - never serve a stale fallback for it. */
/**
 * Last-resort cache fallback after a failed network attempt, shared by
 * cache-first, network-first, and SWR (too-stale branch):
 *
 *   - fresh entry with readable bytes  → always served,
 *   - expired entry                    → served only when the `staleIfError`
 *     window allows it,
 *   - aborted request / no entry / no bytes → `null` (caller rethrows).
 */
async function tryServeStaleOnError(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
  cause: unknown,
): Promise<CachedMedia | null> {
  if (isAbortError(cause)) return null;

  const entry = ctx.metadata.get(cacheKey);
  if (!entry) return null;
  if (isExpired(entry) && !staleIfErrorAllows(entry, options, ctx.config)) {
    return null;
  }

  const t0 = performance.now();
  const data = await ctx.storage.read(cacheKey);
  if (!data) return null;

  const cacheLatency = performance.now() - t0;
  ctx.metadata.updateLastAccess(cacheKey);
  applyRequestDefaultsToEntry(entry, options);
  ctx.metadata.set(cacheKey, entry);
  // The caller is handed bytes and a successful result, so nothing in its own
  // code path reveals that the network attempt failed or how old these bytes
  // are. This record is the only place that says so (D6).
  ctx.log.warn("cache.stale_served", {
    cacheKey: cacheKey,
    url,
    ageMs: Date.now() - entry.createdAt,
    bytes: data.byteLength,
    error: asError(cause),
    ...(entry.expiresAt === null
      ? {}
      : { expiredForMs: Math.max(0, Date.now() - entry.expiresAt) }),
  });
  emitHit(ctx, cacheKey, url, data.byteLength, cacheLatency);
  const out = await ctx.plugins.runCacheWillRead(url, cacheKey, options, data);
  return await buildResult(cacheKey, entry, "cached", true, ctx.storage, ctx.log, out);
}

// ─── Negative cache (docs/negative-caching-design.md) ────────────────────
//
// Three touch points, all on the network-going paths: consult before a fetch,
// fold a terminal failure in after one, and clear the record when the asset
// comes back. Nothing here schedules anything - a suppression window is a
// stored timestamp, noticed only when someone asks.
//
// The policy ladder is two-tier (cache config → per-request), deliberately
// unlike `retry`'s three. Persisting it on the entry would turn the
// `{ consult: false }` escape hatch - a one-shot "try again" bypass - into a
// permanent per-asset opt-out, which is the opposite of what it is for.

function negativeCacheFor(
  options: CacheRequestOptions,
  ctx: StrategyContext,
): NegativeCacheOptions | null {
  return resolveNegativeCacheOptions(options.negativeCache, ctx.config.negativeCache);
}

/**
 * An entry as a *read* path should see it: `null` for a row that holds only a
 * failure record.
 *
 * Such a row is not a cache entry, it is a note about one, and every read path
 * has to be told so explicitly - a zero-byte incomplete row is otherwise
 * indistinguishable from a fresh entry whose blob has vanished, which
 * `cacheFirst` self-heals by deleting the row (design §9.7). That would drop
 * the failure record on the very next request and undo the suppression.
 */
function servable(entry: CacheEntry | null): CacheEntry | null {
  return entry && isFailureOnlyEntry(entry) ? null : entry;
}

/**
 * Answer from a remembered failure instead of the network, if there is one in
 * force.
 *
 * Throws {@link SuppressedRequestError} having made no request. The callers
 * that can serve stale bytes run `tryServeStaleOnError` on the way out, which
 * is how suppression composes with `staleIfError`: the origin is spared and the
 * user still sees the last good copy.
 */
function guardSuppressed(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
): void {
  const opts = negativeCacheFor(options, ctx);
  if (!opts?.consult) return;

  const record = ctx.metadata.get(cacheKey)?.failure;
  if (!isSuppressed(record) || !record) return;

  // Mutated in place, without marking the key dirty. The whole point of this
  // path is to do less work than a request would, and an index write per
  // suppressed get in a render loop is exactly the cost we are removing; the
  // count rides along with whatever writes next.
  record.suppressedHits++;

  ctx.emitter.emit({
    type: "fetchSuppressed",
    timestamp: Date.now(),
    cacheKey,
    url,
    httpStatus: record.status,
    suppressUntil: record.suppressUntil,
    consecutiveFailures: record.consecutive,
  } as import("./types.js").CacheFetchSuppressedEvent);

  // Every suppressed request is recorded, because the traffic is gone and this
  // is the only remaining evidence that anything happened. At `debug` because
  // in the pathology it exists for, it fires as often as the render loop.
  ctx.log.debug("negative.suppressed", {
    cacheKey: cacheKey,
    url,
    httpStatus: record.status,
    errorCode: record.errorCode,
    reason: record.reason,
    consecutive: record.consecutive,
    delayMs: Math.max(0, record.suppressUntil - Date.now()),
  });

  throw new SuppressedRequestError(cacheKey, record);
}

/**
 * Fold a *terminal* failure into the record for this key - one call per
 * request that gave up, never per retry attempt.
 *
 * `response` is the error response where there was one, so the origin's own
 * `Retry-After` / `Cache-Control` can override our defaults.
 */
function rememberFailure(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
  error: unknown,
  response?: Response,
): void {
  const opts = negativeCacheFor(options, ctx);
  if (!opts?.remember) return;

  // Never our own suppression coming back around: it is not a new failure, and
  // counting it would let a record extend its own window forever.
  if (error instanceof SuppressedRequestError) return;

  const outcome = classifyFailure(error);
  if (!outcome) return;

  // A failure accrued while the device is offline describes the network, not
  // the asset. Remembering it would let a tunnel poison every asset requested
  // during it - the worst failure mode this feature has.
  if (outcome.status === 0 && !isOnline()) return;

  const ignoreServerHeaders =
    options.ignoreServerHeaders ?? ctx.config.ignoreServerHeaders ?? false;
  const serverHint =
    opts.honorServerHeaders && !ignoreServerHeaders
      ? parseServerHint(response?.headers)
      : undefined;

  const existing = ctx.metadata.get(cacheKey)?.failure;
  const record = recordFailure(existing, outcome, opts, { serverHint });
  if (!record) return;

  ctx.metadata.setFailure(cacheKey, url, record, opts);

  ctx.emitter.emit({
    type: "failureRemembered",
    timestamp: Date.now(),
    cacheKey,
    url,
    httpStatus: record.status,
    suppressUntil: record.suppressUntil,
    consecutiveFailures: record.consecutive,
  } as import("./types.js").CacheFailureRememberedEvent);

  ctx.log.info("negative.remembered", {
    cacheKey: cacheKey,
    url,
    httpStatus: record.status,
    errorCode: record.errorCode,
    reason: record.reason,
    consecutive: record.consecutive,
    delayMs: Math.max(0, record.suppressUntil - Date.now()),
  });
}

/** Forget this key's failures - the asset answered, so the history is void. */
function clearFailure(
  url: string,
  cacheKey: string,
  options: CacheRequestOptions,
  ctx: StrategyContext,
): void {
  // Read the record before consulting the policy: a success must clear whatever
  // is there even if the feature was switched off since it was written, or a
  // record outlives the config that created it and suppresses forever.
  if (!ctx.metadata.get(cacheKey)?.failure) return;
  const record = ctx.metadata.clearFailure(cacheKey);
  if (!record) return;

  ctx.emitter.emit({
    type: "failureCleared",
    timestamp: Date.now(),
    cacheKey,
    url,
    suppressedHits: record.suppressedHits,
  } as import("./types.js").CacheFailureClearedEvent);

  ctx.log.info("negative.cleared", {
    cacheKey: cacheKey,
    url,
    httpStatus: record.status,
    consecutive: record.consecutive,
    count: record.suppressedHits,
  });
}

/**
 * Whether an entry stores its bytes as RangeStore coverage / a packed chunk
 * table (composite, range, streamed) rather than a single blob at `entry.cacheKey`.
 * Such entries must not be judged present/absent by `storage.read(cacheKey)`
 * (design §9.7) - used to gate lazy self-heal in the whole-file read path.
 */
function isCoverageBackedEntry(entry: CacheEntry): boolean {
  if (entry.chunks && Object.keys(entry.chunks).length > 0) return true;
  if (entry.videoEvictionMode) return true;
  const t = entry.chunkType;
  return t === "hls" || t === "dash" || t === "progressive" || t === "composite";
}

/**
 * Last-write-wins copy of the persistable subset of {@link CacheRequestOptions}
 * onto an entry. Called from every successful `put()` AND every successful
 * `get()` so the entry always reflects the freshest fetch context - the
 * 3-tier resolver replays it on the next refetch / revalidation.
 *
 * `headers` and `retry.perStatusCode` deep-merge per-key so partial overrides
 * compose with previously stored defaults rather than replacing them
 * wholesale. Pass `headers: { Foo: undefined }` on the call to clear an
 * inherited key.
 */
export function applyRequestDefaultsToEntry(
  entry: CacheEntry,
  callOpts: CacheRequestOptions,
): void {
  if (callOpts.strategy !== undefined) entry.strategy = strategyTypeOf(callOpts.strategy);
  if (callOpts.priority !== undefined) entry.priority = callOpts.priority;
  if (callOpts.credentials !== undefined) entry.credentials = callOpts.credentials;
  if (callOpts.ignoreServerHeaders !== undefined) {
    entry.ignoreServerHeaders = callOpts.ignoreServerHeaders;
  }
  if (callOpts.includeQueryString !== undefined) {
    entry.includeQueryString = callOpts.includeQueryString;
  }
  if (callOpts.naming !== undefined) entry.naming = callOpts.naming;
  if (callOpts.tags !== undefined) entry.tags = [...callOpts.tags];
  if (callOpts.version !== undefined) entry.version = callOpts.version;
  if (callOpts.pinned !== undefined) entry.pinned = callOpts.pinned;
  // Only a TTL that names a lifetime gets recorded. `null` and negatives mean
  // "not specifying one", so they leave whatever the entry already inherited
  // rather than stamping a stored default that disagrees with its expiresAt.
  if (ttlIsSet(callOpts.ttl)) entry.ttl = callOpts.ttl;

  if (callOpts.headers !== undefined) {
    entry.headers = mergeHeaders3(entry.headers, undefined, callOpts.headers);
  }

  if (callOpts.retry !== undefined) {
    entry.retry = mergeRetryConfig3(entry.retry, undefined, callOpts.retry);
  }
}

function mergeHeaders(
  global?: Record<string, string>,
  perRequest?: Record<string, string>
): Record<string, string> {
  return { ...global, ...perRequest };
}

/**
 * 3-tier deep header merge: config → entry → call. Per-key, last-source-wins.
 * Pass `undefined` (or `null`) on the call layer to clear an inherited key
 * from the config or entry layers.
 */
function mergeHeaders3(
  fromConfig?: Record<string, string>,
  fromEntry?: Record<string, string>,
  fromCall?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...fromConfig, ...fromEntry };
  if (fromCall) {
    for (const [k, v] of Object.entries(fromCall)) {
      if (v === undefined || v === null) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
  }
  return merged;
}

/**
 * Fully-resolved fetch context: the result of merging per-call options on top
 * of per-entry stored request defaults on top of cache-level config.
 *
 * Shape mirrors the persistable bucket of {@link CacheRequestOptions} (see
 * `MediaCache.put` JSDoc for the contract). Used by the strategy engine on
 * every refetch / revalidation branch so a stored entry replays the same
 * fetch context that originally created it.
 */
export interface ResolvedFetchContext {
  strategy: CacheStrategy;
  priority: Priority;
  headers: Record<string, string>;
  credentials: RequestCredentials | undefined;
  /** Raw RetryConfig - pass to {@link resolveRetryOptions} for the final RetryOptions. */
  retry: import("./types.js").RetryConfig | undefined;
  ignoreServerHeaders: boolean;
  includeQueryString: boolean;
}

/**
 * Resolve the fetch context for a request via 3-tier per-field merge:
 *
 *   callOpts.<field>     (per-call - wins if set)
 *     ↓ fallback
 *   entry.<field>        (persisted on the entry - set by put() / past get())
 *     ↓ fallback
 *   cacheConfig.<field>  (cache-level default)
 *
 * Scalars use first-non-undefined-wins. Object-valued fields (`headers`,
 * `retry.perStatusCode`) deep-merge in the same order - per-key last-source-
 * wins, with `undefined` on the call layer clearing an inherited key.
 */
export function resolveFetchContext(
  callOpts: CacheRequestOptions,
  entry: CacheEntry | null,
  cacheConfig: MediaCacheConfig,
): ResolvedFetchContext {
  return {
    strategy:
      strategyTypeOf(callOpts.strategy) ??
      entry?.strategy ??
      strategyTypeOf(cacheConfig.strategy) ??
      "cache-first",
    priority: (callOpts.priority ?? entry?.priority ?? "normal") as Priority,
    headers: mergeHeaders3(cacheConfig.headers, entry?.headers, callOpts.headers),
    credentials:
      callOpts.credentials ?? entry?.credentials ?? cacheConfig.credentials,
    retry: mergeRetryConfig3(cacheConfig.retry, entry?.retry, callOpts.retry),
    ignoreServerHeaders:
      callOpts.ignoreServerHeaders ??
      entry?.ignoreServerHeaders ??
      cacheConfig.ignoreServerHeaders ??
      false,
    includeQueryString:
      callOpts.includeQueryString ??
      entry?.includeQueryString ??
      cacheConfig.includeQueryString ??
      true,
  };
}

const HTTP_RETRY_SCALAR_KEYS = [
  "enabled",
  "maxRetries",
  "backoff",
  "backoffDelayMs",
  "maxBackoffDelayMs",
  "backoffJitter",
] as const;

const TRANSPORT_RETRY_SCALAR_KEYS = [
  "enabled",
  "maxRetries",
  "waitForReconnect",
  "reconnectWaitMs",
  "backoff",
  "backoffDelayMs",
  "maxBackoffDelayMs",
  "backoffJitter",
] as const;

/**
 * 3-tier deep RetryConfig merge: config → entry → call - per-lane,
 * per-field. Scalars use first-non-undefined-wins from the call backwards;
 * the nested `http.perStatusCode` map deep-merges per-status entry-by-entry
 * in the same order.
 *
 * Returns `undefined` only when all three layers are absent - this preserves
 * the existing `resolveRetryOptions(undefined, undefined) → defaults`
 * fast-path on the consuming side.
 */
function mergeRetryConfig3(
  fromConfig?: import("./types.js").RetryConfig,
  fromEntry?: import("./types.js").RetryConfig,
  fromCall?: import("./types.js").RetryConfig,
): import("./types.js").RetryConfig | undefined {
  if (!fromConfig && !fromEntry && !fromCall) return undefined;

  const merged: import("./types.js").RetryConfig = {};

  // HTTP lane
  {
    const layers = [fromConfig?.http, fromEntry?.http, fromCall?.http];
    const lane: import("./types.js").HttpRetryConfig = {};
    let any = false;
    for (const k of HTTP_RETRY_SCALAR_KEYS) {
      for (let i = layers.length - 1; i >= 0; i--) {
        const layer = layers[i];
        if (layer && layer[k] !== undefined) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (lane as any)[k] = layer[k];
          any = true;
          break;
        }
      }
    }
    // perStatusCode - deep-merge config → entry → call.
    let psc: Record<number, import("./types.js").StatusCodeRetryConfig> | undefined;
    for (const layer of layers) {
      if (layer?.perStatusCode) {
        psc = { ...(psc ?? {}), ...layer.perStatusCode };
      }
    }
    if (psc) {
      lane.perStatusCode = psc;
      any = true;
    }
    if (any) merged.http = lane;
  }

  // Transport lane
  {
    const layers = [fromConfig?.transport, fromEntry?.transport, fromCall?.transport];
    const lane: import("./types.js").TransportRetryConfig = {};
    let any = false;
    for (const k of TRANSPORT_RETRY_SCALAR_KEYS) {
      for (let i = layers.length - 1; i >= 0; i--) {
        const layer = layers[i];
        if (layer && layer[k] !== undefined) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (lane as any)[k] = layer[k];
          any = true;
          break;
        }
      }
    }
    if (any) merged.transport = lane;
  }

  return merged;
}

interface TtlResult {
  ttl: number | null;
  swrSeconds?: number;
  stale?: boolean;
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
  // User-first: explicit TTL short-circuits - headers are never consulted
  if (ttlIsSet(options.ttl)) return { ttl: options.ttl };
  if (ttlIsSet(config.ttl)) return { ttl: config.ttl };

  // No TTL set - check if headers are ignored (Cache-Everything Mode)
  if (options.ignoreServerHeaders || config.ignoreServerHeaders) return { ttl: null };

  // Server-Driven Mode: parse Cache-Control / Expires. We deliberately only
  // derive *freshness* (max-age / stale-while-revalidate / no-cache
  // revalidation) - `no-store` is intentionally ignored. Fetching through
  // MediaCache is intent to cache; use the `network-only` strategy to opt out
  // of storage.
  const cacheControl = response.headers.get("Cache-Control");
  if (cacheControl) {
    const cc = cacheControl.toLowerCase();
    const swrSeconds = parseSwrSeconds(cc);

    if (cc.includes("immutable")) return { ttl: null };

    const needsRevalidation = cc.includes("no-cache") || cc.includes("must-revalidate");

    if (needsRevalidation) {
      const maxAgeMatch = cc.match(/max-age=(\d+)/);
      const ttl = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) : null;
      return { ttl, swrSeconds, stale: true };
    }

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
  cacheKey: string,
  url: string,
  size: number,
  latencyMs: number = 0,
): void {
  ctx.emitter.emit({
    type: "cacheHit",
    timestamp: Date.now(),
    cacheKey,
    url,
    size,
    latencyMs,
  });
  // Recency was bumped on the hit path (loss-tolerant) - coalesce the write-back
  // instead of rewriting the index on every read (design §9.6).
  ctx.metadata.schedulePersist();
}

/**
 * Commit a staged native download (`srcKey`, e.g. `<cacheKey>.part`) onto its final
 * `destKey`, replacing any existing payload. Prefers the adapter's atomic
 * `move` (native `rename(2)`); falls back to read + write + delete when the
 * adapter doesn't implement it (correct, but transits the JS heap).
 */
async function commitStaging(
  ctx: StrategyContext,
  srcKey: string,
  destKey: string,
): Promise<void> {
  if (typeof ctx.storage.move === "function") {
    await ctx.storage.move(srcKey, destKey);
    return;
  }
  const buf = await ctx.storage.read(srcKey);
  if (buf) await ctx.storage.write(destKey, buf);
  await safeDelete(ctx, srcKey);
}

/** Best-effort delete used to clean up a partial/error file from the native
 *  download path before retrying or throwing. Never throws. */
async function safeDelete(ctx: StrategyContext, cacheKey: string): Promise<void> {
  try {
    await ctx.storage.delete(cacheKey);
  } catch (err) {
    // Usually there was nothing to delete. When there was, a partial file stays
    // on disk, counted against the budget but never served.
    ctx.log.debug("storage.delete_failed", {
      reason: "partial-cleanup",
      cacheKey: cacheKey,
      error: asError(err),
    });
  }
}

function emitMiss(ctx: StrategyContext, cacheKey: string, url: string): void {
  ctx.emitter.emit({
    type: "cacheMiss",
    timestamp: Date.now(),
    cacheKey,
    url,
  });
}

/**
 * Decide whether a non-2xx HTTP status should be thrown to the retry loop.
 * Mirrors `retry.ts`'s own `isRetryableStatus` so the *gate* (this function,
 * which decides whether to throw at all) and the *loop* (which decides whether
 * to retry the thrown error) agree on per-status policy:
 *   - 408 / 429 / 5xx        → retryable by default
 *   - other 4xx (incl. 403)  → not retryable by default
 *   - `perStatusCode[code].retry` overrides either way
 *
 * Passing `retry == null` (retries disabled) falls back to the built-in
 * defaults - a disabled retry budget still shouldn't change which statuses are
 * considered transient.
 */
function isRetryableStatus(status: number, retry?: RetryOptions | null): boolean {
  const perStatus = retry?.http.perStatusCode?.[status];
  if (perStatus?.retry !== undefined) return perStatus.retry;
  return status === 408 || status === 429 || status >= 500;
}
