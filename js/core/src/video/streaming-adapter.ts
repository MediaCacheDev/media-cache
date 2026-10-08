import type { ByteRange, Fetcher, StorageAdapter } from "../types.js";
import type { CacheEventEmitter } from "../event-emitter.js";
import { RangeStore } from "../range-store.js";
import { TeeBuffer, computeTeeCapacity } from "../tee-buffer.js";
import { createStreamingSession } from "./streaming-cache.js";
import type { StreamingSession, StreamingCacheConfig } from "./streaming-cache.js";
import { AdapterEventEmitter } from "./adapter-events.js";
import type {
  AdapterEvent,
  AdapterEventListener,
  AdapterEventType,
} from "./adapter-events.js";
import { mapBytesToTimeline, getTrackDurationMs } from "./buffer-timeline.js";
import type { TimelineRange } from "./buffer-timeline.js";
import { asError } from "../errors.js";
import { silentLog } from "../logging/index.js";

export interface StreamingAdapterConfig extends StreamingCacheConfig {
  prefetchWindowMs?: number;
  pauseDownloadOnPause?: boolean;
  /** Initial tee buffer capacity in bytes (default 2 MB). Auto-resizes after metadata. */
  teeCapacity?: number;
  /** Seconds of video the tee should hold after auto-resize (default 4). */
  teeSeconds?: number;
  /** Pass a pre-created TeeBuffer instead of creating a new one internally. */
  teeBuffer?: TeeBuffer;
}

export interface StreamingPlayerAdapter {
  /** Local URI or original URL - the player consumes this. */
  getStreamUri(): string;
  /** Byte ranges that are currently cached. */
  getBufferedRanges(): Promise<ByteRange[]>;
  /** Percentage of file cached (0-100). */
  getBufferedPercent(): Promise<number>;
  /** Cached ranges mapped to video timeline positions (for buffer bar rendering). */
  getBufferedTimeline(): Promise<TimelineRange[]>;
  /** Player is playing at this time position. Triggers sliding prefetch. */
  onPlay(currentTimeMs: number): void;
  /** Player paused. Optionally stops prefetching. */
  onPause(): void;
  /** Player seeked. Triggers targeted range fetch around seek target. */
  onSeek(targetTimeMs: number): Promise<void>;
  /** Player requests a specific byte range. */
  onBufferRequest(range: ByteRange): Promise<void>;
  /** Playback ended. */
  onPlaybackEnd(): void;
  /** Player error. */
  onError(error: Error): void;
  /** Subscribe to adapter events (bufferProgress, seekReady, etc). */
  on<T extends AdapterEvent>(
    type: T["type"],
    listener: AdapterEventListener<T>
  ): () => void;
  /** Tear down the session. */
  destroy(): void;
  /** The underlying streaming session for advanced use. */
  session: StreamingSession;
}

/**
 * Create a streaming player adapter that uses range requests
 * and keyframe-aligned fetching for efficient video playback.
 *
 * The adapter speaks in BOTH directions:
 * - Player → Adapter: onPlay, onPause, onSeek, onBufferRequest
 * - Adapter → Player: bufferProgress, seekReady, streamReady, downloadComplete
 */
