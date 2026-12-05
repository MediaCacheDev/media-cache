import type {
  Fetcher,
  ByteRange,
  SignedUrlResolver,
  RetryConfig,
  StrategyOption,
  TransportTimeouts,
} from "../types.js";
import { resolveMaxInMemoryBodyBytes, resolveStrategyThrough } from "../strategy.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { RangeStore } from "../range-store.js";
import { physicalStorageMode, resolveVideoShape } from "../video-shape.js";
import { resolveRetryOptions } from "../retry.js";
import { TeeBuffer, computeTeeCapacity } from "../tee-buffer.js";
import { createStreamingSession } from "./streaming-cache.js";
import type { StreamingSession, StreamingCacheConfig } from "./streaming-cache.js";
import { MemoryRangeStore, streamsIntoMemory } from "./memory-range-store.js";
import type { Mp4TrackInfo } from "./mp4-parser.js";
import {
  buildSampleTable,
  planFragments,
  buildFmp4Init,
  buildFmp4Segment,
} from "./mp4-transmuxer.js";
import type { SampleInfo, FragmentPlan } from "./mp4-transmuxer.js";
import { asError } from "../errors.js";
import { logOf } from "../logging/index.js";
import type { MediaCache } from "../media-cache.js";

export type VideoSessionPhase = "idle" | "prefetching" | "streaming" | "paused" | "complete";

export interface VideoSessionConfig {
  /**
   * MediaCache instance. The video session uses the cache's storage, fetcher,
   * and default strategy - ensuring the video belongs to the cache and obeys
   * its rules (eviction, metrics, etc.).
   */
  cache: MediaCache;
  /** Override the cache's fetcher for this session. */
  fetcher?: Fetcher;
  /** Extra headers for video range requests (e.g. Authorization). Falls back to cache config. */
  headers?: Record<string, string>;
  /** Credentials mode for video requests. Falls back to cache config. */
  credentials?: RequestCredentials;
  mimeType: string;
  cacheKey?: string;
  chunkSize?: number;
  feedInterval?: number;
  /**
   * Emit-side coalescing cadence (ms) for `cacheProgress` on the stream handle.
   * Default **100 ms** - the shared cross-core progress cadence (matches the
   * native C++ core's `progressIntervalMs`).
   */
  cacheInterval?: number;
  /**
   * Subscription-driven producer cadence hook (design §10). Returns the finest
   * `everyMs` requested across live `cacheProgress` subscribers of the owning
   * stream handle, or `0` when none asked. `emitCacheProgress` uses it to skip
   * the per-tick `getBufferedRanges()` / emit work when the resolved cadence is
   * coarser than the elapsed time - genuine source-side coalescing rather than
   * consumer-side filtering. Omitted ⇒ emit on every tick (historical default).
   */
  getCacheProgressGateMs?: () => number;
  /** Bytes to prefetch before playback starts (fast-start). Falls back to cache.videoPrefetch.prefetchBytes. */
  prefetchBytes?: number;
  /**
   * Seconds of video to prefetch before playback starts. Resolved to bytes
   * after the first probe chunk exposes total size + track duration.
   * Ignored when an explicit byte target (`prefetchBytes`) is already set.
   * Falls back to `cache.videoPrefetch.prefetchSeconds`.
   */
  prefetchSeconds?: number;
  /**
   * Sliding buffer-ahead window in ms during streaming - how far ahead of the
   * playhead to keep cached (internal ms unit). Falls back to
   * `cache.videoPrefetch.fetchAheadSeconds` (seconds × 1000), then 10000 (10s).
   *
   * Also sets how far ahead the MSE feeder appends, clamped to 4-30 seconds
   * (`MIN_FEED_AHEAD_SEC` / `MAX_FEED_AHEAD_SEC`, applied by
   * `resolveFeedAheadSec`). So this is the one knob for "how far ahead",
   * on the wire and in the SourceBuffer both.
   */
  bufferAheadMs?: number;
  /** Download mode: 'progressive' streams sequentially, 'full' downloads entire file. Falls back to cache config. */
  downloadMode?: "progressive" | "full";
  /** Stop downloading when user pauses (default: false - continues in background). */
  pauseOnPause?: boolean;
  /** Called when a streaming session is created or when totalSize is discovered. */
  onMetadataUpdate?: StreamingCacheConfig["onMetadataUpdate"];
  /**
   * Initial tee buffer capacity in bytes (default 2 MB).
   * After video metadata is discovered, the buffer auto-resizes to hold
   * `teeSeconds` worth of data based on the detected bitrate.
   */
  teeCapacity?: number;
  /** Seconds of video the tee buffer should hold after auto-resize (default 4). */
  teeSeconds?: number;
  /** Pass a pre-created TeeBuffer instead of creating a new one internally. */
  teeBuffer?: TeeBuffer;
  /**
   * Physical on-disk shape for stored ranges. Falls back to the cache-level
   * `videoStorageMode` default, then `"chunked"`. Keep this in sync with the
   * mode used by `cache.stream()` so warm + feed write the same shape.
   */
  videoStorageMode?: import("../types.js").VideoStorageMode;
  /** Stored segment-file size for `videoStorageMode: "segmented"` (bytes). */
  segmentSize?: number;
  /**
   * The memory store of a `network-only` `cache.stream()` handle, so the feed
   * reuses what the handle's warm session already fetched. Ignored under any
   * other strategy. @internal
   */
  memoryStore?: MemoryRangeStore;
  /**
   * Cap on what a `network-only` session holds in memory, in bytes. Unset
   * inherits the cache's `maxInMemoryBodyBytes`. Ignored when `memoryStore` is given.
   */
  maxInMemoryBodyBytes?: number;
  /** Cache strategy. When its streaming behaviour is "cache-only", network fetches are skipped (offline mode). */
  strategy?: StrategyOption;
  /**
   * Resolve the real fetch URL for this key (signed/URL-less streams). When set,
   * the `url` argument is a logical identifier only; the MSE feed fetches the
   * resolved URL, sharing the manifest-persisted signed URL with `cache.stream()`
   * and the SW. See {@link StreamingCacheConfig.resolveSignedUrl}.
   */
  resolveSignedUrl?: SignedUrlResolver;
  /** How `resolveSignedUrl` was supplied (`item` per-call, `cache` config-level). */
  resolverScope?: "item" | "cache";
  /**
   * Per-request retry policy for range/probe/moov fetches. Merged over the
   * cache-level `retry` default (same as `cache.get`). When omitted, fetches
   * run as a single attempt (plus the default transport/reconnect lane).
   */
  retry?: RetryConfig;
  /** Per-request transport timeouts; unset fields inherit the cache-level `timeouts`. */
  timeouts?: TransportTimeouts;
  /** External abort signal - cancels in-flight fetches + retry backoff. */
  signal?: AbortSignal;
  /**
   * Seconds of already-played data to retain in the MSE SourceBuffer behind
   * the playhead. Older data is evicted (via `SourceBuffer.remove`) to bound
   * memory growth on long videos. Set to `0` or a non-finite value to disable
   * back-buffer eviction (keep everything). Default: 30.
   */
  backBufferSec?: number;
}

export type VideoSessionEventType =
  | "cacheProgress"
  | "feedProgress"
  | "complete"
  | "error"
  | "seekStart"
  | "seekComplete"
  | "prefetchReady"
  | "phaseChange";

export interface VideoSessionEvent {
  type: VideoSessionEventType;
}

export interface CacheProgressEvent extends VideoSessionEvent {
  type: "cacheProgress";
  cachedBytes: number;
  totalSize: number;
  percent: number;
  ranges: ByteRange[];
}

export interface FeedProgressEvent extends VideoSessionEvent {
  type: "feedProgress";
  appendedUpTo: number;
  totalSize: number;
}

export interface CompleteEvent extends VideoSessionEvent {
  type: "complete";
  totalSize: number;
}

export interface ErrorEvent extends VideoSessionEvent {
  type: "error";
  error: Error;
  phase: "cache" | "mse" | "feed";
}

export interface SeekStartEvent extends VideoSessionEvent {
  type: "seekStart";
  timeMs: number;
  byteOffset: number;
}

export interface SeekCompleteEvent extends VideoSessionEvent {
  type: "seekComplete";
  timeMs: number;
  byteOffset: number;
  fromCache: boolean;
}

export interface PrefetchReadyEvent extends VideoSessionEvent {
  type: "prefetchReady";
  cachedBytes: number;
  totalSize: number;
}

export interface PhaseChangeEvent extends VideoSessionEvent {
  type: "phaseChange";
  from: VideoSessionPhase;
  to: VideoSessionPhase;
}

export type VideoSessionEventMap = {
  cacheProgress: CacheProgressEvent;
  feedProgress: FeedProgressEvent;
  complete: CompleteEvent;
  error: ErrorEvent;
  seekStart: SeekStartEvent;
  seekComplete: SeekCompleteEvent;
  prefetchReady: PrefetchReadyEvent;
  phaseChange: PhaseChangeEvent;
};

export type VideoEventListener<T extends VideoSessionEvent> = (event: T) => void;

export interface VideoSession {
  attachTo(video: HTMLVideoElement): Promise<void>;
  startCaching(): void;
  stopCaching(): void;
  onSeek(timeMs: number): void;
  onPlay(): void;
  onPause(): void;
  destroy(): void;

