import type { Fetcher, ByteRange, CacheStrategy } from "../types.js";
import type { CacheEventEmitter } from "../event-emitter.js";
import { RangeStore } from "../range-store.js";
import { RangeMap } from "../range-map.js";
import { fetchRange, probeRangeSupport } from "../range-fetch.js";
import {
  detectLayout,
  parseMoov,
  findNearestKeyframe,
  computeSeekRange,
} from "./mp4-parser.js";
import type { Mp4TrackInfo, Mp4Layout } from "./mp4-parser.js";
import { createNamespacedLogger } from "../log.js";

const log = createNamespacedLogger("streaming");

export interface StreamingCacheConfig {
  prefetchWindowMs?: number;
  probeSize?: number;
  warnOnSlowStart?: boolean;
  /** Called when a streaming session is created or when totalSize is discovered.
   *  Allows the caller to register the entry in a metadata store. */
  onMetadataUpdate?: (key: string, url: string, totalSize: number | null) => void;
  /** Called when a chunk of data has been written to the range store.
   *  Allows the caller to keep an in-memory copy for low-latency reads. */
  onChunkReceived?: (offset: number, data: ArrayBuffer) => void;
  /** Cache strategy. When "cache-only", network fetches for missing ranges are skipped (offline mode). */
  strategy?: CacheStrategy;
}

