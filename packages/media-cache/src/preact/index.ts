/**
 * Preact bindings for MediaCache.
 *
 * Uses Preact's hooks API (same shape as React hooks).
 * The implementation mirrors media-cache/react but imports from "preact/hooks".
 *
 * Since Preact hooks are API-compatible with React hooks, this module
 * re-implements the bindings using the same patterns.
 */

import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
} from "../types.js";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";

export { createMediaCache } from "../media-cache.js";

type PreactHooks = {
  useState: <T>(init: T | (() => T)) => [T, (v: T | ((prev: T) => T)) => void];
  useEffect: (fn: () => void | (() => void), deps?: unknown[]) => void;
  useRef: <T>(init: T) => { current: T };
  useCallback: <T extends (...args: any[]) => any>(fn: T, deps: unknown[]) => T;
  useSyncExternalStore?: <T>(subscribe: (cb: () => void) => () => void, getSnapshot: () => T) => T;
};

export type CachedMediaStatus =
  | "idle"
  | "downloading"
  | "cached"
  | "error"
  | "passthrough";

export interface UseCachedMediaResult {
  uri: string | null;
  status: CachedMediaStatus;
  loading: boolean;
  error: Error | null;
  cancel: () => void;
  result: CacheResult | null;
}

/**
 * Preact hook that resolves a remote URL through MediaCache.
 *
 * Automatically cancels in-flight downloads on unmount.
 *
 * ```tsx
 * import { useCachedMedia } from "media-cache/preact"
 * function Hero({ cache }) {
 *   const { uri, loading } = useCachedMedia(cache, "https://cdn.example.com/hero.jpg")
 *   return loading ? <div>Loading...</div> : <img src={uri} />
 * }
 * ```
 */
export function useCachedMedia(
  cache: MediaCache,
  url: string | null | undefined,
  options?: CacheRequestOptions,
  hooks?: PreactHooks
): UseCachedMediaResult {
  if (!hooks) {
    return {
      uri: url ?? null,
      status: "passthrough",
      loading: false,
      error: null,
      cancel: () => {},
      result: null,
    };
  }

  const { useState, useEffect, useRef, useCallback } = hooks;

  const [state, setState] = useState<{
    uri: string | null;
    status: CachedMediaStatus;
    loading: boolean;
    error: Error | null;
    result: CacheResult | null;
  }>({
    uri: null,
    status: "idle",
    loading: false,
    error: null,
    result: null,
  });

  const cancelRef = useRef<(() => void) | null>(null);

  const cancel = useCallback(() => {
    cancelRef.current?.();
    cancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!url) return;

    setState((prev: typeof state) => ({
      ...prev,
      loading: true,
      status: "downloading" as CachedMediaStatus,
      error: null,
    }));

    const handle = cache.get(url, options);
    cancelRef.current = handle.cancel;

    handle
      .then((result: CacheResult) => {
        setState({
          uri: result.uri,
          status: "cached" as CachedMediaStatus,
          loading: false,
          error: null,
          result,
        });
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState((prev: typeof state) => ({
          ...prev,
          status: "error" as CachedMediaStatus,
          loading: false,
          error: err instanceof Error ? err : new Error(String(err)),
        }));
      });

    return () => {
      handle.cancel();
      cancelRef.current = null;
    };
  }, [url, cache]);

  return { ...state, cancel };
}

/**
 * Preact hook that subscribes to the CacheStore.
 */
export function useCacheState(
  store: CacheStore,
  hooks?: PreactHooks
): CacheSnapshot {
  if (!hooks) return store.getSnapshot();

  if (hooks.useSyncExternalStore) {
    return hooks.useSyncExternalStore(store.subscribe, store.getSnapshot);
  }

  const { useState, useEffect } = hooks;
  const [state, setState] = useState(store.getSnapshot());

  useEffect(() => {
    return store.subscribe(() => {
      setState(store.getSnapshot());
    });
  }, [store]);

  return state;
}

/**
 * Preact hook that tracks a single download by cache key.
 */
export function useCacheDownload(
  store: CacheStore,
  key: string,
  hooks?: PreactHooks
): DownloadState | null {
  if (!hooks) return store.getDownload(key);

  const { useState, useEffect } = hooks;
  const [state, setState] = useState<DownloadState | null>(store.getDownload(key));

  useEffect(() => {
    return store.subscribe(() => {
      setState(store.getDownload(key));
    });
  }, [store, key]);

  return state;
}

export type { MediaCache, CacheRequestOptions, CacheResult, CacheSnapshot, DownloadState };
