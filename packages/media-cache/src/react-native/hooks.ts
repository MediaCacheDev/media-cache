import { useState, useEffect, useRef, useCallback } from "react";
import type { MediaCacheBackend, BackendGetOptions, BackendCacheEvent } from "./backend.js";
import type { PlayerAdapter, PlayerAdapterConfig } from "./types.js";

export function useCachedVideo(
  backend: MediaCacheBackend,
  url: string | null | undefined,
  options?: BackendGetOptions & { streaming?: boolean },
): UseCachedVideoResult {
  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: Error | null;
    bytesReceived: number;
    totalBytes: number | null;
    percent: number | null;
    isComplete: boolean;
  }>({
    src: null,
    loading: false,
    error: null,
    bytesReceived: 0,
    totalBytes: null,
    percent: null,
    isComplete: false,
  });

  const cancelRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!url) return;

    let cancelled = false;

    setState({
      src: null,
      loading: true,
      error: null,
      bytesReceived: 0,
      totalBytes: null,
      percent: null,
      isComplete: false,
    });

    const getOptions: BackendGetOptions = {
      priority: options?.priority ?? "high",
      strategy: options?.strategy,
      ttl: options?.ttl,
      tags: options?.tags,
      cacheKey: options?.cacheKey,
      onProgress: (e) => {
        if (cancelled) return;
        setState((prev) => ({
          ...prev,
          bytesReceived: e.bytesReceived,
          totalBytes: e.totalBytes,
          percent: e.percent,
        }));
      },
    };

    const handle = backend.get(url, getOptions);
    if (handle.cancel) {
      cancelRef.current = handle.cancel;
    }

    handle
      .then((result) => {
        if (cancelled) return;
        setState((prev) => ({
          ...prev,
          src: result.src,
          loading: false,
          bytesReceived: result.sizeBytes,
          totalBytes: result.sizeBytes,
          percent: 1,
          isComplete: true,
        }));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      });

    return () => {
      cancelled = true;
      cancelRef.current?.();
      cancelRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, backend]);

  return {
    src: state.src,
    loading: state.loading,
    error: state.error,
    bytesReceived: state.bytesReceived,
    totalBytes: state.totalBytes,
    percent: state.percent,
    isComplete: state.isComplete,
    cancel,
  };
}

export interface UseCachedVideoResult {
  /**
   * Local URI for the cached file. `null` until ready.
   *
   * Cross-platform field name shared with every other binding's
   * `CachedMedia.src`, `useCachedMedia(...).src`, and `StoreEntry.src`.
   * Drop directly onto `<Video source={{ uri: src }}>`.
   */
  src: string | null;
  loading: boolean;
  error: Error | null;
  bytesReceived: number;
  totalBytes: number | null;
  /** 0 to 1, or null if total is unknown. */
  percent: number | null;
  isComplete: boolean;
  cancel: () => void;
}

/**
 * Hook that subscribes to backend events for a given event type.
 */
export function useBackendEvents(
  backend: MediaCacheBackend,
  eventType: BackendCacheEvent["type"],
  callback: (event: BackendCacheEvent) => void,
): void {
  const cbRef = useRef(callback);
  cbRef.current = callback;

  useEffect(() => {
    return backend.on(eventType, (e) => cbRef.current(e));
  }, [backend, eventType]);
}

/**
 * Hook that returns a player adapter for a video URL.
 * Requires a `MediaCache` instance (from `JsBackend.inner`) — this is a
 * lower-level API for streaming mode with the JS backend.
 */
export function usePlayerAdapter(
  cache: import("../types.js").MediaCache,
  url: string | null | undefined,
  config?: PlayerAdapterConfig,
): PlayerAdapter | null {
  const adapterRef = useRef<PlayerAdapter | null>(null);

  useEffect(() => {
    if (!url) return;

    // Dynamic import to avoid pulling in the adapter when unused
    import("./adapters/player-adapter.js").then(({ createPlayerAdapter }) => {
      const adapter = createPlayerAdapter(cache, url, config);
      adapterRef.current = adapter;
    });

    return () => {
      adapterRef.current?.destroy();
      adapterRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return adapterRef.current;
}
