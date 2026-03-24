import type { Fetcher, StorageAdapter, ByteRange } from "../types.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { RangeStore } from "../range-store.js";
import { createStreamingSession } from "./streaming-cache.js";
import type { StreamingSession, StreamingCacheConfig } from "./streaming-cache.js";
import { createNamespacedLogger } from "../log.js";

const log = createNamespacedLogger("video-session");

export type VideoSessionPhase = "idle" | "prefetching" | "streaming" | "paused" | "complete";

export interface VideoSessionConfig {
  storage: StorageAdapter;
  fetcher?: Fetcher;
  mimeType: string;
  cacheKey?: string;
  chunkSize?: number;
  feedInterval?: number;
  cacheInterval?: number;
  /** Initial bytes to prefetch before playback (default: full sequential). Set to e.g. 1MB for fast start. */
  initialChunkSize?: number;
  /** Stop downloading when user pauses (default: false — continues in background). */
  pauseOnPause?: boolean;
  /** Called when a streaming session is created or when totalSize is discovered. */
  onMetadataUpdate?: StreamingCacheConfig["onMetadataUpdate"];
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

type EventMap = {
  cacheProgress: CacheProgressEvent;
  feedProgress: FeedProgressEvent;
  complete: CompleteEvent;
  error: ErrorEvent;
  seekStart: SeekStartEvent;
  seekComplete: SeekCompleteEvent;
  prefetchReady: PrefetchReadyEvent;
  phaseChange: PhaseChangeEvent;
};

type VideoEventListener<T extends VideoSessionEvent> = (event: T) => void;

export interface VideoSession {
  attachTo(video: HTMLVideoElement): Promise<void>;
  startCaching(): void;
  stopCaching(): void;
  onSeek(timeMs: number): void;
  onPlay(): void;
  onPause(): void;
  destroy(): void;