  on<K extends keyof VideoSessionEventMap>(
    type: K,
    listener: VideoEventListener<VideoSessionEventMap[K]>
  ): () => void;

  readonly objectUrl: string | null;
  readonly caching: boolean;
  readonly attached: boolean;
  readonly phase: VideoSessionPhase;
  readonly session: StreamingSession;
}

function globalFetch(): Fetcher {
  if (typeof fetch !== "undefined") return fetch.bind(globalThis);
  throw new Error(
    "No fetch function available. Pass a `fetcher` to createVideoSession config."
  );
}

/**
 * Convert a seconds-of-video target into a byte offset, using the first
 * track's duration + the total size in bytes. Returns `null` when
 * metadata is insufficient (no tracks, missing duration/timescale).
 *
 * Assumes roughly-uniform bitrate - fine for a warm-up budget but not
 * precise for VBR content late in the file.
 *
 * @param seconds    Seconds of video to target (must be >= 0).
 * @param totalSize  Total size of the media file in bytes.
 * @param tracks     Track metadata (from StreamingSession.tracks after ensureMoov()).
 */
export function resolveSecondsToBytes(
  seconds: number,
  totalSize: number,
  tracks: readonly Mp4TrackInfo[] | undefined,
): number | null {
  if (!tracks || tracks.length === 0) return null;
  if (totalSize <= 0) return null;
  const track = tracks[0];
  if (!track.duration || !track.timescale) return null;
  const durationMs = (track.duration / track.timescale) * 1000;
  if (durationMs <= 0) return null;
  const targetMs = Math.max(0, seconds * 1000);
  if (targetMs >= durationMs) return totalSize;
  return Math.floor((targetMs / durationMs) * totalSize);
}

/**
 * Smallest range request the progressive loop will make, bytes.
 *
 * `windowEnd` advances only as fast as the playhead, so refilling on every
 * tick asks for precisely what was just played - 2.4 KB per request on a
 * 200 kbps file, twenty requests where two would do. A floor turns that back
 * into blocks. Half the default `chunkSize`, and the same order as the 32 KiB
 * blocks Chromium's own buffered data source reads in.
 */
export const MIN_FETCH_BYTES = 64 * 1024;

/**
 * The fraction of the download window the feeder is allowed to reach.
 *
 * Under 1 on purpose. The cache has to stay *ahead* of the feeder, and the
 * gap between them is the cushion that absorbs network variance - the reason
 * for downloading further ahead than the SourceBuffer holds in the first
 * place. Level with it, the feeder sits on the cache frontier and is
 * permanently short of the next fragment: measured on a 20-second window,
 * that turned 10 range requests into 18, one of them 100 bytes, because every
 * tick looked urgent enough to skip the refill gate.
 */
const FEED_AHEAD_FRACTION = 0.75;

/**
 * Bounds on how far ahead of the playhead the feeder will append, seconds.
 *
 * The floor matters in `full` mode, where the whole file is cached and the
 * download window no longer limits the feeder: following a 2-second window
 * there would leave the decoder almost no margin against append latency. Four
 * seconds matches the tee buffer's default and only binds below a ~5-second
 * window, so it does not eat the cushion at ordinary settings.
 *
 * The ceiling keeps a large download window from becoming a large
 * SourceBuffer. Bytes cached beyond it are not wasted - they cover seeks and
 * survive going offline - they just do not need to be decode-ready. With the
 * 30-second `backBufferSec` default this bounds the SourceBuffer at about a
 * minute of media either side of the playhead.
 */
export const MIN_FEED_AHEAD_SEC = 4;
export const MAX_FEED_AHEAD_SEC = 30;

/**
 * How far ahead of the playhead to append, from the configured download
 * window.
 *
 * These are two jobs - the SourceBuffer holds enough coded frames that the
 * decoder does not under-run, the cache holds enough bytes that the network
 * does not starve the feeder - but they are coupled in both directions:
 * nothing can be fed that was not downloaded, and bytes downloaded but never
 * fed are bytes paid for and not used. A horizon that ignores the window gets
 * both wrong. It was a hardcoded 15 seconds, which meant a reader who asked
 * for a 2-second window had a feeder reading 15 seconds ahead of the playhead,
 * permanently short of fragments the cache was never going to fetch.
 *
 * @param bufferAheadMs Configured fetch-ahead window, in ms.
 */
export function resolveFeedAheadSec(bufferAheadMs: number): number {
  const windowSec = bufferAheadMs / 1000;
  if (!isFinite(windowSec) || windowSec <= 0) return MIN_FEED_AHEAD_SEC;
  const ahead = windowSec * FEED_AHEAD_FRACTION;
  return Math.min(Math.max(ahead, MIN_FEED_AHEAD_SEC), MAX_FEED_AHEAD_SEC);
}

/**
 * How far the progressive window reaches, given where the playhead is and
 * what the feeder is short of.
 *
 * The window is normally playhead + fetch-ahead. The exception is a fragment
 * that begins inside the window and ends past it: the feeder can only append a
 * fragment once every one of its sample ranges is cached, so such a fragment
 * is never completed, never fed, and never reached - the playhead stops, and
 * with it the window that is anchored on it. Covering it costs one fragment.
 *
 * Only a fragment that *begins* inside, though. The feed horizon follows the
 * window but not below `MIN_FEED_AHEAD_SEC`, so a narrow window still has the
 * feeder reading past it and asking for fragments outside it. Honouring those
 * would let the window creep outwards one fragment at a time until it reached
 * the horizon. A fragment straddling the edge extends the window by its own
 * length and no further, because the one after it starts beyond the edge and
 * is left alone.
 *
 * @param playheadBytes Byte-space playhead (or feed frontier, for passthrough).
 * @param windowBytes   Fetch-ahead window in bytes.
 * @param total         Total size of the media file in bytes.
 * @param feedShortOf   Byte span the feeder is waiting on, if any.
 */
export function resolveWindowEnd(
  playheadBytes: number,
  windowBytes: number,
  total: number,
  feedShortOf: { fromBytes: number; toBytes: number } | null,
): number {
  const target = Math.min(playheadBytes + windowBytes, total);
  if (!feedShortOf || feedShortOf.fromBytes > target) return target;
  return Math.min(Math.max(target, feedShortOf.toBytes), total);
}

/**
 * Whether a refill is worth a round trip yet.
 *
 * Without this the loop tops the window up on every tick, and since the window
 * only advances as fast as the playhead, each request is one tick's worth of
 * playback - a few kilobytes on a low-bitrate file. Waiting until enough has
 * drained turns twenty dribbles into two blocks.
 *
 * The gate cannot exceed half the window, or a narrow window would have to
 * empty completely before refilling and the margin would not survive the
 * fetch. Two things go through immediately: the tail of the file, where the
 * deficit is however many bytes are left and the last fragment cannot be fed
 * until all of them are cached, and a feeder that is already short.
 *
 * @param deficit     Bytes missing between the first hole and `windowEnd`.
 * @param windowBytes Fetch-ahead window in bytes.
 * @param windowEnd   End of the window, in bytes.
 * @param total       Total size of the media file in bytes.
 * @param feedShort   Whether the feeder is waiting on bytes right now.
 */
export function shouldRefillNow(
  deficit: number,
  windowBytes: number,
  windowEnd: number,
  total: number,
  feedShort: boolean,
): boolean {
  if (deficit <= 0) return false;
  if (windowEnd >= total || feedShort) return true;
  return deficit >= Math.min(MIN_FETCH_BYTES, Math.floor(windowBytes / 2));
}

/**
 * High-level video session with integrated MSE (MediaSource Extensions).
 *
 * Encapsulates streaming cache session + MSE SourceBuffer management.
 * The consumer creates a session, attaches it to a `<video>` element,
 * starts caching, and the video plays while downloading.
 *
 * ```ts
 * const cache = new MediaCache({ storage: new CacheApiStorageAdapter() });
 * const vs = createVideoSession(url, {
 *   cache,
 *   mimeType: 'video/webm; codecs="vp9"',
 * });
 * await vs.attachTo(document.getElementById("player"));
 * vs.startCaching();
 * // video plays while cache fills
 * ```
 */
let sessionSeq = 0;