export function createStreamingAdapter(
  cacheKey: string,
  url: string,
  storage: StorageAdapter,
  fetcher: Fetcher,
  emitter: CacheEventEmitter,
  config: StreamingAdapterConfig = {}
): StreamingPlayerAdapter {
  const {
    prefetchWindowMs = 10_000,
    pauseDownloadOnPause = true,
    teeCapacity,
    teeSeconds,
  } = config;

  const log = config.log ?? silentLog;
  const tee = config.teeBuffer ?? new TeeBuffer(
    { defaultCapacity: teeCapacity ?? 2 * 1024 * 1024 },
    log,
  );
  const rangeStore = new RangeStore(storage, tee, {}, log);
  let teeResized = false;

  const session = createStreamingSession(
    cacheKey, url, rangeStore, fetcher, emitter, config
  );
  const adapterEmitter = new AdapterEventEmitter();

  let paused = false;
  let prefetchFailures = 0;
  let currentTimeMs = 0;
  let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  let streamReady = false;

  function tryAutoResizeTee(): void {
    if (teeResized) return;
    const total = session.totalSize;
    if (!total || total <= 0) return;
    for (const t of session.tracks) {
      if (t.duration > 0 && t.timescale > 0) {
        const durationMs = Math.round((t.duration / t.timescale) * 1000);
        tee.resize(cacheKey, computeTeeCapacity(total, durationMs, {
          teeSeconds: teeSeconds ?? 4,
        }));
        teeResized = true;
        return;
      }
    }
  }

  function updateReadCursor(timeMs: number): void {
    session.getByteOffsetForTime(timeMs).then((byteOffset) => {
      if (byteOffset != null) {
        rangeStore.setReadCursor(cacheKey, byteOffset);
      }
    }).catch(() => {});
  }

  function getStreamUri(): string {
    return url;
  }

  function onPlay(timeMs: number): void {
    currentTimeMs = timeMs;
    paused = false;
    updateReadCursor(timeMs);
    schedulePrefetch();
  }

  function onPause(): void {
    paused = true;
    if (pauseDownloadOnPause && prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
  }

  async function onSeek(targetTimeMs: number): Promise<void> {
    currentTimeMs = targetTimeMs;
    updateReadCursor(targetTimeMs);

    try {
      await session.requestForTime(targetTimeMs, prefetchWindowMs);
      tryAutoResizeTee();

      adapterEmitter.emit({
        type: "seekReady",
        timeMs: targetTimeMs,
        byteOffset: 0,
      });
    } catch (err) {
      adapterEmitter.emit({
        type: "error",
        error: err instanceof Error ? err : new Error(String(err)),
        recoverable: true,
      });
    }

    await emitBufferProgress();
  }

  async function onBufferRequest(range: ByteRange): Promise<void> {
    try {
      await session.requestRange(range.fromBytes, range.toBytes);
    } catch (err) {
      adapterEmitter.emit({
        type: "stalled",
        timeMs: currentTimeMs,
        missingRange: range,
      });
    }

    await emitBufferProgress();
  }

  function onPlaybackEnd(): void {
    paused = true;
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
  }

  function onError(error: Error): void {
    adapterEmitter.emit({
      type: "error",
      error,
      recoverable: false,
    });
  }

  function on<T extends AdapterEvent>(
    type: T["type"],
    listener: AdapterEventListener<T>
  ): () => void {
    return adapterEmitter.on(type, listener);
  }

  function destroy(): void {
    session.abort();
    tee.clear(cacheKey);
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    adapterEmitter.removeAllListeners();
  }

  function computeTimeline(ranges: ByteRange[]): TimelineRange[] {
    const totalSize = session.totalSize;
    if (!totalSize || session.tracks.length === 0) return [];
    const durationMs = getTrackDurationMs(session.tracks);
    if (durationMs <= 0) return [];
    const keyframes = session.tracks[0]?.keyframes;
    // The track duration comes off the moov in milliseconds; the mapper takes
    // seconds, like everything else on the seconds side of the API.
    return mapBytesToTimeline(ranges, totalSize, durationMs / 1000, keyframes);
  }

  async function getBufferedTimeline(): Promise<TimelineRange[]> {
    const ranges = await session.getBufferedRanges();
    return computeTimeline(ranges);
  }

  async function emitBufferProgress(): Promise<void> {
    const ranges = await session.getBufferedRanges();
    const percent = await session.getBufferedPercent();
    const totalSize = session.totalSize;
    const timeline = computeTimeline(ranges);

    adapterEmitter.emit({
      type: "bufferProgress",
      bufferedRanges: ranges,
      bufferedPercent: percent,
      totalSize,
      newRange: ranges[ranges.length - 1] ?? { fromBytes: 0, toBytes: 0 },
      bufferedTimeline: timeline,
    });

    if (!streamReady && ranges.length > 0) {
      streamReady = true;
      adapterEmitter.emit({
        type: "streamReady",
        uri: url,
        initialBufferedPercent: percent,
      });
    }

    if (totalSize && percent >= 1) {
      adapterEmitter.emit({
        type: "downloadComplete",
        totalSize,
        uri: url,
      });
    }
  }

  function schedulePrefetch(): void {
    if (paused) return;
    if (prefetchTimer) clearTimeout(prefetchTimer);

    prefetchTimer = setTimeout(async () => {
      if (paused) return;
      try {
        await session.requestForTime(currentTimeMs, prefetchWindowMs);
        tryAutoResizeTee();
        await emitBufferProgress();
      } catch (err) {
        // The loop retries every second, so reporting each failure at `warn`
        // would fill the log at one record per second. The first failure of a
        // session is the one that matters; the rest are detail.
        if (prefetchFailures++ === 0) {
          log.warn("video.prefetch_failed", {
            cacheKey: cacheKey,
            reason: "background-pass",
            error: asError(err),
          });
        } else {
          log.debug("video.prefetch_failed", {
            cacheKey: cacheKey,
            reason: "background-pass",
            attempt: prefetchFailures,
            error: asError(err),
          });
        }
      }
      if (!paused) schedulePrefetch();
    }, 1000);
  }

  return {
    getStreamUri,
    getBufferedRanges: () => session.getBufferedRanges(),
    getBufferedPercent: () => session.getBufferedPercent(),
    getBufferedTimeline,
    onPlay,
    onPause,
    onSeek,
    onBufferRequest,
    onPlaybackEnd,
    onError,
    on,
    destroy,
    session,
  };
}
