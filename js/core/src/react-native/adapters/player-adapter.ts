import { logOf } from "../../logging/index.js";
import type { CacheRequestOptions, ByteRange } from "../../types.js";
import { ConfigError } from "../../errors.js";
import type { PlayerAdapter, PlayerAdapterConfig } from "../types.js";
import type { MediaCache } from "../../media-cache.js";

type EventListener = (event: unknown) => void;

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
 * Creates a player adapter - the bridge between a video player and MediaCache.
 *
 * Operates in two modes:
 *
 * 1. **Full-file mode** (default): Downloads the entire file, emits
 *    bufferProgress at 0% → 100%, returns a local URI.
 *
 * 2. **Streaming mode** (when `streaming: true`): Dynamically imports the
 *    core streaming adapter and uses range requests for progressive playback.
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

  let streamUri: string | null = null;
  let bufferedRanges: ByteRange[] = [];
  let bufferedPercent = 0;
  let currentTimeMs = 0;
  let paused = false;
  let cancelFn: (() => void) | null = null;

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

  function initFullFileMode(): void {
    const handle = cache.get(url, { priority: "high" });
    cancelFn = () => handle.cancel();

    handle.then((result) => {
      if (destroyed) return;

      streamUri = result.src;
      const totalSize = result.metadata.totalBytes ?? result.metadata.size;
      bufferedRanges = [{ fromBytes: 0, toBytes: totalSize }];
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

  function initStreamingMode(): void {
    const emitter = (cache as unknown as { _emitter?: unknown })._emitter;
    // Namespaced storage (config.storage) keeps streamed range blobs inside the
    // cache's `${ns}::` keyspace - the one eviction/stats operate on.
    const storage = cache._config?.storage ?? cache._storage;
    const fetcher = cache._fetcher;

    if (!emitter || !storage || !fetcher) {
      bus.emit("error", {
        type: "error",
        error: new ConfigError(
          "Streaming mode requires cache internals (_emitter, _storage, _fetcher). " +
          "Ensure you are using a MediaCache created by new MediaCache()."
        ),
        recoverable: false,
      });
      initFullFileMode();
      return;
    }

    // The module, not `../../video/index.js`: Metro does not tree-shake, so a
    // barrel specifier puts every sibling in the bundle - 83 KB against the
    // 32 KB this needs (docs/react-native-core-peer-dependency.md §15.7).
    import("../../video/streaming-adapter.js").then(({ createStreamingAdapter }) => {
      if (destroyed) return;

      const fetchAheadSeconds = cache._config?.videoPrefetch?.fetchAheadSeconds;
      const bufferAheadMs =
        fetchAheadSeconds != null ? fetchAheadSeconds * 1000 : undefined;
      const adapter = createStreamingAdapter(
        url,
        url,
        storage!,
        fetcher!,
        emitter as any,
        {
          log: logOf(cache),
          prefetchWindowMs: bufferAheadMs ?? prefetchWindow,
          pauseDownloadOnPause,
        }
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