export function createVideoSession(
  url: string,
  config: VideoSessionConfig
): VideoSession {
  const cacheInstance = config.cache;
  // Prefer the cache's wrapped (namespaced) storage so range blobs live in the
  // same `${ns}::` keyspace the eviction budget, stats() and chunk deletes
  // operate on. `_storage` (the raw user adapter) is only a fallback for
  // hand-rolled cache stubs in tests.
  const storage = cacheInstance._config?.storage ?? cacheInstance._storage;
  const vpDefaults = cacheInstance._config?.videoPrefetch;
  const {
    fetcher = cacheInstance._fetcher ?? globalFetch(),
    mimeType,
    cacheKey = url,
    chunkSize = 128 * 1024,
    feedInterval = 80,
    cacheInterval = 100,
    pauseOnPause = false,
    teeCapacity,
    teeSeconds,
  } = config;
  // Resolve prefetch target (bytes-based wins; seconds fills in when bytes absent).
  // Session-level overrides beat cache-level defaults at the same "kind".
  const sessionBytes = config.prefetchBytes;
  const sessionSeconds = config.prefetchSeconds;
  const cacheBytes = vpDefaults?.prefetchBytes;
  const cacheSeconds = vpDefaults?.prefetchSeconds;
  const prefetchBytes = sessionBytes ?? cacheBytes;
  const prefetchSeconds =
    prefetchBytes != null ? undefined : (sessionSeconds ?? cacheSeconds);
  const bufferAheadMs =
    config.bufferAheadMs ??
    (vpDefaults?.fetchAheadSeconds != null ? vpDefaults.fetchAheadSeconds * 1000 : undefined) ??
    10_000;
  const strategy = resolveStrategyThrough(cacheInstance, config.strategy);
  const inMemory = streamsIntoMemory(strategy);
  // A network-only video is held in a bounded memory store, so downloading all
  // of it would only evict what it fetched and fetch it again.
  const downloadMode = inMemory
    ? "progressive"
    : (config.downloadMode ?? vpDefaults?.downloadMode ?? "progressive");

  if (typeof MediaSource === "undefined") {
    throw new Error(
      "createVideoSession requires MediaSource API (browser only). " +
        "Use createStreamingSession for non-browser environments."
    );
  }

  const tee = config.teeBuffer ?? new TeeBuffer(
    { defaultCapacity: teeCapacity ?? 2 * 1024 * 1024 },
    logOf(cacheInstance),
  );
  // `cache.stream()` resolves the shape once and hands the physical mode down.
  // A session created directly still needs an answer, so fall back to
  // resolving the cache-level config the same way.
  const sessionShape = resolveVideoShape(cacheInstance._config);
  const memoryStore = inMemory
    ? (config.memoryStore ??
      new MemoryRangeStore(resolveMaxInMemoryBodyBytes(config, cacheInstance._config)))
    : null;
  const rangeStore = memoryStore
    ?? new RangeStore(
        storage,
        tee,
        {
          mode:
            config.videoStorageMode ??
            physicalStorageMode(sessionShape.storage, !!storage.writeAt),
          modeExplicit: config.videoStorageMode == null && sessionShape.storageExplicit,
          segmentSize: config.segmentSize ?? sessionShape.chunkSizeBytes,
        },
        logOf(cacheInstance),
      );
  // A session id ties every record from one playback together, which is what
  // makes the log readable when two videos are streaming at once.
  const log = logOf(cacheInstance).child({ sessionId: `v${++sessionSeq}`, cacheKey });
  const emitter = new CacheEventEmitter(log);
  const openedAt = Date.now();
  let teeResized = false;
  let chunkCounter = 0;

  log.debug("video.session_opened", { downloadMode });

  const session = createStreamingSession(
    cacheKey,
    url,
    rangeStore,
    fetcher,
    emitter,
    {
      log,
      prefetchWindowMs: bufferAheadMs,
      strategy,
      headers: config.headers ?? cacheInstance._config?.headers,
      credentials: config.credentials ?? cacheInstance._config?.credentials,
      resolveSignedUrl: config.resolveSignedUrl,
      resolverScope: config.resolverScope,
      retryOptions: resolveRetryOptions(config.retry, cacheInstance._config?.retry) ?? undefined,
      timeouts: config.timeouts,
      signal: config.signal,
      onMetadataUpdate(cacheKey, sessionUrl, totalSize) {
        config.onMetadataUpdate?.(cacheKey, sessionUrl, totalSize);
      },
      onRangeWritten(parentCacheKey, fromBytes, toBytes) {
        cacheInstance._registerVideoChunk(
          parentCacheKey, url, fromBytes, toBytes, chunkCounter++, session.totalSize,
        );
      },
    }
  );

  function tryAutoResizeTee(): void {
    if (teeResized) return;
    const total = session.totalSize;
    if (!total || total <= 0) return;
    const tracks = session.tracks;
    for (const t of tracks) {
      if (t.duration > 0 && t.timescale > 0) {
        const durationMs = Math.round((t.duration / t.timescale) * 1000);
        const newCap = computeTeeCapacity(total, durationMs, {
          teeSeconds: teeSeconds ?? 4,
        });
        tee.resize(cacheKey, newCap);
        teeResized = true;
        return;
      }
    }
  }

  const listeners = new Map<string, Set<VideoEventListener<any>>>();

  let mediaSource: MediaSource | null = null;
  let sourceBuffer: SourceBuffer | null = null;
  let appendedUpTo = 0;
  let feedTimer: ReturnType<typeof setInterval> | null = null;
  let cacheTimer: ReturnType<typeof setInterval> | null = null;
  let cachePosition = 0;
  let mseUrl: string | null = null;
  let isCaching = false;
  let isAttached = false;
  let destroyed = false;
  let phase: VideoSessionPhase = "idle";
  let prefetchFired = false;
  let attachedVideo: HTMLVideoElement | null = null;

  // ── Container-format detection ──────────────────────────────
  // WebM / Matroska is a streamable container: Chrome's MSE WebM byte-
  // stream parser accepts contiguous bytes from offset 0 onwards, so we
  // skip the whole fMP4 transmuxing pipeline for WebM inputs. Only MP4
  // needs the (ftyp + moov) → init-segment + (moof + mdat) transformation.
  const isPassthroughContainer =
    mimeType.startsWith("video/webm") || mimeType.startsWith("audio/webm");

  // fMP4 transmuxing state
  let initSegmentFed = false;
  let nonFastStart = false;
  let fmp4Configured = false;
  // Already-fragmented MP4 (fMP4): set once the moov is parsed and found to
  // contain `mvex`. Such files are fed to MSE verbatim (ftyp+moov as init,
  // moof+mdat pairs as media) via the sequential passthrough feeder - no
  // transmuxing - exactly like WebM. Detected at runtime (unlike WebM, which
  // is known from the MIME type up front).
  let fragmentedMp4 = false;
  let videoSamples: SampleInfo[] = [];
  let audioSamples: SampleInfo[] = [];
  let videoTrack: Mp4TrackInfo | null = null;
  let audioTrack: Mp4TrackInfo | null = null;
  let fragmentPlans: FragmentPlan[] = [];
  let fedFragments = new Set<number>();
  let seekBusy = false;
  let pendingSeekMs: number | null = null;
  // Last position for which we emitted a no-op (already-buffered) seek event.
  // Used to suppress duplicate seek events from repeated onSeek calls.
  // Sentinel is -Infinity so the first seek (even at t≈0) is never suppressed.
  let lastNoopSeekMs = Number.NEGATIVE_INFINITY;

  // How many seconds of data to keep ahead of the playhead in the
  // SourceBuffer, from the configured download window - see
  // `resolveFeedAheadSec` for why it follows it rather than standing alone.
  const feedAheadSec = resolveFeedAheadSec(bufferAheadMs);

  /**
   * The byte span of the fragment the feeder is currently short of, if any.
   *
   * The feeder can only append a fragment once every one of its sample ranges
   * is cached, and in progressive mode the cache stops at the fetch-ahead
   * window - so a fragment that begins inside the window and ends past it is
   * never completed, never fed, and the playhead never reaches it. It then
   * stops advancing, which freezes the window, which is anchored on it.
   *
   * The feeder's existing way of asking for bytes (`cachePosition`) only
   * steers the `full` walker; the progressive branch derives its position from
   * the playhead and ignores it. This is what progressive reads instead.
   *
   * Honoured only for a fragment that starts within the window - see
   * `resolveWindowEnd`. The feed horizon follows the window but has a floor,
   * so for a narrow window the feeder still reads past it, and honouring
   * whatever it asked for would widen the window the reader chose.
   */
  let feedShortOf: { fromBytes: number; toBytes: number } | null = null;

  // Back-buffer eviction: retain this many seconds behind the playhead, then
  // drop older data from the SourceBuffer to bound memory. 0/non-finite = off.
  const backBufferSec = config.backBufferSec ?? 30;
  let lastEvictMs = 0;
  const EVICT_INTERVAL_MS = 1000;

  function setPhase(newPhase: VideoSessionPhase): void {
    if (phase === newPhase) return;
    const from = phase;
    phase = newPhase;
    emit({ type: "phaseChange", from, to: newPhase });
  }

  function emit<K extends keyof VideoSessionEventMap>(event: VideoSessionEventMap[K]): void {
    const set = listeners.get(event.type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch (err) {
        // The app's own handler threw inside our emit, where nothing it wrote can
        // catch it. See CacheEventEmitter.dispatch for why this is `error`.
        log.error("listener.threw", { event: event.type, error: asError(err) });
      }
    }
  }

  function on<K extends keyof VideoSessionEventMap>(
    type: K,
    listener: VideoEventListener<VideoSessionEventMap[K]>
  ): () => void {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  let feedBusy = false;

  function stopFeedLoop(): void {
    if (feedTimer) {
      clearInterval(feedTimer);
      feedTimer = null;
    }
    // Remove the append-complete listener
    try { sourceBuffer?.removeEventListener("updateend", scheduleFeed); } catch { /* */ }
  }

  /**
   * Run one feed cycle. Called both by the heartbeat interval and
   * by the SourceBuffer 'updateend' callback (dash.js pattern:
   * append-complete → immediate reschedule → zero-delay pipeline).
   */
  function scheduleFeed(): void {
    if (feedBusy || destroyed) return;
    const sb = sourceBuffer;
    const ms = mediaSource;
    if (!sb || !ms || sb.updating) return;
    if (ms.readyState !== "open") return;

    // Bound memory first: drop already-played data behind the playhead. If a
    // remove was started the SourceBuffer is now updating - skip feeding this
    // tick; the remove's 'updateend' reschedules us.
    if (evictBackBuffer(sb)) return;

    feedBusy = true;
    feedTick(sb, ms)
      .catch(() => { /* errors emitted inside feedTick */ })
      .finally(() => { feedBusy = false; });
  }

  function startFeedLoop(): void {
    stopFeedLoop();

    // Listen for appendBuffer completion → immediately try feeding the
    // next fragment.  This eliminates the up-to-80ms idle gap between
    // appends that a pure setInterval would have (dash.js pattern).
    const sb = sourceBuffer;
    if (sb) {
      sb.addEventListener("updateend", scheduleFeed);
    }

    // Heartbeat: fallback interval catches situations where no append
    // was in-flight (e.g. data not yet cached, post-seek).  hls.js uses
    // 100ms; we keep our existing feedInterval.
    feedTimer = setInterval(scheduleFeed, feedInterval);
  }

  /**
   * One-time setup: parse sample tables, plan fragments.
   * Called once tracks are available (moov parsed).
   */
  function configureFmp4(): void {
    if (fmp4Configured) return;
    const tracks = session.tracks;
    if (tracks.length === 0) return;

    videoTrack = tracks.find((t) => t.handlerType === "vide") ?? null;
    audioTrack = tracks.find((t) => t.handlerType === "soun") ?? null;

    if (!videoTrack && !audioTrack) {
      // Fall back: treat first track as video
      videoTrack = tracks[0];
    }

    videoSamples = videoTrack ? buildSampleTable(videoTrack) : [];
    audioSamples = audioTrack ? buildSampleTable(audioTrack) : [];

    if (videoTrack && videoSamples.length > 0) {
      fragmentPlans = planFragments(
        videoSamples,
        audioSamples,
        videoTrack.timescale,
        audioTrack?.timescale ?? videoTrack.timescale,
      );
    } else if (audioSamples.length > 0) {
      // Audio-only: one big fragment
      fragmentPlans = [{
        videoStart: 0, videoEnd: 0,
        audioStart: 0, audioEnd: audioSamples.length,
      }];
    }

    fmp4Configured = true;

    log.debug("video.init_segment", {
      reason: "container-parsed",
      count: fragmentPlans.length,
      message: `${videoSamples.length} video and ${audioSamples.length} audio samples across ${fragmentPlans.length} fragments`,
    });
  }

  /**
   * Compute the end-time (in seconds) of a fragment based on
   * accumulated video sample durations.
   */
  function fragmentEndTimeSec(fragIdx: number): number {
    if (!videoTrack || videoSamples.length === 0) return 0;
    let accTime = 0;
    for (let fi = 0; fi <= fragIdx && fi < fragmentPlans.length; fi++) {
      const p = fragmentPlans[fi];
      for (let si = p.videoStart; si < p.videoEnd; si++) {
        accTime += videoSamples[si].duration;
      }
    }
    return accTime / videoTrack.timescale;
  }

  /**
   * Sequential passthrough feed - for containers that are already a valid MSE
   * byte stream and need no transmuxing:
   *
   *   - **WebM / Matroska:** the EBML+Segment+Tracks header acts as the init
   *     segment and each Cluster as a media segment.
   *   - **Fragmented MP4 (fMP4):** `ftyp+moov` is the init segment and each
   *     `moof+mdat` pair is a media segment.
   *
   * In both cases the browser's own demuxer consumes the file one contiguous
   * chunk at a time starting from byte 0. No fragment planning, no init
   * rebuild - we just append cached bytes in order until the file is fully fed.
   */
  async function feedPassthroughTick(
    sb: SourceBuffer,
    ms: MediaSource,
    total: number,
  ): Promise<void> {
    if (total === 0) return;
    if (appendedUpTo >= total) {
      try { if (ms.readyState === "open") ms.endOfStream(); } catch { /* */ }
      stopFeedLoop();
      emit({ type: "complete", totalSize: total });
      return;
    }

    // Forward bound: don't append more than `feedAheadSec` ahead of the
    // playhead, so the SourceBuffer doesn't accumulate the whole file ahead
    // of playback. Byte→time is estimated from the element's duration (the
    // only timing signal available for WebM, which has no MP4 sample table).
    const dur = attachedVideo?.duration;
    if (dur && isFinite(dur) && dur > 0) {
      const cur = attachedVideo?.currentTime ?? 0;
      const appendedTimeSec = (appendedUpTo / total) * dur;
      if (appendedTimeSec > cur + feedAheadSec) return; // enough ahead
    }

    const wantEnd = Math.min(appendedUpTo + chunkSize, total);
    if (!(await session.hasRange(appendedUpTo, wantEnd))) return;

    const data = await session.readRange(appendedUpTo, wantEnd);
    if (!data) return;

    try {
      sb.appendBuffer(data);
      appendedUpTo = wantEnd;
      rangeStore.setReadCursor(cacheKey, appendedUpTo);
      emit({ type: "feedProgress", appendedUpTo, totalSize: total });
    } catch (err) {
      emit({
        type: "error",
        error: err instanceof Error ? err : new Error(String(err)),
        phase: "feed",
      });
    }
  }

  async function feedTick(sb: SourceBuffer, ms: MediaSource): Promise<void> {
    if (destroyed) return;

    const total = session.totalSize ?? 0;

    // Streamable containers (WebM, or already-fragmented MP4 once detected) -
    // sequential passthrough, no transmuxing.
    if (isPassthroughContainer || fragmentedMp4) {
      return feedPassthroughTick(sb, ms, total);
    }

    const layout = session.layout;
    if (!layout || total === 0) return;

    // Detect faststart vs non-faststart once
    if (!fmp4Configured && !nonFastStart && !initSegmentFed) {
      if (session.fastStart && layout.moov) {
        nonFastStart = false;
      } else if (!session.fastStart && layout.ftyp && layout.moov && layout.mdat) {
        nonFastStart = true;
      } else {
        return;
      }
    }

    if (session.tracks.length === 0) return;

    // Already-fragmented MP4 → feed ftyp+moov + (moof+mdat)… verbatim via the
    // sequential feeder instead of transmuxing. Known once the moov is parsed
    // (it carries `mvex`); subsequent ticks short-circuit at the top.
    if (session.fragmented) {
      fragmentedMp4 = true;
      return feedPassthroughTick(sb, ms, total);
    }

    configureFmp4();
    if (!fmp4Configured) return;

    // ── Step 1: Feed fMP4 init segment (once) ──
    if (!initSegmentFed) {
      const { ftyp, moov } = layout;
      if (!ftyp || !moov) return;

      const ftypCached = await session.hasRange(ftyp.offset, ftyp.offset + ftyp.size);
      const moovCached = await session.hasRange(moov.offset, moov.offset + moov.size);
      if (!ftypCached || !moovCached) {
        log.debug("video.init_segment", { reason: "waiting-for-header-bytes" });
        return;
      }

      const ftypData = await session.readRange(ftyp.offset, ftyp.offset + ftyp.size);
      const moovData = await session.readRange(moov.offset, moov.offset + moov.size);
      if (!ftypData || !moovData) return;

      const initSegment = buildFmp4Init(ftypData, moovData);

      try {
        sb.appendBuffer(initSegment);
        initSegmentFed = true;
        emit({ type: "feedProgress", appendedUpTo: 0, totalSize: total });
        log.debug("video.init_segment", {
          reason: "appended",
          bytes: initSegment.byteLength,
          count: fragmentPlans.length,
        });
      } catch (err) {
        log.warn("video.append_failed", { reason: "init-rejected", error: asError(err) });
        emit({
          type: "error",
          error: err instanceof Error ? err : new Error(String(err)),
          phase: "feed",
        });
      }
      return;
    }

    // ── Step 2: Buffer-window feed ──
    // Find the current playback position and maintain a buffer of
    // `feedAheadSec` seconds ahead. This naturally handles playback,
    // seeks, and stalls: the loop always feeds what's needed next.

    const currentTime = attachedVideo?.currentTime ?? 0;
    const bufferTarget = currentTime + feedAheadSec;
    const currentFrag = findFragmentForTime(Math.round(currentTime * 1000));

    // Scan forward from the playhead fragment, feeding anything that's
    // cached but not yet in the SourceBuffer, until we reach the target.
    let fed = false;
    for (let fi = currentFrag; fi < fragmentPlans.length; fi++) {
      if (destroyed) return;
      if (fed) return; // one append per tick (appendBuffer is async)

      // Past our buffer window - stop for this tick
      if (fi > currentFrag && fragmentEndTimeSec(fi - 1) > bufferTarget) break;

      if (fedFragments.has(fi)) continue;

      const plan = fragmentPlans[fi];
      const neededRanges = collectSampleRanges(plan);

      // Check if all sample data for this fragment is cached
      let allCached = true;
      for (const r of neededRanges) {
        if (!(await session.hasRange(r.fromBytes, r.toBytes))) {
          allCached = false;
          break;
        }
      }

      if (!allCached) {
        // Trigger cache fetching for this region so data arrives soon.
        // Only redirect when the cache walker is OUTSIDE the fragment's byte
        // span: a fragment usually spans several chunkSize fetches, and
        // rewinding to its start on every feed tick would pin the walker to
        // the (already cached) head - the loop then no-ops chunk 1 forever and
        // the fragment tail never arrives (feed/cache livelock).
        if (isCaching && neededRanges.length > 0) {
          const fragStart = neededRanges[0].fromBytes;
          const fragEnd = neededRanges[neededRanges.length - 1].toBytes;
          if (cachePosition < fragStart || cachePosition >= fragEnd) {
            cachePosition = fragStart;
          }
          // The progressive loop cannot see `cachePosition`, so record the
          // span too. Earliest wins: the scan runs forward from the playhead,
          // so the first fragment found short is the one playback is waiting
          // on, and a later one is only speculative read-ahead.
          if (!feedShortOf || fragStart < feedShortOf.fromBytes) {
            feedShortOf = { fromBytes: fragStart, toBytes: fragEnd };
          }
        }
        continue;
      }

      // Build and append the fragment
      const trackFragments = await buildTrackFragments(plan);
      if (!trackFragments || destroyed) return;

      const segment = buildFmp4Segment(fi + 1, trackFragments);

      try {
        sb.appendBuffer(segment);
        fedFragments.add(fi);
        fed = true;
        // Whatever the feeder was short of, it is no longer short of this. The
        // next tick re-records if the following fragment is also incomplete.
        feedShortOf = null;

        const fedCount = fedFragments.size;
        const progress = Math.round((fedCount / fragmentPlans.length) * 100);
        if (neededRanges.length > 0) {
          appendedUpTo = Math.max(appendedUpTo, neededRanges[neededRanges.length - 1].toBytes);
        }
        rangeStore.setReadCursor(cacheKey, appendedUpTo);
        emit({ type: "feedProgress", appendedUpTo, totalSize: total });
        log.trace("video.fragment_appended", {
          memberId: `fragment:${fi}`,
          count: fedCount,
          bytes: segment.byteLength,
        });
      } catch (err: unknown) {
        const memberId = `fragment:${fi}`;
        if ((err as { name?: string } | undefined)?.name === "QuotaExceededError") {
          log.warn("video.append_failed", {
            memberId,
            reason: "quota-exceeded",
            message: "flushing already-played data to make room",
          });
          try {
            await flushSourceBuffer();
            initSegmentFed = false;
            fedFragments.clear();
          } catch (flushErr) {
            log.warn("video.append_failed", {
              memberId,
              reason: "flush-failed",
              error: asError(flushErr),
            });
          }
        } else {
          log.warn("video.append_failed", { memberId, reason: "rejected", error: asError(err) });
        }
        emit({
          type: "error",
          error: err instanceof Error ? err : new Error(String(err)),
          phase: "feed",
        });
        return;
      }
    }

    // Also back-fill earlier unfed fragments when we have idle capacity
    // (low priority - only if the buffer ahead is satisfied). Stay within the
    // back-buffer window so we don't re-feed fragments eviction just dropped.
    if (!fed) {
      const minKeepSec =
        isFinite(backBufferSec) && backBufferSec > 0
          ? (attachedVideo?.currentTime ?? 0) - backBufferSec
          : -Infinity;
      for (let fi = 0; fi < currentFrag; fi++) {
        if (fedFragments.has(fi)) continue;
        if (fragmentEndTimeSec(fi) < minKeepSec) continue; // inside evicted zone
        const plan = fragmentPlans[fi];
        const neededRanges = collectSampleRanges(plan);
        let allCached = true;
        for (const r of neededRanges) {
          if (!(await session.hasRange(r.fromBytes, r.toBytes))) { allCached = false; break; }
        }
        if (!allCached) continue;

        const trackFragments = await buildTrackFragments(plan);
        if (!trackFragments || destroyed) return;
        const segment = buildFmp4Segment(fi + 1, trackFragments);
        try {
          sb.appendBuffer(segment);
          fedFragments.add(fi);
          fed = true;
          break; // one per tick
        } catch { break; }
      }
    }

    // Last fragment fed → the element can be told where the media ends, even
    // with earlier fragments still missing. A forward seek deliberately skips
    // bytes, so a hole behind the playhead is a normal state, not an
    // incomplete stream - and while the MediaSource stays "open" the element
    // assumes more data is coming: it reaches the end of the appended range,
    // fires 'waiting' and sits there for good rather than firing 'ended'. That
    // reads as buffering forever a few frames short of the end, and it used to
    // set the stall detector nudging on a loop against data that was never
    // going to arrive.
    //
    // Safe to call before every fragment is in: appending to an "ended"
    // MediaSource reopens it (MSE §appendBuffer), which is what lets `doSeek`
    // fill the hole afterwards - and once reopened, the tail being fed ends it
    // again. The readyState checks keep it to one call per open period.
    const tailFed =
      fragmentPlans.length > 0 && fedFragments.has(fragmentPlans.length - 1);
    let streamEnded = ms.readyState === "ended";
    if (tailFed && !streamEnded) {
      try {
        // `endOfStream` throws InvalidStateError while an append is in flight,
        // and the append that just fed the tail usually is: the fragment is in
        // `fedFragments` the moment `appendBuffer` is called, not when it
        // finishes.
        await waitForSbIdle();
        if (mediaSource?.readyState === "open") {
          ms.endOfStream();
          streamEnded = true;
        }
      } catch { /* retried next tick */ }
    }

    // Feeding is only *finished* when nothing is outstanding AND the element
    // has been told where the end is. Stopping before then stranded a failed
    // `endOfStream` with no later tick to retry it, which left duration at the
    // appended extent - a video fully cached and fully fed would park a few
    // frames short of the end, 'ended' never firing, apparently buffering for
    // good. Holes also keep the loop alive, so seeking back into one can still
    // be served.
    if (streamEnded && fedFragments.size >= fragmentPlans.length) {
      stopFeedLoop();
      emit({ type: "complete", totalSize: total });
    }
  }

  /** Collect byte ranges needed for all samples in a fragment plan. */
  function collectSampleRanges(plan: FragmentPlan): Array<{ fromBytes: number; toBytes: number }> {
    const ranges: Array<{ fromBytes: number; toBytes: number }> = [];
    for (let i = plan.videoStart; i < plan.videoEnd; i++) {
      const s = videoSamples[i];
      ranges.push({ fromBytes: s.offset, toBytes: s.offset + s.size });
    }
    for (let i = plan.audioStart; i < plan.audioEnd; i++) {
      const s = audioSamples[i];
      ranges.push({ fromBytes: s.offset, toBytes: s.offset + s.size });
    }
    // Merge contiguous / overlapping ranges for efficient cache checks
    if (ranges.length === 0) return ranges;
    ranges.sort((a, b) => a.fromBytes - b.fromBytes);
    const merged: Array<{ fromBytes: number; toBytes: number }> = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      if (ranges[i].fromBytes <= prev.toBytes) {
        prev.toBytes = Math.max(prev.toBytes, ranges[i].toBytes);
      } else {
        merged.push(ranges[i]);
      }
    }
    return merged;
  }

  /** Read sample data from cache and construct TrackFragment objects. */
  async function buildTrackFragments(plan: FragmentPlan) {
    if (destroyed) return null;
    const fragments = [];

    if (videoTrack && plan.videoEnd > plan.videoStart) {
      let baseDecodeTime = 0;
      for (let i = 0; i < plan.videoStart; i++) {
        baseDecodeTime += videoSamples[i].duration;
      }
      const samples = videoSamples.slice(plan.videoStart, plan.videoEnd);
      const hasBFrames = samples.some((s) => s.cttsOffset !== 0);
      const sampleData: ArrayBuffer[] = [];
      for (const s of samples) {
        const data = await session.readRange(s.offset, s.offset + s.size);
        if (!data) return null;
        sampleData.push(data);
      }
      fragments.push({
        trackId: videoTrack.trackId,
        timescale: videoTrack.timescale,
        baseDecodeTime,
        hasBFrames,
        samples,
        sampleData,
      });
    }

    if (audioTrack && plan.audioEnd > plan.audioStart) {
      let baseDecodeTime = 0;
      for (let i = 0; i < plan.audioStart; i++) {
        baseDecodeTime += audioSamples[i].duration;
      }
      const samples = audioSamples.slice(plan.audioStart, plan.audioEnd);
      const sampleData: ArrayBuffer[] = [];
      for (const s of samples) {
        const data = await session.readRange(s.offset, s.offset + s.size);
        if (!data) return null;
        sampleData.push(data);
      }
      fragments.push({
        trackId: audioTrack.trackId,
        timescale: audioTrack.timescale,
        baseDecodeTime,
        hasBFrames: false,
        samples,
        sampleData,
      });
    }

    return fragments.length > 0 ? fragments : null;
  }

  function stopCacheLoop(): void {
    if (cacheTimer) {
      clearInterval(cacheTimer);
      cacheTimer = null;
    }
    clearBackoff();
  }

  const MAX_CONSECUTIVE_ERRORS = 5;
  const BASE_BACKOFF_MS = 500;
  const MAX_BACKOFF_MS = 30_000;
  let consecutiveCacheErrors = 0;
  let backoffTimer: ReturnType<typeof setTimeout> | null = null;

  function clearBackoff(): void {
    if (backoffTimer) {
      clearTimeout(backoffTimer);
      backoffTimer = null;
    }
  }

  function getPlayheadBytes(): number {
    const total = session.totalSize ?? 0;
    if (total <= 0) return 0;
    if (!attachedVideo || !session.tracks.length) return 0;
    const track = session.tracks[0];
    if (!track.duration || !track.timescale) return 0;
    const durationMs = (track.duration / track.timescale) * 1000;
    if (durationMs <= 0) return 0;
    return Math.floor((attachedVideo.currentTime * 1000 / durationMs) * total);
  }

  /**
   * How many bytes ahead of the playhead to keep fetched. A network-only
   * window is held to half the memory store so filling it never evicts the
   * part still to be fed.
   */
  function getWindowBytes(): number {
    const wanted = wantedWindowBytes();
    return memoryStore ? Math.min(wanted, memoryStore.maxBytes / 2) : wanted;
  }

  function wantedWindowBytes(): number {
    const total = session.totalSize ?? 0;
    if (total <= 0) return chunkSize * 4;
    // MP4 path: derive bytes/ms from the sample table.
    const track = session.tracks?.[0];
    if (track?.duration && track?.timescale) {
      const durationMs = (track.duration / track.timescale) * 1000;
      if (durationMs > 0) return Math.floor((total / durationMs) * bufferAheadMs);
    }
    // Passthrough (WebM/Matroska) has no MP4 sample table - fall back to the
    // <video> element's reported duration once metadata has loaded.
    const vidDur = attachedVideo?.duration;
    if (vidDur && isFinite(vidDur) && vidDur > 0) {
      return Math.floor((total / (vidDur * 1000)) * bufferAheadMs);
    }
    return chunkSize * 4;
  }

  function startCacheLoop(): void {
    stopCacheLoop();
    consecutiveCacheErrors = 0;

    let busy = false;
    cacheTimer = setInterval(async () => {
      if (busy || backoffTimer) return;
      busy = true;

      try {
        let total = session.totalSize ?? 0;

        // Probe phase: fetch first chunk to discover totalSize & metadata
        if (total === 0) {
          await session.requestRange(0, chunkSize);
          total = session.totalSize ?? 0;
          if (total > 0) {
            cachePosition = Math.min(chunkSize, total);
            await session.ensureMoov();
            tryAutoResizeTee();
          }
          consecutiveCacheErrors = 0;
          await emitCacheProgress();
          return;
        }

        if (downloadMode === "progressive") {
          // Progressive: only fetch within bufferAheadMs window around playhead.
          // Passthrough containers (WebM/Matroska) have no MP4 sample table, so
          // a time→byte playhead can't be computed. They're also fed strictly
          // sequentially, so the contiguous feed frontier (appendedUpTo) is the
          // correct byte-space playhead - keep caching a window ahead of it.
          const playheadBytes =
            isPassthroughContainer || fragmentedMp4 ? appendedUpTo : getPlayheadBytes();
          const windowBytes = getWindowBytes();
          const windowEnd = resolveWindowEnd(playheadBytes, windowBytes, total, feedShortOf);

          if (await session.hasRange(playheadBytes, windowEnd)) {
            return; // buffer ahead is sufficient - idle
          }

          // Fetch the first byte in the window we do NOT have, rather than
          // walking forward from `cachePosition`. A forward seek leaves
          // `cachePosition` ahead of the bytes it skipped, and
          // `max(playheadBytes, cachePosition)` then resolves past the gap the
          // window is still short of, so the loop idles on a window it never
          // filled. Unlike the full walker below, progressive never wraps back
          // to earlier holes, so nothing else would have come for them.
          //
          // The tail of the file is where that showed: the last fragment can
          // only be fed once every one of its bytes is cached, and until it is
          // fed the MediaSource is never ended - so playback hung a few frames
          // from the end waiting on a chunk no one would ask for again.
          const ranges = await session.getBufferedRanges();
          let fetchStart = playheadBytes;
          for (const r of ranges) {
            if (r.toBytes <= fetchStart) continue;
            if (r.fromBytes > fetchStart) break; // fetchStart itself is missing
            fetchStart = r.toBytes; // covered this far - keep looking
          }
          if (fetchStart >= windowEnd) return;

          // Only a fragment inside the window is urgent enough to skip the
          // refill gate. The feed horizon has a floor, so with a narrow window
          // the feeder is routinely short of something outside it - treating
          // that as urgent would bypass the gate on most ticks and put the
          // dribble straight back.
          const feedUrgent = !!feedShortOf && feedShortOf.fromBytes <= windowEnd;
          if (!shouldRefillNow(windowEnd - fetchStart, windowBytes, windowEnd, total, feedUrgent)) {
            return;
          }

          const fetchEnd = Math.min(fetchStart + chunkSize, windowEnd);
          await session.requestRange(fetchStart, fetchEnd);
          cachePosition = fetchEnd;
        } else {
          // Full: download every MISSING byte, walking gaps from cachePosition
          // to EOF and wrapping to earlier holes. The walker can't just fetch
          // [cachePosition, +chunk) blindly: the feeder/seek paths redirect
          // cachePosition to fragment starts they need, which usually sit on
          // already-cached bytes - a blind walker then no-ops one chunk per
          // tick, gets redirected again, and livelocks without ever reaching
          // the actual holes. Resolving to the next gap keeps redirects
          // effective (they bias WHERE we look) while guaranteeing progress.
          const ranges = await session.getBufferedRanges();
          const findGap = (from: number): { fromBytes: number; toBytes: number } | null => {
            let pos = from;
            for (const r of ranges) {
              if (r.toBytes <= pos) continue;
              if (r.fromBytes > pos) return { fromBytes: pos, toBytes: r.fromBytes };
              pos = r.toBytes;
              if (pos >= total) return null;
            }
            return pos < total ? { fromBytes: pos, toBytes: total } : null;
          };
          const gap = findGap(Math.min(Math.max(cachePosition, 0), total)) ?? findGap(0);
          if (!gap) {
            stopCacheLoop();
            isCaching = false;
            return;
          }
          const end = Math.min(gap.fromBytes + chunkSize, gap.toBytes);
          await session.requestRange(gap.fromBytes, end);
          cachePosition = end;
        }

        consecutiveCacheErrors = 0;
        tryAutoResizeTee();
        await emitCacheProgress();
      } catch (err) {
        consecutiveCacheErrors++;
        if (!destroyed) {
          emit({
            type: "error",
            error: err instanceof Error ? err : new Error(String(err)),
            phase: "cache",
          });
        }

        if (consecutiveCacheErrors >= MAX_CONSECUTIVE_ERRORS) {
          // Downloading stops here until the app asks again, so this is the
          // record that explains a video that plays only as far as it had got.
          log.error("video.session_failed", {
            reason: "consecutive-download-errors",
            error: asError(err),
            attempt: consecutiveCacheErrors,
            maxAttempts: MAX_CONSECUTIVE_ERRORS,
            message: "downloads stopped; call startCaching() or onPlay() to retry",
          });
          stopCacheLoop();
          isCaching = false;
          setPhase("paused");
          return;
        }

        const delay = Math.min(
          BASE_BACKOFF_MS * Math.pow(2, consecutiveCacheErrors - 1),
          MAX_BACKOFF_MS,
        );
        log.warn("video.prefetch_failed", {
          reason: "download-error",
          error: asError(err),
          attempt: consecutiveCacheErrors,
          maxAttempts: MAX_CONSECUTIVE_ERRORS,
          delayMs: delay,
        });
        backoffTimer = setTimeout(() => { backoffTimer = null; }, delay);
      } finally {
        busy = false;
      }
    }, cacheInterval);
  }

  // Last wall-clock ms a `cacheProgress` actually emitted - the anchor for the
  // subscription-driven producer-cadence gate (design §10).
  let lastCacheProgressEmitMs = 0;
  async function emitCacheProgress(force = false): Promise<void> {
    // Skip the buffered-range computation entirely when nobody is listening -
    // the cache loop calls this every tick, so gating avoids per-tick
    // getBufferedRanges()/getBufferedPercent() work for the common
    // no-subscriber case. (The handle attaches a forwarder only on demand.)
    if (!listeners.get("cacheProgress")?.size) return;
    // Subscription-driven producer cadence: when the finest `everyMs` any live
    // subscriber asked for is coarser than the time since the last emit, skip
    // this tick entirely (no range walk). `force` bypasses for the final
    // prefetch-complete snapshot. `gateMs === 0` (nobody asked) ⇒ every tick,
    // preserving the historical unthrottled behaviour.
    if (!force) {
      const gateMs = config.getCacheProgressGateMs?.() ?? 0;
      if (gateMs > 0) {
        const now = Date.now();
        if (now - lastCacheProgressEmitMs < gateMs) return;
      }
    }
    const total = session.totalSize ?? 0;
    if (total <= 0) return;
    const ranges = await session.getBufferedRanges();
    const percent = await session.getBufferedPercent();
    const cachedBytes = ranges.reduce((s, r) => s + (r.toBytes - r.fromBytes), 0);

    lastCacheProgressEmitMs = Date.now();
    emit({
      type: "cacheProgress",
      cachedBytes,
      totalSize: total,
      percent,
      ranges,
    });
  }

  function teardownMse(): void {
    stopFeedLoop();
    if (mediaSource?.readyState === "open") {
      try {
        if (sourceBuffer) mediaSource.removeSourceBuffer(sourceBuffer);
        mediaSource.endOfStream();
      } catch {
        /* already closed */
      }
    }
    sourceBuffer = null;
    mediaSource = null;
    appendedUpTo = 0;
    initSegmentFed = false;
    nonFastStart = false;
    fmp4Configured = false;
    fragmentedMp4 = false;
    videoSamples = [];
    audioSamples = [];
    videoTrack = null;
    audioTrack = null;
    fragmentPlans = [];
    fedFragments = new Set();
    feedShortOf = null;
    seekBusy = false;
    if (mseUrl) {
      URL.revokeObjectURL(mseUrl);
      mseUrl = null;
    }
  }

  async function attachTo(video: HTMLVideoElement): Promise<void> {
    if (destroyed) throw new Error("VideoSession is destroyed");
    if (isAttached) teardownMse();
    attachedVideo = video;

    return new Promise<void>((resolve, reject) => {
      const ms = new MediaSource();
      mediaSource = ms;
      const objUrl = URL.createObjectURL(ms);
      mseUrl = objUrl;

      ms.addEventListener("sourceopen", () => {
        try {
          if (!MediaSource.isTypeSupported(mimeType)) {
            reject(
              new Error(`MIME type not supported by this browser: ${mimeType}`)
            );
            return;
          }
          const sb = ms.addSourceBuffer(mimeType);
          sourceBuffer = sb;
          appendedUpTo = 0;
          isAttached = true;
          startFeedLoop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });

      ms.addEventListener("error", () => {
        reject(new Error("MediaSource error during setup"));
      });

      video.src = objUrl;
    });
  }

  function startCaching(): void {
    if (destroyed) return;
    isCaching = true;
    consecutiveCacheErrors = 0;

    if ((prefetchBytes || prefetchSeconds) && !prefetchFired) {
      setPhase("prefetching");
      doPrefetch()
        .then(() => {
          if (!destroyed && isCaching) {
            setPhase("streaming");
            startCacheLoop();
          }
        })
        .catch((err) => {
          emit({
            type: "error",
            error: err instanceof Error ? err : new Error(String(err)),
            phase: "cache",
          });
        });
    } else {
      setPhase("streaming");
      startCacheLoop();
    }

    log.debug("video.playback_state", { reason: "caching-started" });
  }

  async function doPrefetch(): Promise<void> {
    let prefetchEnd: number;

    if (prefetchBytes) {
      prefetchEnd = prefetchBytes;
      await session.requestRange(0, prefetchEnd);
    } else {
      // Seconds-based: probe first chunk to discover totalSize + duration,
      // then resolve seconds → bytes and extend the download if needed.
      const probeBytes = Math.max(chunkSize, 64 * 1024);
      await session.requestRange(0, probeBytes);
      const total = session.totalSize ?? 0;

      if (total > 0) {
        try { await session.ensureMoov(); } catch { /* moov unavailable - use probe only */ }
        const resolved = resolveSecondsToBytes(
          prefetchSeconds!,
          total,
          session.tracks,
        );
        prefetchEnd = resolved != null ? Math.max(resolved, probeBytes) : probeBytes;
      } else {
        // Couldn't discover total size - emit ready with what we have.
        prefetchEnd = probeBytes;
      }

      if (prefetchEnd > probeBytes && prefetchEnd <= (session.totalSize ?? prefetchEnd)) {
        await session.requestRange(probeBytes, prefetchEnd);
      }
    }

    const total = session.totalSize ?? 0;
    prefetchFired = true;

    emit({
      type: "prefetchReady",
      cachedBytes: Math.min(prefetchEnd, total || prefetchEnd),
      totalSize: total,
    });

    // Final fast-start snapshot: force past the cadence gate so a coarse
    // subscriber still sees the prefetch-complete buffer state.
    await emitCacheProgress(true);
  }

  function stopCaching(): void {
    isCaching = false;
    stopCacheLoop();
    if (phase === "streaming" || phase === "prefetching") {
      setPhase("paused");
    }
    log.debug("video.playback_state", { reason: "caching-stopped" });
  }

  function onPlay(): void {
    if (destroyed) return;
    setPhase("streaming");
    consecutiveCacheErrors = 0;
    if (!isCaching || !cacheTimer) {
      isCaching = true;
      startCacheLoop();
    }
    log.debug("video.playback_state", { reason: "playing" });
  }

  function onPause(): void {
    if (destroyed) return;
    if (pauseOnPause) {
      stopCacheLoop();
      setPhase("paused");
      log.debug("video.playback_state", {
        reason: "paused",
        message: "downloads paused (pauseOnPause)",
      });
    } else {
      log.debug("video.playback_state", {
        reason: "paused",
        message: "downloads continue in the background",
      });
    }
  }

  /**
   * Drop already-played data behind the playhead from the SourceBuffer so it
   * doesn't grow to the full file size during long playback. Returns `true`
   * if a remove was started (the SourceBuffer is now `updating` - the caller
   * should skip appending this tick; the resulting 'updateend' reschedules
   * the feed loop).
   *
   * For fMP4 we also forget any fragments that fell entirely within the
   * evicted window so a backward seek re-feeds them. Passthrough (WebM) has
   * no fragment table - backward seeks into evicted data are handled by
   * rewinding the sequential feeder in `onSeek()`.
   */
  function evictBackBuffer(sb: SourceBuffer): boolean {
    if (!isFinite(backBufferSec) || backBufferSec <= 0) return false;
    if (sb.updating) return false;
    const now = performance.now();
    if (now - lastEvictMs < EVICT_INTERVAL_MS) return false;

    const cur = attachedVideo?.currentTime ?? 0;
    const removeEnd = cur - backBufferSec;
    if (removeEnd <= 0) return false;

    let bufStart: number;
    try {
      if (sb.buffered.length === 0) return false;
      bufStart = sb.buffered.start(0);
    } catch {
      return false;
    }
    if (removeEnd <= bufStart + 0.1) return false; // nothing meaningful to drop

    lastEvictMs = now;
    try {
      sb.remove(bufStart, removeEnd);
    } catch {
      return false;
    }

    if (!isPassthroughContainer && fmp4Configured) {
      const cutoffFrag = findFragmentForTime(Math.round(removeEnd * 1000));
      for (const fi of Array.from(fedFragments)) {
        if (fi < cutoffFrag) fedFragments.delete(fi);
      }
    }
    return true;
  }

  async function flushSourceBuffer(): Promise<void> {
    const sb = sourceBuffer;
    if (!sb) return;

    if (sb.updating) {
      await new Promise<void>((resolve) => {
        sb.addEventListener("updateend", () => resolve(), { once: true });
      });
    }

    if (sb.buffered.length > 0) {
      const start = sb.buffered.start(0);
      const end = sb.buffered.end(sb.buffered.length - 1);
      sb.remove(start, end);
      await new Promise<void>((resolve) => {
        sb.addEventListener("updateend", () => resolve(), { once: true });
      });
    }
  }

  /**
   * Compute the effective forward buffer length from `timeSec`, merging
   * gaps smaller than MAX_BUFFER_HOLE (hls.js BufferHelper pattern).
   * Returns 0 if `timeSec` is not within any buffered range.
   */
  const MAX_BUFFER_HOLE = 0.5; // seconds - gaps smaller than this are ignored

  function forwardBufferLength(timeSec: number): number {
    const sb = sourceBuffer;
    if (!sb) return 0;
    try {
      const len = sb.buffered.length;
      if (len === 0) return 0;

      // Find the range containing timeSec (or a gap smaller than MAX_BUFFER_HOLE)
      let toBytes = 0;
      let found = false;
      for (let i = 0; i < len; i++) {
        const start = sb.buffered.start(i);
        const end = sb.buffered.end(i);
        if (!found) {
          if (timeSec >= start && timeSec < end) {
            toBytes = end;
            found = true;
          } else if (timeSec < start && (start - timeSec) <= MAX_BUFFER_HOLE) {
            // timeSec is in a small gap just before this range - merge
            toBytes = end;
            found = true;
          }
        } else {
          // Extend through contiguous ranges (merging small gaps)
          if ((start - toBytes) <= MAX_BUFFER_HOLE) {
            toBytes = end;
          } else {
            break;
          }
        }
      }
      return found ? toBytes - timeSec : 0;
    } catch { return 0; }
  }

  /**
   * Check if the SourceBuffer has enough data ahead of the given time.
   * Uses gap-merging so tiny alignment gaps between transmuxed fragments
   * don't cause false negatives.
   */
  function isTimeBuffered(timeSec: number, marginSec = 1.0): boolean {
    return forwardBufferLength(timeSec) >= marginSec;
  }

  /**
   * Find the fragment index whose time range contains the given time.
   */
  function findFragmentForTime(timeMs: number): number {
    if (!fmp4Configured || !videoTrack || videoSamples.length === 0) return 0;
    const targetTsUnits = (timeMs / 1000) * videoTrack.timescale;
    let accTime = 0;
    for (let fi = 0; fi < fragmentPlans.length; fi++) {
      const plan = fragmentPlans[fi];
      let fragDuration = 0;
      for (let si = plan.videoStart; si < plan.videoEnd; si++) {
        fragDuration += videoSamples[si].duration;
      }
      if (accTime + fragDuration > targetTsUnits) return fi;
      accTime += fragDuration;
    }
    return fragmentPlans.length - 1;
  }

  /**
   * Wait for SourceBuffer to finish any pending update.
   */
  function waitForSbIdle(): Promise<void> {
    const sb = sourceBuffer;
    if (!sb || !sb.updating) return Promise.resolve();
    return new Promise<void>((resolve) => {
      sb.addEventListener("updateend", () => resolve(), { once: true });
    });
  }

  /**
   * Directly build and append a single fragment to the SourceBuffer.
   * Returns true if the fragment was successfully appended.
   */
  async function feedFragmentDirectly(fragIdx: number): Promise<boolean> {
    const sb = sourceBuffer;
    const ms = mediaSource;
    if (!sb || !ms || destroyed) return false;
    if (fragIdx >= fragmentPlans.length) return false;
    if (fedFragments.has(fragIdx)) return true; // already fed

    const plan = fragmentPlans[fragIdx];
    const neededRanges = collectSampleRanges(plan);

    for (const r of neededRanges) {
      if (!(await session.hasRange(r.fromBytes, r.toBytes))) return false;
    }

    const trackFragments = await buildTrackFragments(plan);
    if (!trackFragments || destroyed) return false;

    const segment = buildFmp4Segment(fragIdx + 1, trackFragments);

    await waitForSbIdle();
    if (!sourceBuffer || destroyed) return false;

    try {
      sourceBuffer.appendBuffer(segment);
      fedFragments.add(fragIdx);
      await waitForSbIdle();
      return true;
    } catch (err: unknown) {
      const memberId = `fragment:${fragIdx}`;
      if ((err as { name?: string } | undefined)?.name === "QuotaExceededError") {
        log.warn("video.append_failed", {
          memberId,
          reason: "quota-exceeded",
          message: "flushing already-played data to make room",
        });
        try {
          await flushSourceBuffer();
          initSegmentFed = false;
          fedFragments.clear();
        } catch (flushErr) {
          // Now there is no room and no way to make room: playback will not
          // advance. Previously this returned false in silence.
          log.warn("video.append_failed", {
            memberId,
            reason: "flush-failed",
            error: asError(flushErr),
          });
        }
      } else {
        // A segment the decoder rejected outright - a truncated range, a
        // codec mismatch. The caller only sees `false`, so without this the
        // video simply stops with nothing said.
        log.warn("video.append_failed", {
          memberId,
          reason: "rejected",
          error: asError(err),
        });
      }
      return false;
    }
  }

  /**
   * Called when the playhead moves to a new position (user scrub, click,
   * or stall/waiting). The buffer-window feed loop will naturally pick up
   * the new position, but we also do eager work here:
   *   1. Reopen the MediaSource if it was "ended"
   *   2. Redirect the cache loop to the seek target
   *   3. Eagerly fetch + directly append the target fragment(s) so Chrome
   *      gets data as fast as possible (bypass the feed loop interval)
   */
  function onSeek(timeMs: number): void {
    if (destroyed) return;

    // If the SourceBuffer already has enough data ahead, this is a no-op.
    // The stall detector and the <video> 'waiting' handler both call onSeek
    // repeatedly at the same stuck position (e.g. when Chrome throttles an
    // offscreen video), so only surface the no-op event once per position to
    // avoid flooding listeners with duplicate seekStart/seekComplete events.
    if (isTimeBuffered(timeMs / 1000)) {
      if (Math.abs(timeMs - lastNoopSeekMs) >= 250) {
        lastNoopSeekMs = timeMs;
        emit({ type: "seekStart", timeMs, byteOffset: 0 });
        emit({ type: "seekComplete", timeMs, byteOffset: 0, fromCache: true });
      }
      return;
    }
    lastNoopSeekMs = Number.NEGATIVE_INFINITY;

    // Sequential passthrough (WebM, or already-fragmented MP4) has no
    // random-access fragment/cluster index we parse, so we can't jump to an
    // arbitrary byte. The feeder is strictly sequential:
    //   - target ahead of the buffer → the forward feed loop streams up to it
    //   - target behind the buffered window (evicted by back-buffer eviction)
    //     → rewind the sequential feeder so it re-streams from the top.
    // No events are emitted here (the feed loop drives playback) which also
    // avoids spam from the stall detector / 'waiting' hammering onSeek.
    if (isPassthroughContainer || fragmentedMp4) {
      const targetSec = timeMs / 1000;
      let bufStart = 0;
      try {
        if (sourceBuffer && sourceBuffer.buffered.length > 0) {
          bufStart = sourceBuffer.buffered.start(0);
        }
      } catch { /* buffered access can throw */ }
      if (targetSec < bufStart && appendedUpTo !== 0) {
        appendedUpTo = 0;
        cachePosition = 0;
        rangeStore.setReadCursor(cacheKey, 0);
        if (isCaching && !destroyed && !cacheTimer) {
          consecutiveCacheErrors = 0;
          startCacheLoop();
        }
        if (isAttached && sourceBuffer && mediaSource?.readyState === "open" && !feedTimer) {
          startFeedLoop();
        }
      }
      // Emit (deduped) so consumers still get seek feedback, without the
      // spam from stall/'waiting' hammering onSeek at the same position.
      if (Math.abs(timeMs - lastNoopSeekMs) >= 250) {
        lastNoopSeekMs = timeMs;
        emit({ type: "seekStart", timeMs, byteOffset: 0 });
        emit({ type: "seekComplete", timeMs, byteOffset: 0, fromCache: true });
      }
      return;
    }

    // Serialise - only one seek runs at a time; latest wins
    if (seekBusy) {
      pendingSeekMs = timeMs;
      return;
    }
    doSeek(timeMs);
  }

  function doSeek(timeMs: number): void {
    seekBusy = true;
    pendingSeekMs = null;
    // The fragment the feeder was short of is no longer the one playback
    // waits on. Left set, it would keep widening the window towards a
    // position nobody is at any more.
    feedShortOf = null;

    (async () => {
      emit({ type: "seekStart", timeMs, byteOffset: 0 });
      const targetFragment = findFragmentForTime(timeMs);
      log.debug("video.seek", { positionMs: timeMs, memberId: `fragment:${targetFragment}` });

      // Reopen "ended" MediaSource so we can append out-of-order fragments
      if (mediaSource?.readyState === "ended") {
        try {
          await waitForSbIdle();
          mediaSource.duration = mediaSource.duration;
          await waitForSbIdle();
        } catch (err) {
          // Best-effort: reopening an ended MediaSource lets us append the
          // seeked-to fragments. If it refuses, the seek still proceeds and the
          // player may simply not move - which is impossible to work out from
          // silence.
          log.debug("video.seek", { positionMs: timeMs, reason: "reopen-ended-failed", error: asError(err) });
        }
      }

      // Eagerly fetch + feed the target and the next fragment
      const fragEnd = Math.min(targetFragment + 3, fragmentPlans.length);
      for (let fi = targetFragment; fi < fragEnd; fi++) {
        if (destroyed) break;
        const plan = fragmentPlans[fi];
        const ranges = collectSampleRanges(plan);

        // Fetch any uncached byte ranges
        for (const r of ranges) {
          if (destroyed) break;
          if (!(await session.hasRange(r.fromBytes, r.toBytes))) {
            try {
              await session.requestRange(r.fromBytes, r.toBytes);
            } catch (err) {
              log.warn("video.member_failed", {
                memberId: `fragment:${fi}`,
                error: asError(err),
              });
            }
          }
        }

        // Directly append if data arrived
        if (!destroyed) {
          const ok = await feedFragmentDirectly(fi);
          if (ok) {
            log.trace("video.fragment_appended", { memberId: `fragment:${fi}` });
          } else {
            break; // data didn't arrive, stop
          }
        }
      }

      // Redirect the cache loop to continue from the seek region
      if (fmp4Configured && targetFragment < fragmentPlans.length) {
        const ranges = collectSampleRanges(fragmentPlans[targetFragment]);
        if (ranges.length > 0) {
          cachePosition = ranges[0].fromBytes;
        }
      }

      // Ensure both loops are running
      if (isCaching && !destroyed) {
        consecutiveCacheErrors = 0;
        if (!cacheTimer) startCacheLoop();
      }
      if (isAttached && sourceBuffer && !destroyed) {
        if (mediaSource?.readyState === "open" && !feedTimer) {
          startFeedLoop();
        }
      }

      seekBusy = false;
      emit({ type: "seekComplete", timeMs, byteOffset: 0, fromCache: true });

      // Process the latest queued seek
      if (pendingSeekMs !== null) {
        const next = pendingSeekMs;
        pendingSeekMs = null;
        if (isTimeBuffered(next / 1000)) {
          emit({ type: "seekStart", timeMs: next, byteOffset: 0 });
          emit({ type: "seekComplete", timeMs: next, byteOffset: 0, fromCache: true });
        } else {
          doSeek(next);
        }
      }
    })().catch((err) => {
      seekBusy = false;
      emit({
        type: "error",
        error: err instanceof Error ? err : new Error(String(err)),
        phase: "cache",
      });
    });
  }

  function destroy(): void {
    destroyed = true;
    stopCaching();
    clearBackoff();
    teardownMse();
    session.abort();
    listeners.clear();
    tee.clear(cacheKey);
    log.debug("video.session_closed", { durationMs: Date.now() - openedAt });
  }

  return {
    attachTo,
    startCaching,
    stopCaching,
    onSeek,
    onPlay,
    onPause,
    destroy,
    on,
    get objectUrl() {
      return mseUrl;
    },
    get caching() {
      return isCaching;
    },
    get attached() {
      return isAttached;
    },
    get phase() {
      return phase;
    },
    get session() {
      return session;
    },
  };
}
