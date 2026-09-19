import type {
  CachedMedia,
  CacheRequestOptions,
  Handle,
  HandleStatus,
} from "../types.js";
import type { PreactHooks } from "./types.js";
import type { MediaCache } from "../media-cache.js";

export type CachedMediaStatus = HandleStatus | "passthrough";

export interface UseCachedMediaResult {
  /**
   * Usable URL. With SW: original URL immediately. Without SW: `null` until resolved.
   *
   * Renamed from `uri` → `src` (April 2026) for cross-platform parity with
   * the React Native and Capacitor `useCachedMedia` hooks.
   */
  src: string | null;
  /**
   * Change-detecting version stamp (`etag` → `version` → `size:lastAccessedAt`).
   * `null` until resolved. Cross-platform parity with RN / Capacitor / Flutter.
   */
  version: string | null;
  status: CachedMediaStatus;
  loading: boolean;
  error: Error | null;
  cancel: () => void;
  /** Re-issue `cache.get(url, options)` - for pull-to-refresh / retry. */
  refresh: () => void;
  /**
   * Resolved cache entry. `null` while loading or after an error. Mirrors
   * the `entry` field on the React Native, Capacitor, and Flutter
   * `useCachedMedia` surfaces - same {@link CachedMedia} shape everywhere.
   */
  entry: CachedMedia | null;
}

/**
 * Preact hook that resolves a remote URL through MediaCache.
 *
 * With SW active, `src` is set to the original URL immediately.
 * Automatically cancels in-flight downloads on unmount.
 */
export function useCachedMedia(
  cache: MediaCache,
  url: string | null | undefined,
  options?: CacheRequestOptions,
  hooks?: PreactHooks
): UseCachedMediaResult {
  if (!hooks) {
    return {
      src: url ?? null,
      version: null,
      status: "passthrough",
      loading: false,
      error: null,
      cancel: () => {},
      refresh: () => {},
      entry: null,
    };
  }

  const { useState, useEffect, useCallback } = hooks;

  const [state, setState] = useState<{
    src: string | null;
    version: string | null;
    status: CachedMediaStatus;
    loading: boolean;
    error: Error | null;
    entry: CachedMedia | null;
  }>({
    src: null,
    version: null,
    status: "idle",
    loading: false,
    error: null,
    entry: null,
  });

  const [handle, setHandle] = useState<Handle | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const cancel = useCallback(() => {
    handle?.cancel();
  }, [handle]);

  const refresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!url) return;

    const h = cache.get(url, options);
    setHandle(h);

    setState({
      src: h.src,
      version: h.version,
      status: h.status,
      loading: h.loading,
      error: h.error,
      entry: h.entry,
    });

    const unsub = h.onChange((s) => {
      setState({
        src: s.src,
        version: s.version,
        status: s.status,
        loading: s.loading,
        error: s.error,
        entry: s.entry,
      });
    });

    return () => {
      unsub();
      h.cancel();
      // Revoke the handle's blob URL (non-SW web mode). No-op otherwise.
      h.release();
      setHandle(null);
    };
  }, [url, cache, refreshTick]);

  return { ...state, cancel, refresh };
}

/**
 * Convenience hook - same flow as {@link useCachedMedia} but returns
 * just the resolved URL (or `null` while resolving). Saves a destructure
 * for the common `<img src={cachedSrc} />` case where only the URL is
 * needed.
 *
 * Cross-framework parity with `useCachedSrc` (React, RN, Vue),
 * `createCachedSrc` (Solid), and `cachedSrc` (Svelte action).
 */
export function useCachedSrc(
  cache: MediaCache,
  url: string | null | undefined,
  options?: CacheRequestOptions,
  hooks?: PreactHooks,
): string | null {
  return useCachedMedia(cache, url, options, hooks).src;
}
