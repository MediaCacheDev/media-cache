import { useState, useEffect, useRef, useCallback } from "react";
import type {
  MediaCacheBackend,
  BackendGetOptions,
  BackendCacheEvent,
  BackendCachedMedia,
} from "./backend.js";
import type { PlayerAdapter, PlayerAdapterConfig } from "./types.js";
import { isCancellation } from "../errors.js";

/** The get handle returned by a backend — a cancellable promise. */
export type BackendGetHandle = Promise<BackendCachedMedia> & {
  cancel?: () => void;
};

export function useCachedVideo(
  backend: MediaCacheBackend,
  url: string | null | undefined,
  options?: BackendGetOptions & { streaming?: boolean },
): UseCachedVideoResult {
  const [state, setState] = useState<{
    src: string | null;
    loading: boolean;
    error: Error | null;
    isComplete: boolean;
  }>({
    src: null,
    loading: false,
    error: null,
    isComplete: false,
  });
  const [handle, setHandle] = useState<BackendGetHandle | null>(null);

  // Opt-in progress: subscribed only when the consumer passes onProgress, kept
  // in a ref so the latest callback is used without re-running the effect.
  const onProgress = options?.onProgress;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;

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
      isComplete: false,
    });

    const getOptions: BackendGetOptions = {
      priority: options?.priority ?? "high",
      strategy: options?.strategy,
      ttl: options?.ttl,
      tags: options?.tags,
      cacheKey: options?.cacheKey,
      version: options?.version,
      // Lazy: only forward progress when the consumer opted in. Otherwise the
      // backend skips computing/emitting it (no per-tick re-renders).
      onProgress: onProgressRef.current
        ? (e) => {
            if (!cancelled) onProgressRef.current?.(e);
          }
        : undefined,
    };

    const h = backend.get(url, getOptions);
    if (h.cancel) {
      cancelRef.current = h.cancel;
    }
    setHandle(h);

    h.then((result) => {
      if (cancelled) return;
      setState({
        src: result.src,
        loading: false,
        error: null,
        isComplete: true,
      });
    }).catch((err: unknown) => {
      if (cancelled) return;
      if (isCancellation(err)) return;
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
      setHandle(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, backend]);

  return {
    src: state.src,
    loading: state.loading,
    error: state.error,
    isComplete: state.isComplete,
    cancel,
    handle,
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
  /** True once the full file is cached (one-shot lifecycle flag). */
  isComplete: boolean;
  cancel: () => void;
  /**
   * Underlying backend get handle (a cancellable promise) for imperative use.
   * Progress is opt-in via the `onProgress` option — it is intentionally not
   * returned as reactive state to avoid per-tick re-renders.
   */
  handle: BackendGetHandle | null;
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
