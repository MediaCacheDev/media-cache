import { useState, useEffect, useRef, useCallback } from "react";
import type { CacheRequestOptions, MediaCache } from "media-cache-core";
import type { PlayerAdapter, PlayerAdapterConfig } from "./types.js";
import { createPlayerAdapter } from "./adapters/player-adapter.js";

/**
 * React hook for cached video playback in React Native.
 *
 * Returns a streamUri and player adapter instance that manage
 * the full download → cache → serve lifecycle. The adapter is
 * destroyed automatically on unmount.
 *
 * In **full-file mode** (default), the hook reports 0% → 100% when
 * the entire file is cached.
 *
 * In **streaming mode** (`streaming: true`), the hook reports
 * real-time buffer progress as each byte range lands.
 *
 * Usage:
 * ```tsx
 * function VideoScreen({ url }) {
 *   const { streamUri, adapter, loading, bufferedPercent } = useCachedVideo(
 *     cache, url, { streaming: true }
 *   );
 *
 *   return (
 *     <Video
 *       source={{ uri: streamUri }}
 *       onProgress={({ currentTime }) => adapter?.onPlay(currentTime * 1000)}
 *       onSeek={({ seekTime }) => adapter?.onSeek(seekTime * 1000)}
 *       onEnd={() => adapter?.onPlaybackEnd()}
 *     />
 *   );
 * }
 * ```
 */
export function useCachedVideo(
  cache: MediaCache,
  url: string | null | undefined,
  options?: CacheRequestOptions & PlayerAdapterConfig
): UseCachedVideoResult {
  const [state, setState] = useState<{
    streamUri: string | null;
    loading: boolean;
    error: Error | null;
    bufferedPercent: number;
    bufferedRanges: Array<{ start: number; end: number }>;
    bufferedTimeline: Array<{ startMs: number; endMs: number; percent: number; complete: boolean }>;
    isStreamReady: boolean;
    isComplete: boolean;
  }>({
    streamUri: null,
    loading: false,
    error: null,
    bufferedPercent: 0,
    bufferedRanges: [],
    bufferedTimeline: [],
    isStreamReady: false,
    isComplete: false,
  });

  const adapterRef = useRef<PlayerAdapter | null>(null);

  const cancel = useCallback(() => {
    adapterRef.current?.destroy();
    adapterRef.current = null;
  }, []);

  useEffect(() => {
    if (!url) return;

    setState({
      streamUri: null,
      loading: true,
      error: null,
      bufferedPercent: 0,
      bufferedRanges: [],
      bufferedTimeline: [],
      isStreamReady: false,
      isComplete: false,
    });

    const adapter = createPlayerAdapter(cache, url, {
      streaming: options?.streaming,
      prefetchWindow: options?.prefetchWindow,
      pauseDownloadOnPause: options?.pauseDownloadOnPause,
      resumeDownloadOnPlay: options?.resumeDownloadOnPlay,
    });
    adapterRef.current = adapter;

    const unsubs: Array<() => void> = [];

    unsubs.push(
      adapter.on("bufferProgress", (event: any) => {
        setState((prev) => ({
          ...prev,
          bufferedPercent: event.bufferedPercent ?? prev.bufferedPercent,
          bufferedRanges: event.bufferedRanges ?? prev.bufferedRanges,
          bufferedTimeline: event.bufferedTimeline ?? prev.bufferedTimeline,
        }));
      })
    );

    unsubs.push(
      adapter.on("streamReady", (event: any) => {
        setState((prev) => ({
          ...prev,
          streamUri: event.uri ?? prev.streamUri,
          loading: false,
          isStreamReady: true,
        }));
      })
    );

    unsubs.push(
      adapter.on("downloadComplete", (event: any) => {
        setState((prev) => ({
          ...prev,
          streamUri: event.uri ?? prev.streamUri,
          loading: false,
          bufferedPercent: 1,
          isStreamReady: true,
          isComplete: true,
        }));
      })
    );

    unsubs.push(
      adapter.on("error", (event: any) => {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: event.error ?? new Error("Unknown adapter error"),
        }));
      })
    );

    // For full-file mode (no streaming), also do a cache.get
    // as a fallback to ensure streamUri is set
    let handle: { cancel: () => void } | null = null;
    if (!options?.streaming) {
      const h = cache.get(url, {
        priority: options?.priority ?? "high",
        ...options,
      });
      handle = h;

      h.then((result) => {
        setState((prev) => ({
          ...prev,
          streamUri: prev.streamUri ?? result.uri,
          loading: false,
          bufferedPercent: 1,
          isStreamReady: true,
          isComplete: true,
        }));
      }).catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      });
    }

    return () => {
      for (const unsub of unsubs) unsub();
      adapter.destroy();
      handle?.cancel();
      adapterRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return {
    streamUri: state.streamUri,
    adapter: adapterRef.current,
    loading: state.loading,
    error: state.error,
    bufferedPercent: state.bufferedPercent,
    bufferedRanges: state.bufferedRanges,
    bufferedTimeline: state.bufferedTimeline,
    isStreamReady: state.isStreamReady,
    isComplete: state.isComplete,
    cancel,
  };
}

export interface UseCachedVideoResult {
  streamUri: string | null;
  adapter: PlayerAdapter | null;
  loading: boolean;
  error: Error | null;
  /** 0 to 1 — real-time progress in streaming mode, 0 or 1 in full-file mode. */
  bufferedPercent: number;
  /** Byte ranges currently in cache. Populated in streaming mode. */
  bufferedRanges: Array<{ start: number; end: number }>;
  /** Cached ranges mapped to video timeline positions (for buffer bar rendering). */
  bufferedTimeline: Array<{ startMs: number; endMs: number; percent: number; complete: boolean }>;
  /** True once enough data is buffered to begin playback. */
  isStreamReady: boolean;
  /** True when the entire file is cached. */
  isComplete: boolean;
  cancel: () => void;
}

/**
 * Hook that returns a player adapter for a video URL.
 * Lower-level than useCachedVideo — use when you need full adapter control.
 */
export function usePlayerAdapter(
  cache: MediaCache,
  url: string | null | undefined,
  config?: PlayerAdapterConfig
): PlayerAdapter | null {
  const adapterRef = useRef<PlayerAdapter | null>(null);

  useEffect(() => {
    if (!url) return;

    const adapter = createPlayerAdapter(cache, url, config);
    adapterRef.current = adapter;

    return () => {
      adapter.destroy();
      adapterRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return adapterRef.current;
}
