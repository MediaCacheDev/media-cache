import type {
  Fetcher,
  ByteRange,
  SignedUrlResolver,
  StrategyOption,
  TransportTimeouts,
} from "../types.js";
import type { CacheEventEmitter } from "../event-emitter.js";
import { streamingBehaviourOfOption, streamingFlags } from "../strategy.js";
import { RangeMap } from "../range-map.js";
import { MemoryRangeStore, streamsIntoMemory, type SessionRangeStore } from "./memory-range-store.js";
import { fetchRange, probeRangeSupport, RangeHttpError } from "../range-fetch.js";
import type { RangeFetchResult } from "../range-fetch.js";
import { asError } from "../errors.js";
import { createRetryLog, silentLog, type Log } from "../logging/index.js";
import { withRetry } from "../retry.js";
import type { RetryOptions } from "../retry.js";
import { isSignedUrlExpired, normalizeResolverResult } from "../signed-url.js";
import {
  detectLayout,
  parseMoov,
  moovHasMvex,
  findNearestKeyframe,
  computeSeekRange,
} from "./mp4-parser.js";
import type { Mp4TrackInfo, Mp4Layout } from "./mp4-parser.js";

export interface StreamingCacheConfig {
  /**
   * Where this session reports. Callers pass the owning cache's log so session
   * records carry its `cacheId` and obey its level; silent when omitted.
   */
  log?: Log;
  prefetchWindowMs?: number;
  probeSize?: number;
  /** Extra headers to send with every range/probe request (e.g. Authorization). */
  headers?: Record<string, string>;
  /** Credentials mode for range/probe requests (e.g. "include" for cookies). */
  credentials?: RequestCredentials;
  /** Called when a streaming session is created or when totalSize is discovered.
   *  Allows the caller to register the entry in a metadata store. */
  onMetadataUpdate?: (cacheKey: string, url: string, totalSize: number | null) => void;
  /** Called when a chunk of data has been written to the range store.
   *  Allows the caller to keep an in-memory copy for low-latency reads. */
  onChunkReceived?: (offset: number, data: ArrayBuffer) => void;
  /** Called after a byte range has been written to the range store.
   *  Used to register chunk metadata entries for eviction tracking. */
  onRangeWritten?: (parentCacheKey: string, fromBytes: number, toBytes: number) => void;
  /**
   * Cache strategy. When its streaming behaviour is "cache-only", network
   * fetches for missing ranges are skipped (offline mode). Under
   * "network-only" the session neither reads nor writes `rangeStore`: it
   * holds what it fetches in a {@link MemoryRangeStore} (the one passed, if
   * `rangeStore` already is one) and never calls `onMetadataUpdate` or
   * `onRangeWritten`. Pass a custom strategy as its instance: there is no
   * registry here to resolve its type.
   */
  strategy?: StrategyOption;
  /**
   * Resolve the real fetch URL for this key (signed/URL-less streams). When set,
   * the `url` argument is treated as a logical identifier only - every network
   * fetch goes to the resolved URL instead. Resolved **once** and cached (in the
   * RangeStore manifest, so a controlling SW can reuse it), re-resolving only on
   * expiry or a `401`/`403`.
   */
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * How `resolveSignedUrl` was supplied - persisted alongside the resolved URL
   * so a controlling SW can route a refresh to the matching resolver tier.
   * `"item"` = per-call `cache.stream({ resolveSignedUrl })`; `"cache"` =
   * `MediaCacheConfig.resolveSignedUrl`.
   */
  resolverScope?: "item" | "cache";
  /**
   * Resolved retry policy applied to **every** network fetch (probe, eager
   * moov, range gaps, and the non-range full-file fallback). Mirrors the
   * `get()` pipeline (`resolveRetryOptions(options.retry, config.retry)`) so a
   * streamed video honors the same per-request/cache-level `retry` config.
   * When omitted, each fetch runs as a single attempt.
   */
  retryOptions?: RetryOptions;
  /** Per-request transport timeouts for every fetch; unset fields inherit the cache config. */
  timeouts?: TransportTimeouts;
  /**
   * External abort signal (e.g. `cache.stream({ signal })`). Aborting it
   * cancels in-flight fetches and any retry/backoff waits, on top of the
   * session's own {@link StreamingSession.abort}.
   */
  signal?: AbortSignal;
}