export interface StreamingSession {
  /** The cache key for this resource. */
  key: string;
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
  /** Get current buffered ranges. */
  getBufferedRanges(): Promise<ByteRange[]>;
  /** Get buffered percentage. */
  getBufferedPercent(): Promise<number>;
  /** Request bytes for a time position (keyframe-aligned if possible). */
  requestForTime(timeMs: number, prefetchMs?: number): Promise<void>;
  /** Request a specific byte range. */
  requestRange(start: number, end: number): Promise<void>;
  /** Check if a byte range is fully cached. */
  hasRange(start: number, end: number): Promise<boolean>;
  /** Read cached bytes. */
  readRange(start: number, end: number): Promise<ArrayBuffer | null>;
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
  key: string,
  url: string,
  rangeStore: RangeStore,
  fetcher: Fetcher,
  emitter: CacheEventEmitter,
  config: StreamingCacheConfig = {}
): StreamingSession {
  const {
    prefetchWindowMs = 10_000,
    probeSize = 32 * 1024,
    warnOnSlowStart = false,
    onMetadataUpdate,
    onChunkReceived,
    strategy,
  } = config;
  const cacheOnly = strategy === "cache-only";

  // Register the entry immediately (totalSize unknown at this point)
  onMetadataUpdate?.(key, url, null);

  let totalSize: number | null = null;
  let supportsRanges = false;
  let layout: Mp4Layout | null = null;
  let tracks: Mp4TrackInfo[] = [];
  let fastStart = true;
  let probed = false;
  let moovParsed = false;
  let controller = new AbortController();

  async function probe(): Promise<void> {
    if (probed) return;

    if (cacheOnly) {
      probed = true;
      log.debug("cache-only mode — skipping probe for", url);
      return;
    }

    const result = await probeRangeSupport(url, fetcher, controller.signal);
    totalSize = result.totalSize;
    supportsRanges = result.supportsRanges;

    if (supportsRanges && totalSize) {
      // Fetch the first chunk to detect MP4 layout
      const probeResult = await fetchRange(
        url, 0, Math.min(probeSize, totalSize), fetcher,
        { signal: controller.signal }
      );

      await rangeStore.writeRange(key, 0, probeResult.data);
      onChunkReceived?.(0, probeResult.data);

      if (probeResult.totalSize) {
        totalSize = probeResult.totalSize;
      }

      layout = detectLayout(probeResult.data);
      fastStart = layout.moovFirst;

      if (!fastStart && warnOnSlowStart) {
        log.warn(
          `moov atom is not at file start for "${url}".`,
          "Consider re-encoding with -movflags +faststart for optimal streaming."
        );
      }
    }

    probed = true;

    if (totalSize != null) {
      onMetadataUpdate?.(key, url, totalSize);
    }
  }

  async function ensureMoov(): Promise<void> {
    if (moovParsed || !layout?.moov) return;
    if (!supportsRanges) return;

    const moovBox = layout.moov;
    const moovStart = moovBox.offset;
    const moovEnd = moovBox.offset + moovBox.size;

    const rangeMap = await rangeStore.getRangeMap(key);
    if (!rangeMap.contains(moovStart, moovEnd)) {
      const moovResult = await fetchRange(
        url, moovStart, moovEnd, fetcher,
        { signal: controller.signal }
      );

      await rangeStore.writeRange(key, moovBox.offset, moovResult.data);
      onChunkReceived?.(moovBox.offset, moovResult.data);

      // Use the data we already have in hand — no storage round-trip
      tracks = parseMoov(moovResult.data, moovStart);
      moovParsed = true;
      return;
    }

    // Moov was already cached (e.g. sequential download reached it);
    // readRange will hit the tee buffer if available.
    const moovData = await rangeStore.readRange(key, moovStart, moovEnd);
    if (moovData) {
      tracks = parseMoov(moovData, moovStart);
      moovParsed = true;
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
        await requestRange(range.start, range.end);
        return;
      }
    }

    // Fallback: byte-offset estimation based on time position
    if (totalSize) {
      const durationMs = getDurationMs();
      if (durationMs > 0) {
        const bytesPerMs = totalSize / durationMs;
        const start = Math.floor(timeMs * bytesPerMs);
        const end = Math.min(
          Math.ceil((timeMs + windowMs) * bytesPerMs),
          totalSize
        );
        await requestRange(start, end);
      }
    }
  }

  async function requestRange(start: number, end: number): Promise<void> {
    await probe();

    if (cacheOnly) {
      const missing = await rangeStore.getMissing(key, start, end);
      if (missing.length > 0) {
        log.warn(
          `cache-only: ${missing.length} gap(s) in range ${start}-${end} — returning cached data only`
        );
      }
      return;
    }

    if (!supportsRanges) {
      // Server doesn't support ranges — plain GET for the entire file
      const response = await fetcher(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`[MediaCache] Full fetch failed: HTTP ${response.status} for "${url}"`);
      }
      const data = await response.arrayBuffer();
      totalSize = data.byteLength;
      await rangeStore.writeRange(key, 0, data);
      onChunkReceived?.(0, data);
      onMetadataUpdate?.(key, url, totalSize);
      return;
    }

    const missing = await rangeStore.getMissing(key, start, end);
    if (missing.length === 0) return;

    let consecutiveErrors = 0;
    const MAX_RANGE_RETRIES = 3;

    for (const gap of missing) {
      if (controller.signal.aborted) return;

      try {
        const result = await fetchRange(url, gap.start, gap.end, fetcher, {
          signal: controller.signal,
        });
        await rangeStore.writeRange(key, result.start, result.data);
        onChunkReceived?.(result.start, result.data);
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors++;
        log.warn(
          `Range fetch failed for gap ${gap.start}-${gap.end}:`,
          String(err),
          `(attempt ${consecutiveErrors}/${MAX_RANGE_RETRIES})`
        );
        if (consecutiveErrors >= MAX_RANGE_RETRIES) {
          throw err;
        }
      }
    }
  }

  async function getBufferedRanges(): Promise<ByteRange[]> {
    const map = await rangeStore.getRangeMap(key);
    return map.getAll();
  }

  async function getBufferedPercent(): Promise<number> {
    if (!totalSize || totalSize <= 0) return 0;
    const map = await rangeStore.getRangeMap(key);
    return map.getPercent(totalSize);
  }

  async function hasRange(start: number, end: number): Promise<boolean> {
    const map = await rangeStore.getRangeMap(key);
    return map.contains(start, end);
  }

  async function readRange(start: number, end: number): Promise<ArrayBuffer | null> {
    return rangeStore.readRange(key, start, end);
  }

  async function isComplete(): Promise<boolean> {
    if (!totalSize) return false;
    return rangeStore.isComplete(key, totalSize);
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
    key,
    get totalSize() { return totalSize; },
    get supportsRanges() { return supportsRanges; },
    get layout() { return layout; },
    get tracks() { return tracks; },
    get fastStart() { return fastStart; },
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
