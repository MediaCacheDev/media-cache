import type { MediaCache, CacheRequestOptions, ByteRange, StorageAdapter, Fetcher } from "media-cache-core";
import { ConfigError } from "media-cache-core";
import type { PlayerAdapter, PlayerAdapterConfig } from "../types.js";

type EventListener = (event: unknown) => void;

/**
 * Lightweight event emitter for the RN player adapter.
 * Mirrors AdapterEventEmitter from core, but avoids importing
 * video sub-path when in full-file mode (tree-shaking friendly).
 */
class AdapterBus {
  private listeners = new Map<string, Set<EventListener>>();

  on(type: string, listener: EventListener): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  emit(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      try { fn(event); } catch { /* listener errors never crash the adapter */ }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

/**
 * Creates a player adapter — the bridge between a video player and MediaCache.
 *
 * Operates in two modes:
 *
 * 1. **Full-file mode** (default): Downloads the entire file, emits
 *    bufferProgress at 0% → 100%, returns a local URI. Works with every
 *    player and every server. No range support needed.
 *
 * 2. **Streaming mode** (when `streaming: true`): Dynamically imports the
 *    core streaming adapter and uses range requests for progressive playback.
 *    Seek triggers targeted keyframe-aligned range fetches. Buffer progress
 *    is emitted in real-time as each range lands.
 *
 * Both modes emit the same events:
 *   - bufferProgress: { bufferedPercent, bufferedRanges, totalSize }
 *   - seekReady:      { timeMs, byteOffset }
 *   - streamReady:    { uri, initialBufferedPercent }
 *   - downloadComplete: { totalSize, uri }
 *   - error:          { error, recoverable }
 *   - stalled:        { timeMs, missingRange }
 */
export function createPlayerAdapter(
  cache: MediaCache,
  url: string,
  config: PlayerAdapterConfig = {}
): PlayerAdapter {
  const {
    streaming = false,
    prefetchWindow = 10_000,
    pauseDownloadOnPause = true,
  } = config;

  const bus = new AdapterBus();
  let destroyed = false;

  // --- Shared state ---
  let streamUri: string | null = null;
  let bufferedRanges: ByteRange[] = [];
  let bufferedPercent = 0;
  let currentTimeMs = 0;
  let paused = false;
  let cancelFn: (() => void) | null = null;

  // --- Streaming mode internals ---
  let coreAdapter: {
    onPlay(t: number): void;
    onPause(): void;
    onSeek(t: number): Promise<void>;
    onBufferRequest(r: ByteRange): Promise<void>;
    onPlaybackEnd(): void;
    onError(e: Error): void;
    destroy(): void;
  } | null = null;

  if (streaming) {
    initStreamingMode();
  } else {
    initFullFileMode();
  }

  // ------------------------------------------------------------------
  // FULL-FILE MODE
  // ------------------------------------------------------------------
  function initFullFileMode(): void {
    const handle = cache.get(url, { priority: "high" });
    cancelFn = handle.cancel;

    handle.then((result) => {
      if (destroyed) return;

      streamUri = result.uri;
      const totalSize = result.metadata.totalBytes ?? result.metadata.size;
      bufferedRanges = [{ start: 0, end: totalSize }];
      bufferedPercent = 1;

      bus.emit("bufferProgress", {
        type: "bufferProgress",
        bufferedRanges,
        bufferedPercent: 1,
        totalSize,
        newRange: { start: 0, end: totalSize },
      });

      bus.emit("streamReady", {
        type: "streamReady",
        uri: streamUri,
        initialBufferedPercent: 1,
      });

      bus.emit("downloadComplete", {
        type: "downloadComplete",
        totalSize,
        uri: streamUri,
      });
    }).catch((err: unknown) => {
      if (destroyed) return;
      bus.emit("error", {
        type: "error",
        error: err instanceof Error ? err : new Error(String(err)),
        recoverable: false,
      });
    });
  }

  // ------------------------------------------------------------------
  // STREAMING MODE — delegates to core's StreamingPlayerAdapter
  // ------------------------------------------------------------------
  function initStreamingMode(): void {
    const emitter = (cache as unknown as { _emitter?: unknown })._emitter;
    const storage = (cache as unknown as { _storage?: StorageAdapter })._storage;
    const fetcher = (cache as unknown as { _fetcher?: Fetcher })._fetcher;

    if (!emitter || !storage || !fetcher) {
      bus.emit("error", {
        type: "error",
        error: new ConfigError(
          "Streaming mode requires cache internals (_emitter, _storage, _fetcher). " +
          "Ensure you are using a MediaCache created by createMediaCache()."
        ),
        recoverable: false,
      });
      initFullFileMode();
      return;
    }

    import("media-cache-core/video").then(({ createStreamingAdapter }) => {
      if (destroyed) return;

      const adapter = createStreamingAdapter(
        url,
        url,
        storage!,
        fetcher!,
        emitter as any,
        { prefetchWindowMs: prefetchWindow, pauseDownloadOnPause }
      );
      coreAdapter = adapter;
      streamUri = adapter.getStreamUri();

      const events = [
        "bufferProgress",
        "seekReady",
        "streamReady",
        "downloadComplete",
        "stalled",
        "error",
      ] as const;

      for (const eventType of events) {
        adapter.on(eventType as any, (event: any) => {
          if (destroyed) return;
          if (eventType === "bufferProgress") {
            bufferedRanges = event.bufferedRanges ?? [];
            bufferedPercent = event.bufferedPercent ?? 0;
          }
          if (eventType === "streamReady") {
            streamUri = event.uri;
          }
          bus.emit(eventType, event);
        });
      }
    }).catch((err: unknown) => {
      bus.emit("error", {
        type: "error",
        error: new Error(
          "Failed to load streaming module: " +
          (err instanceof Error ? err.message : String(err))
        ),
        recoverable: false,
      });
      initFullFileMode();
    });
  }

  // ------------------------------------------------------------------
  // PUBLIC API
  // ------------------------------------------------------------------
  function getStreamUri(): string {
    return streamUri ?? url;
  }

  function getBufferedRanges(): ByteRange[] {
    return bufferedRanges;
  }

  function getBufferedPercent(): number {
    return bufferedPercent;
  }

  function onPlay(timeMs: number): void {
    currentTimeMs = timeMs;
    paused = false;
    coreAdapter?.onPlay(timeMs);
  }

  function onPause(): void {
    paused = true;
    coreAdapter?.onPause();
  }

  function onSeek(targetTimeMs: number): void {
    currentTimeMs = targetTimeMs;
    coreAdapter?.onSeek(targetTimeMs);
  }

  function onPlaybackEnd(): void {
    coreAdapter?.onPlaybackEnd();
  }

  function onError(error: Error): void {
    coreAdapter?.onError(error);
    bus.emit("error", {
      type: "error",
      error,
      recoverable: false,
    });
  }

  function on(type: string, listener: (event: unknown) => void): () => void {
    return bus.on(type, listener);
  }

  function destroy(): void {
    destroyed = true;
    cancelFn?.();
    cancelFn = null;
    coreAdapter?.destroy();
    coreAdapter = null;
    bus.clear();
  }

  return {
    getStreamUri,
    getBufferedRanges,
    getBufferedPercent,
    onPlay,
    onPause,
    onSeek,
    onPlaybackEnd,
    onError,
    on,
    destroy,
  };
}