export interface StreamingSession {
  /** The cache key for this resource. */
  cacheKey: string;
  /** Total file size (once known). */
  totalSize: number | null;
  /** Whether the server supports range requests. */
  supportsRanges: boolean;
  /** MP4 layout info (once probed). */
  layout: Mp4Layout | null;
  /** Track info extracted from moov (once parsed). */
  tracks: Mp4TrackInfo[];
  /** Whether moov is at the start (fast-start). */
  fastStart: boolean;
  /**
   * Whether the MP4 is already fragmented (fMP4 - `moov` contains `mvex`,
   * media is `moof+mdat` pairs). Known only after the moov is parsed; `false`
   * until then and for non-MP4 containers. Fragmented files are fed to MSE as
   * a sequential passthrough (no transmuxing).
   */
  fragmented: boolean;
  /** Get current buffered ranges. */
  getBufferedRanges(): Promise<ByteRange[]>;
  /** Get buffered percentage. */
  getBufferedPercent(): Promise<number>;
  /** Request bytes for a time position (keyframe-aligned if possible). */
  requestForTime(timeMs: number, prefetchMs?: number): Promise<void>;
  /** Request a specific byte range. */
  requestRange(fromBytes: number, toBytes: number): Promise<void>;
  /** Check if a byte range is fully cached. */
  hasRange(fromBytes: number, toBytes: number): Promise<boolean>;
  /** Read cached bytes. */
  readRange(fromBytes: number, toBytes: number): Promise<ArrayBuffer | null>;
  /** Whether the full file is cached. */
  isComplete(): Promise<boolean>;
  /** Estimate byte offset for a given time in ms (returns null if unknown). */
  getByteOffsetForTime(timeMs: number): Promise<number | null>;
  /**
   * Ensure the moov atom is fetched and parsed (populates `tracks`).
   * No-op if already parsed or if moov is not located.
   */
  ensureMoov(): Promise<void>;
  /** Stop all in-flight fetches. */
  abort(): void;
}

/**
 * Create a streaming cache session for a single media resource.
 * Handles range probing, moov detection, keyframe-aligned fetching.
 */