  on<K extends keyof EventMap>(
    type: K,
    listener: VideoEventListener<EventMap[K]>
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
 * High-level video session with integrated MSE (MediaSource Extensions).
 *
 * Encapsulates streaming cache session + MSE SourceBuffer management.
 * The consumer creates a session, attaches it to a `<video>` element,
 * starts caching, and the video plays while downloading.
 *
 * ```ts
 * const vs = createVideoSession(url, {
 *   storage: new IndexedDBStorageAdapter(),
 *   mimeType: 'video/webm; codecs="vp9"',
 * });
 * await vs.attachTo(document.getElementById("player"));
 * vs.startCaching();
 * // video plays while cache fills
 * ```
 */
export function createVideoSession(
  url: string,
  config: VideoSessionConfig
): VideoSession {
  const {
    storage,
    fetcher = globalFetch(),
    mimeType,
    cacheKey = url,
    chunkSize = 128 * 1024,
    feedInterval = 80,
    cacheInterval = 120,
    initialChunkSize,
    pauseOnPause = false,
  } = config;

  if (typeof MediaSource === "undefined") {
    throw new Error(
      "createVideoSession requires MediaSource API (browser only). " +
        "Use createStreamingSession for non-browser environments."
    );
  }

  // In-memory tee buffer: holds recently-received network data so the feed
  // loop can read it without a round-trip through IndexedDB / disk.
  let teeBuf: Uint8Array | null = null;
  let teeBufStart = 0;
  let teeBufLen = 0;
  const TEE_CAPACITY = 2 * 1024 * 1024; // 2 MB, matches C++ default

  function teeWrite(offset: number, data: ArrayBuffer): void {
    const src = new Uint8Array(data);
    if (!teeBuf) teeBuf = new Uint8Array(TEE_CAPACITY);

    if (teeBufLen === 0) {
      teeBufStart = offset;
      const toCopy = Math.min(src.length, TEE_CAPACITY);
      teeBuf.set(src.subarray(0, toCopy));
      teeBufLen = toCopy;
      return;
    }

    const bufEnd = teeBufStart + teeBufLen;

    // Gap — reset
    if (offset > bufEnd) {
      teeBufStart = offset;
      teeBufLen = 0;
      const toCopy = Math.min(src.length, TEE_CAPACITY);
      teeBuf.set(src.subarray(0, toCopy));
      teeBufLen = toCopy;
      return;
    }

    // Already covered
    if (offset + src.length <= bufEnd) return;

    // Append new bytes
    const newStart = Math.max(offset, bufEnd);
    const appendOff = newStart - offset;
    const appendLen = offset + src.length - newStart;
    const spaceNeeded = teeBufLen + appendLen;

    if (spaceNeeded > TEE_CAPACITY) {
      const evict = spaceNeeded - TEE_CAPACITY;
      if (evict >= teeBufLen) {
        teeBufStart = newStart;
        teeBufLen = 0;
      } else {
        teeBuf.copyWithin(0, evict, teeBufLen);
        teeBufStart += evict;
        teeBufLen -= evict;
      }
    }

    teeBuf.set(src.subarray(appendOff, appendOff + appendLen), teeBufLen);
    teeBufLen += appendLen;
  }

  function teeRead(start: number, end: number): ArrayBuffer | null {
    if (!teeBuf || teeBufLen === 0) return null;
    const bufEnd = teeBufStart + teeBufLen;
    if (start < teeBufStart || end > bufEnd) return null;
    const off = start - teeBufStart;
    return teeBuf.slice(off, off + (end - start)).buffer;
  }

  function teeReset(): void {
    teeBufStart = 0;
    teeBufLen = 0;
  }

  const rangeStore = new RangeStore(storage);
  const emitter = new CacheEventEmitter();
  const session = createStreamingSession(
    cacheKey,
    url,
    rangeStore,
    fetcher,
    emitter,
    {
      onMetadataUpdate: config.onMetadataUpdate,
      onChunkReceived: teeWrite,
    }
  );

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

  function setPhase(newPhase: VideoSessionPhase): void {
    if (phase === newPhase) return;
    const from = phase;
    phase = newPhase;
    emit({ type: "phaseChange", from, to: newPhase });
  }

  function emit<K extends keyof EventMap>(event: EventMap[K]): void {
    const set = listeners.get(event.type);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch (err) {
        log.warn("Event listener error:", String(err));
      }
    }
  }

  function on<K extends keyof EventMap>(
    type: K,
    listener: VideoEventListener<EventMap[K]>
  ): () => void {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  function stopFeedLoop(): void {
    if (feedTimer) {
      clearInterval(feedTimer);
      feedTimer = null;
    }
  }

  function startFeedLoop(): void {
    stopFeedLoop();

    feedTimer = setInterval(async () => {
      const sb = sourceBuffer;
      const ms = mediaSource;
      if (!sb || !ms || sb.updating) return;
      if (ms.readyState !== "open") return;

      const total = session.totalSize ?? 0;
      const from = appendedUpTo;

      if (total > 0 && from >= total) {
        try {
          ms.endOfStream();
        } catch {
          /* already ended */
        }
        stopFeedLoop();
        emit({ type: "complete", totalSize: total });
        return;
      }

      const ranges = await session.getBufferedRanges();
      const covering = ranges.find((r) => r.start <= from && r.end > from);
      if (!covering) return;

      const chunkEnd = Math.min(covering.end, from + chunkSize);
      if (chunkEnd <= from) return;

      // Try in-memory tee buffer first (avoids IndexedDB round-trip)
      let data = teeRead(from, chunkEnd);
      if (!data) {
        data = await session.readRange(from, chunkEnd);
      }
      if (!data || data.byteLength === 0) return;

      try {
        sb.appendBuffer(data);
        appendedUpTo = chunkEnd;
        emit({
          type: "feedProgress",
          appendedUpTo: chunkEnd,
          totalSize: total,
        });
      } catch (err) {
        emit({
          type: "error",
          error: err instanceof Error ? err : new Error(String(err)),
          phase: "feed",
        });
      }
    }, feedInterval);
  }

  function stopCacheLoop(): void {
    if (cacheTimer) {
      clearInterval(cacheTimer);
      cacheTimer = null;
    }
  }

  function startCacheLoop(): void {
    stopCacheLoop();

    let busy = false;
    cacheTimer = setInterval(async () => {
      if (busy) return;
      busy = true;

      try {
        let total = session.totalSize ?? 0;

        if (total === 0) {
          await session.requestRange(0, chunkSize);
          total = session.totalSize ?? 0;
          if (total > 0) cachePosition = Math.min(chunkSize, total);
          await emitCacheProgress();
          return;
        }

        if (cachePosition >= total) {
          stopCacheLoop();
          isCaching = false;
          return;
        }

        const end = Math.min(cachePosition + chunkSize, total);
        await session.requestRange(cachePosition, end);
        cachePosition = end;
        await emitCacheProgress();
      } catch (err) {
        if (!destroyed) {
          emit({
            type: "error",
            error: err instanceof Error ? err : new Error(String(err)),
            phase: "cache",
          });
        }
      } finally {
        busy = false;
      }
    }, cacheInterval);
  }

  async function emitCacheProgress(): Promise<void> {
    const total = session.totalSize ?? 0;
    if (total <= 0) return;
    const ranges = await session.getBufferedRanges();
    const percent = await session.getBufferedPercent();
    const cachedBytes = ranges.reduce((s, r) => s + (r.end - r.start), 0);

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
    if (mseUrl) {
      URL.revokeObjectURL(mseUrl);
      mseUrl = null;
    }
  }

  async function attachTo(video: HTMLVideoElement): Promise<void> {
    if (destroyed) throw new Error("VideoSession is destroyed");
    if (isAttached) teardownMse();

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

    if (initialChunkSize && !prefetchFired) {
      setPhase("prefetching");
      doPrefetch().catch((err) => {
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

    log.debug("Caching started for", url);
  }

  async function doPrefetch(): Promise<void> {
    const prefetchEnd = initialChunkSize!;
    await session.requestRange(0, prefetchEnd);

    const total = session.totalSize ?? 0;
    prefetchFired = true;

    emit({
      type: "prefetchReady",
      cachedBytes: Math.min(prefetchEnd, total || prefetchEnd),
      totalSize: total,
    });

    await emitCacheProgress();
  }

  function stopCaching(): void {
    isCaching = false;
    stopCacheLoop();
    if (phase === "streaming" || phase === "prefetching") {
      setPhase("paused");
    }
    log.debug("Caching stopped for", url);
  }

  function onPlay(): void {
    if (destroyed) return;
    setPhase("streaming");
    if (isCaching && !cacheTimer) {
      startCacheLoop();
    }
    log.debug("Play detected, phase → streaming");
  }

  function onPause(): void {
    if (destroyed) return;
    if (pauseOnPause) {
      stopCacheLoop();
      setPhase("paused");
      log.debug("Pause detected, downloads paused (pauseOnPause=true)");
    } else {
      log.debug("Pause detected, downloads continue in background");
    }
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

  function onSeek(timeMs: number): void {
    (async () => {
      const byteOffset = await session.getByteOffsetForTime(timeMs);
      const seekByte = byteOffset ?? 0;

      emit({ type: "seekStart", timeMs, byteOffset: seekByte });
      teeReset();
      log.debug(`Seek to ${timeMs}ms → byte offset ${seekByte}`);

      const alreadyCached = await session.hasRange(
        seekByte,
        Math.min(seekByte + chunkSize, session.totalSize ?? seekByte + chunkSize)
      );

      try {
        await flushSourceBuffer();
      } catch (err) {
        log.warn("SourceBuffer flush failed:", String(err));
      }

      appendedUpTo = seekByte;

      cachePosition = seekByte;
      if (isCaching) {
        startCacheLoop();
      }

      if (!alreadyCached) {
        await session.requestForTime(timeMs);
      }

      emit({ type: "seekComplete", timeMs, byteOffset: seekByte, fromCache: alreadyCached });
    })().catch((err) => {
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
    teardownMse();
    session.abort();
    listeners.clear();
    teeBuf = null;
    teeBufLen = 0;
    log.debug("VideoSession destroyed for", url);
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