export function createStreamingSession(
  cacheKey: string,
  url: string,
  store: SessionRangeStore,
  fetcher: Fetcher,
  emitter: CacheEventEmitter,
  config: StreamingCacheConfig = {}
): StreamingSession {
  const {
    log = silentLog,
    prefetchWindowMs = 10_000,
    probeSize = 32 * 1024,
    headers: configHeaders,
    credentials: configCredentials,
    onChunkReceived,
    strategy,
    resolveSignedUrl,
    resolverScope,
    retryOptions,
    timeouts,
    signal: externalSignal,
  } = config;
  const fetchOpts = { headers: configHeaders, credentials: configCredentials, timeouts };
  const cacheOnly = !streamingFlags(streamingBehaviourOfOption(strategy)).network;
  const inMemory = streamsIntoMemory(strategy);
  const rangeStore: SessionRangeStore =
    inMemory && !(store instanceof MemoryRangeStore) ? new MemoryRangeStore() : store;
  const onMetadataUpdate = inMemory ? undefined : config.onMetadataUpdate;
  const onRangeWritten = inMemory ? undefined : config.onRangeWritten;

  // ── Signed-URL resolution (resolve-once-and-cache) ──
  // When a resolver is configured the logical `url` is never fetched directly;
  // we resolve the real (signed) URL once, persist it to the manifest (so a
  // controlling SW can reuse it), and re-resolve only on expiry/403.
  let signedUrl: string | null = null;
  let signedExpiresAt: number | null = null;
  let signedLoaded = false;

  async function resolveFetchUrl(forceRefresh = false): Promise<string> {
    if (!resolveSignedUrl) return url;
    if (!signedLoaded) {
      try {
        const meta = await rangeStore.getMeta(cacheKey);
        signedUrl = meta.signedUrl ?? null;
        signedExpiresAt = meta.signedUrlExpiresAt ?? null;
      } catch {
        /* manifest not yet written - resolve fresh below */
      }
      signedLoaded = true;
    }
    if (!forceRefresh && signedUrl && !isSignedUrlExpired(signedExpiresAt)) {
      return signedUrl;
    }
    const resolved = normalizeResolverResult(await resolveSignedUrl(cacheKey));
    signedUrl = resolved.url;
    signedExpiresAt = resolved.expiresAt ?? null;
    await rangeStore.setMeta(cacheKey, {
      signedUrl: resolved.url,
      signedUrlExpiresAt: resolved.expiresAt,
      resolverScope,
    });
    return signedUrl;
  }

  /**
   * {@link fetchRange} against the resolved fetch URL. On a `401`/`403` with a
   * resolver configured, re-resolve once and retry (the signature likely
   * expired between resolve and fetch). Single network attempt - transient
   * retry/backoff is layered on by {@link fetchRangeResolved}.
   */
  async function fetchRangeOnce(
    fromBytes: number,
    toBytes: number,
    reresolve: { used: boolean },
  ): Promise<RangeFetchResult> {
    const fetchUrl = await resolveFetchUrl();
    try {
      return await fetchRange(fetchUrl, fromBytes, toBytes, fetcher, {
        signal: controller.signal,
        ...fetchOpts,
      });
    } catch (err) {
      if (
        resolveSignedUrl &&
        !reresolve.used &&
        err instanceof RangeHttpError &&
        (err.status === 403 || err.status === 401)
      ) {
        reresolve.used = true;
        const fresh = await resolveFetchUrl(true);
        return fetchRange(fresh, fromBytes, toBytes, fetcher, {
          signal: controller.signal,
          ...fetchOpts,
        });
      }
      throw err;
    }
  }

  /**
   * {@link fetchRangeOnce} wrapped in the configured retry policy - retries
   * transient HTTP (5xx/429/408, per `retryOptions`) and transport/reconnect
   * failures with backoff, aborting on `controller.signal`.
   *
   * The `401`/`403` signed-URL re-resolve is **single-shot per logical range
   * request**: the `reresolve` flag is shared across retry attempts, so the
   * signature is minted fresh at most once and every subsequent attempt reuses
   * that fresh URL. A signature that *still* 403s after re-resolution is then a
   * "real" status - not retried by default, retried only when the app opts in
   * via `perStatusCode[403]` (matching `cache.get()`).
   */
  async function fetchRangeResolved(
    fromBytes: number,
    toBytes: number,
  ): Promise<RangeFetchResult> {
    const reresolve = { used: false };
    if (!retryOptions) return fetchRangeOnce(fromBytes, toBytes, reresolve);
    return withRetry(
      () => fetchRangeOnce(fromBytes, toBytes, reresolve),
      retryOptions,
      controller.signal,
      {
        onEvent: createRetryLog(log, {
          cacheKey: cacheKey,
          url,
          maxAttempts: retryOptions.http.maxRetries,
          extra: { fromBytes: fromBytes, rangeLength: toBytes - fromBytes + 1 },
        }).onEvent,
      },
    );
  }

  // Register the entry immediately (totalSize unknown at this point)
  onMetadataUpdate?.(cacheKey, url, null);

  let totalSize: number | null = null;
  let supportsRanges = false;
  let layout: Mp4Layout | null = null;
  let tracks: Mp4TrackInfo[] = [];
  let fastStart = true;
  let fragmented = false;
  let probed = false;
  let announced = false;
  let moovParsed = false;
  let controller = new AbortController();

  // Bridge an external abort (e.g. `cache.stream({ signal })`) into the
  // session's internal controller so it cancels in-flight fetches and any
  // retry/backoff sleeps. Unlike `abort()`, this does not re-arm a fresh
  // controller - an external cancel is terminal for the session.
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  /**
   * Parse a fetched/cached `moov` atom into `tracks` and record whether the
   * file is a fragmented MP4 (so the MSE feed can choose passthrough vs
   * transmux). Single source of truth for the three moov-read sites below.
   */
  function applyMoov(moovData: ArrayBuffer, moovOffset: number): void {
    tracks = parseMoov(moovData, moovOffset);
    fragmented = moovHasMvex(moovData);
    moovParsed = true;
  }

  /**
   * Warm-fromBytes: hydrate probe state from the persisted range manifest instead
   * of the network. Succeeds when a previous session already recorded
   * `totalSize` and cached the probe window - the common warm-replay and
   * offline-replay case, which must not emit any request.
   */
  async function probeFromCache(): Promise<boolean> {
    try {
      const meta = await rangeStore.getMeta(cacheKey);
      if (!meta.totalSize) return false;
      const headEnd = Math.min(probeSize, meta.totalSize);
      const map = await rangeStore.getRangeMap(cacheKey);
      if (!map.contains(0, headEnd)) return false;
      const headData = await rangeStore.readRange(cacheKey, 0, headEnd);
      if (!headData) return false;

      totalSize = meta.totalSize;
      // The entry was written through the ranged pipeline; assume ranges. (If
      // the origin actually lacked Range support the file was stored whole, so
      // no gap fetch ever fires and the flag is moot.)
      supportsRanges = true;
      layout = detectLayout(headData);
      fastStart = layout.moovFirst;
      // Same moov-position inference as the network probe (moov-last files).
      if (!layout.moov && layout.mdat) {
        const mdatEnd = layout.mdat.offset + layout.mdat.size;
        if (mdatEnd > headData.byteLength && mdatEnd < totalSize) {
          layout = {
            ...layout,
            moov: { type: "moov", offset: mdatEnd, size: totalSize - mdatEnd, headerSize: 8 },
            moovFirst: false,
          };
          fastStart = false;
        }
      }
      probed = true;
      onMetadataUpdate?.(cacheKey, url, totalSize);
      log.debug("video.probe_resolved", {
        cacheKey: cacheKey,
        url,
        reason: "cache",
        ...(totalSize == null ? {} : { totalBytes: totalSize }),
      });
      return true;
    } catch (err) {
      // A stored sidecar that won't read is not fatal - we fall through to the
      // network probe - but it means we are paying for a round-trip we had
      // already avoided once, which is worth knowing about.
      log.warn("storage.read_failed", {
        cacheKey: cacheKey,
        reason: "probe-sidecar-unreadable",
        error: asError(err),
      });
      return false;
    }
  }

  async function storedCoverage(): Promise<{
    cachedBytes: number;
    knownSize: number | null;
    complete: boolean;
  }> {
    try {
      const meta = await rangeStore.getMeta(cacheKey);
      const knownSize = meta.totalSize ?? null;
      const cachedBytes = (await rangeStore.getRangeMap(cacheKey)).getTotalBytes();
      // The store's own notion of complete, rather than comparing byte totals
      // here - range ends are exclusive and a hand-rolled comparison gets the
      // boundary wrong by one, which silently turns a hit into a miss.
      const complete =
        knownSize != null && (await rangeStore.isComplete(cacheKey, knownSize));
      return { cachedBytes, knownSize, complete };
    } catch {
      // No manifest yet, which is simply a cold key - and a cold key is a miss.
      return { cachedBytes: 0, knownSize: null, complete: false };
    }
  }

  /**
   * The once-per-session half of the cache-level accounting.
   *
   * A streaming session is one request for one media item, so it emits one
   * `mediaRequested` and exactly one `cacheHit` or `cacheMiss` - which keeps
   * `totalRequests` and `hitRate` meaning the same thing they mean for an
   * image. Downloads are counted separately, per logical fetch, by
   * {@link fetchRangeTracked} and {@link fetchGapsAggregated}, so bytes stay
   * accurate without a single video contributing fifty "requests" and swamping
   * the hit rate.
   *
   * Partial coverage is a **miss**: the session still has to reach the
   * network. The bytes already on disk ride along on the event so they are
   * credited to `totalBytesServedFromCache` anyway - a half-watched video
   * genuinely did save that bandwidth.
   */
  async function announceRequest(): Promise<void> {
    if (announced) return;
    announced = true;
    const startedAt = Date.now();
    emitter.emit({ type: "mediaRequested", timestamp: startedAt, cacheKey, url });

    // A network-only session reads no cache, so whatever another session on
    // its memory store already fetched saved this request nothing.
    const { cachedBytes, knownSize, complete } = inMemory
      ? { cachedBytes: 0, knownSize: null, complete: false }
      : await storedCoverage();

    if (complete && knownSize != null) {
      emitter.emit({
        type: "cacheHit",
        timestamp: Date.now(),
        cacheKey,
        url,
        size: knownSize,
        latencyMs: Date.now() - startedAt,
      });
    } else {
      emitter.emit({
        type: "cacheMiss",
        timestamp: Date.now(),
        cacheKey,
        url,
        bytesFromCache: cachedBytes,
      });
    }
  }

  /**
   * {@link fetchRangeResolved} plus the cache-level download lifecycle, for a
   * fetch that *is* one logical operation on its own: the probe, or a moov
   * fetch. A window fill is not one of these - see
   * {@link fetchGapsAggregated}.
   */
  async function fetchRangeTracked(
    fromBytes: number,
    toBytes: number,
  ): Promise<RangeFetchResult> {
    const startedAt = Date.now();
    emitter.emit({ type: "downloadStarted", timestamp: startedAt, cacheKey, url });
    try {
      const result = await fetchRangeResolved(fromBytes, toBytes);
      emitter.emit({
        type: "downloadCompleted",
        timestamp: Date.now(),
        cacheKey,
        url,
        size: result.data.byteLength,
        latencyMs: Date.now() - startedAt,
      });
      return result;
    } catch (err) {
      emitter.emit({ type: "downloadFailed", timestamp: Date.now(), cacheKey, url });
      throw err;
    }
  }

  /**
   * One window fill = one download, however many gaps it turns out to span.
   *
   * `requestRange` is asked for a window, and how that window happens to be
   * fragmented is an artefact of what was cached before - not something a
   * consumer should see. The C++ core already reports it that way:
   * `downloadMissing` fans out to one sub-request per gap internally, sums the
   * bytes, and calls back once. Emitting a pair per gap here meant the same
   * playback produced N downloads on web and 1 on native, so
   * `completedDownloads` could not be compared across cores - and it matched
   * neither core's own `get()` path, which emits one pair per call no matter
   * how many gaps it fills.
   *
   * It is also the cheaper shape where it counts. `state-store.ts` subscribes
   * to these unconditionally (`ALWAYS_ON_EVENTS`), and on RN/Capacitor each one
   * crosses the bridge, so a fragmented video was paying per gap for both.
   *
   * Bytes are summed, so `totalBytesDownloaded` is unchanged by the regrouping.
   */
  async function fetchGapsAggregated(
    gaps: ReadonlyArray<{ fromBytes: number; toBytes: number }>,
    onGap: (result: RangeFetchResult) => Promise<void>,
  ): Promise<void> {
    if (gaps.length === 0) return;
    const startedAt = Date.now();
    emitter.emit({ type: "downloadStarted", timestamp: startedAt, cacheKey, url });
    let bytes = 0;
    // Latency is the mean over the gaps, not the span of the fill. The fill is
    // one download by design, but its gaps are separate requests, so the span
    // would make `avgNetworkLatencyMs` grow with how fragmented the file
    // happened to be - on native the same mistake read 135 ms for a 30 ms
    // request. `get()` reports one request's latency, and so should this.
    let latencySum = 0;
    let latencySamples = 0;
    try {
      for (const gap of gaps) {
        if (controller.signal.aborted) {
          // A `downloadStarted` with no terminal event leaves the reactive
          // store showing this key as "downloading" for good - it keys status
          // off exactly these events, and nothing else will arrive to correct
          // it. Per-gap tracking hid this by completing each pair before the
          // abort check.
          emitter.emit({ type: "downloadCancelled", timestamp: Date.now(), cacheKey, url });
          return;
        }
        const gapStartedAt = Date.now();
        const result = await fetchRangeResolved(gap.fromBytes, gap.toBytes);
        latencySum += Date.now() - gapStartedAt;
        latencySamples++;
        bytes += result.data.byteLength;
        await onGap(result);
      }
    } catch (err) {
      emitter.emit({ type: "downloadFailed", timestamp: Date.now(), cacheKey, url });
      throw err;
    }
    emitter.emit({
      type: "downloadCompleted",
      timestamp: Date.now(),
      cacheKey,
      url,
      size: bytes,
      // Falls back to the span only when no gap reported, so the sample is
      // never a silent 0 that counts toward the average while adding nothing.
      latencyMs:
        latencySamples > 0 ? latencySum / latencySamples : Date.now() - startedAt,
    });
  }

  async function probe(): Promise<void> {
    if (probed) return;
    await announceRequest();

    if (cacheOnly) {
      probed = true;
      log.debug("video.probe_resolved", { cacheKey: cacheKey, url, reason: "cache-only" });
      return;
    }

    if (await probeFromCache()) return;

    // Try HEAD first for a quick check (against the resolved/signed URL).
    const probeUrl = await resolveFetchUrl();
    const headResult = await probeRangeSupport(probeUrl, fetcher, controller.signal, { ...fetchOpts, log });
    totalSize = headResult.totalSize;
    supportsRanges = headResult.supportsRanges;

    // Always fetch the first chunk - this is the definitive range-support test.
    // Many servers/proxies support Range but don't advertise it via HEAD.
    const toBytes = supportsRanges && totalSize
      ? Math.min(probeSize, totalSize)
      : probeSize;

    const probeResult = await fetchRangeTracked(0, toBytes);

    supportsRanges = probeResult.supportsRanges;
    if (probeResult.totalSize) {
      totalSize = probeResult.totalSize;
    }

    await rangeStore.writeRange(cacheKey, 0, probeResult.data);
    onChunkReceived?.(0, probeResult.data);
    onRangeWritten?.(cacheKey, 0, probeResult.data.byteLength);

    // Persist totalSize + contentType into the range manifest so a controlling
    // SW can serve correct headers and skip its own `discoverTotalSize` probe
    // (the manifest is the cross-thread source of truth - see sw/handler.ts).
    if (totalSize != null || probeResult.contentType) {
      await rangeStore.setMeta(cacheKey, {
        totalSize: totalSize ?? undefined,
        contentType: probeResult.contentType ?? undefined,
      });
    }

    if (supportsRanges && totalSize) {
      layout = detectLayout(probeResult.data);
      fastStart = layout.moovFirst;

      // For non-faststart files the probe window only sees ftyp + mdat header.
      // Infer moov position from the mdat box size when it extends beyond the
      // probe data (confirming the size was read from the real box header).
      if (!layout.moov && layout.mdat && totalSize) {
        const mdatEnd = layout.mdat.offset + layout.mdat.size;
        if (mdatEnd > probeResult.data.byteLength && mdatEnd < totalSize) {
          layout = {
            ...layout,
            moov: {
              type: "moov",
              offset: mdatEnd,
              size: totalSize - mdatEnd,
              headerSize: 8,
            },
            moovFirst: false,
          };
          fastStart = false;
          log.debug("video.moov_resolved", {
            cacheKey: cacheKey,
            reason: "inferred",
            fromBytes: mdatEnd,
            bytes: totalSize - mdatEnd,
          });
        }
      }

      // For non-faststart, fetch moov eagerly so MSE can build its init
      // segment without waiting for the sequential download to reach it.
      if (!fastStart && layout.moov && supportsRanges && !moovParsed) {
        const moovBox = layout.moov;
        try {
          const moovResult = await fetchRangeTracked(
            moovBox.offset, moovBox.offset + moovBox.size,
          );
          await rangeStore.writeRange(cacheKey, moovBox.offset, moovResult.data);
          onChunkReceived?.(moovBox.offset, moovResult.data);
          onRangeWritten?.(cacheKey, moovBox.offset, moovBox.offset + moovResult.data.byteLength);
          applyMoov(moovResult.data, moovBox.offset);
          log.debug("video.moov_resolved", {
            cacheKey: cacheKey,
            reason: "fetched",
            fromBytes: moovBox.offset,
            bytes: moovResult.data.byteLength,
          });
        } catch (err) {
          log.warn("video.moov_failed", {
            cacheKey: cacheKey,
            reason: "eager-fetch",
            error: asError(err),
            message: "will be fetched again when playback needs it, at the cost of a stall",
          });
        }
      }
    }

    probed = true;

    // The common path had no record at all: whether ranges are supported and how
    // big the asset is decide every download decision that follows.
    log.debug("video.probe_resolved", {
      cacheKey: cacheKey,
      url,
      reason: supportsRanges ? "network" : "network-no-ranges",
      ...(totalSize == null ? {} : { totalBytes: totalSize }),
    });

    if (totalSize != null) {
      onMetadataUpdate?.(cacheKey, url, totalSize);
    }
  }

  async function ensureMoov(): Promise<void> {
    if (moovParsed || !layout?.moov) return;
    if (!supportsRanges) return;

    const moovBox = layout.moov;
    const moovStart = moovBox.offset;
    const moovEnd = moovBox.offset + moovBox.size;

    const rangeMap = await rangeStore.getRangeMap(cacheKey);
    if (!rangeMap.contains(moovStart, moovEnd)) {
      // Tracked like every other fetch: this is the moov-last path (a
      // non-faststart file, or an eager moov fetch that failed during probe),
      // and the moov can be megabytes. Untracked, those bytes never reached
      // `totalBytesDownloaded` - so the videos that cost the most to start
      // were the ones metrics under-reported.
      const moovResult = await fetchRangeTracked(moovStart, moovEnd);

      await rangeStore.writeRange(cacheKey, moovBox.offset, moovResult.data);
      onChunkReceived?.(moovBox.offset, moovResult.data);
      onRangeWritten?.(cacheKey, moovBox.offset, moovBox.offset + moovResult.data.byteLength);

      // Use the data we already have in hand - no storage round-trip
      applyMoov(moovResult.data, moovStart);
      return;
    }

    // Moov was already cached (e.g. sequential download reached it);
    // readRange will hit the tee buffer if available.
    const moovData = await rangeStore.readRange(cacheKey, moovStart, moovEnd);
    if (moovData) {
      applyMoov(moovData, moovStart);
    }
  }

  async function requestForTime(timeMs: number, prefetchMs?: number): Promise<void> {
    await probe();
    if (!supportsRanges || !totalSize) return;

    await ensureMoov();

    const windowMs = prefetchMs ?? prefetchWindowMs;

    // If we have keyframe info, do keyframe-aligned fetch
    const videoTrack = tracks.find((t) => t.keyframes.length > 0);
    if (videoTrack) {
      const range = computeSeekRange(
        timeMs, windowMs, videoTrack.keyframes, totalSize
      );
      if (range) {
        await requestRange(range.fromBytes, range.toBytes);
        return;
      }
    }

    // Fallback: byte-offset estimation based on time position
    if (totalSize) {
      const durationMs = getDurationMs();
      if (durationMs > 0) {
        const bytesPerMs = totalSize / durationMs;
        const fromBytes = Math.floor(timeMs * bytesPerMs);
        const toBytes = Math.min(
          Math.ceil((timeMs + windowMs) * bytesPerMs),
          totalSize
        );
        await requestRange(fromBytes, toBytes);
      }
    }
  }

  let fullFetchAttempted = false;

  async function requestRange(fromBytes: number, toBytes: number): Promise<void> {
    await probe();

    if (cacheOnly) {
      const missing = await rangeStore.getMissing(cacheKey, fromBytes, toBytes);
      if (missing.length > 0) {
        log.warn("video.gap_served", {
          cacheKey: cacheKey,
          count: missing.length,
          fromBytes: fromBytes,
          rangeLength: toBytes - fromBytes + 1,
          message: "cache-only read answered with holes; the player may stall",
        });
      }
      return;
    }

    if (!supportsRanges) {
      // probe() already fetched the full file (server returned 200 instead of 206)
      // so data should be in the range store. Only re-fetch if truly missing.
      const missing = await rangeStore.getMissing(cacheKey, fromBytes, toBytes);
      if (missing.length === 0) return;

      if (fullFetchAttempted) {
        throw new Error(`[MediaCache] Server at "${url}" does not support range requests and full fetch already attempted`);
      }
      fullFetchAttempted = true;
      const fullFetch = async (fetchUrl: string): Promise<Response> =>
        fetcher(fetchUrl, {
          headers: { ...configHeaders, "X-MediaCache-MSE": "1" },
          signal: controller.signal,
          credentials: configCredentials,
          timeouts,
        });
      // One attempt: resolve URL, re-resolve once on 401/403, throw a
      // status-carrying error on any other non-2xx so the retry policy can
      // classify it (5xx/429/408 retry; 4xx fail fast). The re-resolve is
      // single-shot across retries (`fullReresolve`) so a persistent 403 reuses
      // the freshly-signed URL and obeys `perStatusCode` rather than minting a
      // new signature on every attempt.
      const fullReresolve = { used: false };
      const doFullFetch = async (): Promise<Response> => {
        let response = await fullFetch(await resolveFetchUrl());
        if (
          (response.status === 403 || response.status === 401) &&
          resolveSignedUrl &&
          !fullReresolve.used
        ) {
          fullReresolve.used = true;
          response = await fullFetch(await resolveFetchUrl(true));
        }
        if (!response.ok) {
          throw new RangeHttpError(
            response.status,
            url,
            `[MediaCache] Full fetch failed: HTTP ${response.status} for "${url}"`,
          );
        }
        return response;
      };
      // The no-Range fallback pulls the whole file, which is still one
      // download and must show up as one - otherwise a server without Range
      // support looks, to metrics, like a video that cost nothing.
      const fullStartedAt = Date.now();
      emitter.emit({ type: "downloadStarted", timestamp: fullStartedAt, cacheKey, url });
      let response: Response;
      let data: ArrayBuffer;
      try {
        response = retryOptions
          ? await withRetry(doFullFetch, retryOptions, controller.signal)
          : await doFullFetch();
        data = await response.arrayBuffer();
      } catch (err) {
        emitter.emit({ type: "downloadFailed", timestamp: Date.now(), cacheKey, url });
        throw err;
      }
      emitter.emit({
        type: "downloadCompleted",
        timestamp: Date.now(),
        cacheKey,
        url,
        size: data.byteLength,
        latencyMs: Date.now() - fullStartedAt,
      });
      totalSize = data.byteLength;
      await rangeStore.writeRange(cacheKey, 0, data);
      onChunkReceived?.(0, data);
      onRangeWritten?.(cacheKey, 0, data.byteLength);
      onMetadataUpdate?.(cacheKey, url, totalSize);
      return;
    }

    const missing = await rangeStore.getMissing(cacheKey, fromBytes, toBytes);
    if (missing.length === 0) return;

    // Each gap fetch already retries internally per `retryOptions` (transient
    // HTTP + transport/reconnect). A gap that still fails after its retry
    // budget throws and propagates - the caller decides how to surface it.
    await fetchGapsAggregated(missing, async (result) => {
      await rangeStore.writeRange(cacheKey, result.fromBytes, result.data);
      onChunkReceived?.(result.fromBytes, result.data);
      onRangeWritten?.(cacheKey, result.fromBytes, result.fromBytes + result.data.byteLength);
    });
  }

  async function getBufferedRanges(): Promise<ByteRange[]> {
    const map = await rangeStore.getRangeMap(cacheKey);
    return map.getAll();
  }

  async function getBufferedPercent(): Promise<number> {
    if (!totalSize || totalSize <= 0) return 0;
    const map = await rangeStore.getRangeMap(cacheKey);
    return map.getPercent(totalSize);
  }

  async function hasRange(fromBytes: number, toBytes: number): Promise<boolean> {
    const map = await rangeStore.getRangeMap(cacheKey);
    return map.contains(fromBytes, toBytes);
  }

  async function readRange(fromBytes: number, toBytes: number): Promise<ArrayBuffer | null> {
    return rangeStore.readRange(cacheKey, fromBytes, toBytes);
  }

  async function isComplete(): Promise<boolean> {
    if (!totalSize) return false;
    return rangeStore.isComplete(cacheKey, totalSize);
  }

  async function getByteOffsetForTime(timeMs: number): Promise<number | null> {
    if (!probed) await probe();
    if (!totalSize) return null;
    await ensureMoov();

    const videoTrack = tracks.find((t) => t.keyframes.length > 0);
    if (videoTrack) {
      const kf = findNearestKeyframe(timeMs, videoTrack.keyframes);
      if (kf) return kf.byteOffset;
    }

    const durationMs = getDurationMs();
    if (durationMs > 0 && totalSize > 0) {
      return Math.floor((timeMs / durationMs) * totalSize);
    }

    return null;
  }

  function getDurationMs(): number {
    for (const track of tracks) {
      if (track.duration > 0 && track.timescale > 0) {
        return Math.round((track.duration / track.timescale) * 1000);
      }
    }
    return 0;
  }

  function abort(): void {
    controller.abort();
    controller = new AbortController();
  }

  return {
    cacheKey,
    get totalSize() { return totalSize; },
    get supportsRanges() { return supportsRanges; },
    get layout() { return layout; },
    get tracks() { return tracks; },
    get fastStart() { return fastStart; },
    get fragmented() { return fragmented; },
    getBufferedRanges,
    getBufferedPercent,
    requestForTime,
    requestRange,
    hasRange,
    readRange,
    isComplete,
    getByteOffsetForTime,
    ensureMoov,
    abort,
  };
}
