import { useState, useEffect, useCallback } from "react";
import type { CachedMedia, CacheRequestOptions, DownloadHandle, HandleStatus } from "../types.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import { useResolvedCache } from "./context.js";
import { isSSR } from "./ssr.js";

/**
 * Options for {@link useCachedMedia} / {@link useCachedSrc}.
 *
 * Extends the core {@link CacheRequestOptions} (`strategy`, `ttl`,
 * `tags`, …) with the binding-layer {@link CacheBindingOptions}
 * (`cache: "thumbs" | thumbCache | undefined`) so a single options
 * argument carries everything the call needs.
 */
export interface UseCachedMediaOptions
  extends CacheRequestOptions,
    CacheBindingOptions {}

export type CachedMediaStatus = HandleStatus | "passthrough";

export interface UseCachedMediaResult {
  /**
   * Usable URL. With SW: original URL immediately. Without SW: `null` until resolved.
   *
   * Bind directly to `<img src>`. Once resolved, `src` carries a
   * `#v=<version>` fragment that busts the browser's decoded-bitmap cache
   * on SWR revalidation - fragments are stripped client-side before any
   * HTTP request, so this is transparent to the network and to the service
   * worker. For `<video>` / `<audio>` prefer {@link useCachedVideo} which
   * exposes an un-stamped `src` (a stable URL avoids restarting playback on
   * revalidation).
   *
   * Renamed from `uri` → `src` (April 2026) for cross-platform parity with
   * the React Native and Capacitor `useCachedMedia` hooks. Stamping made
   * always-on April 2026.
   */
  src: string | null;
  /**
   * Change-detecting version stamp derived from the resolved entry metadata
   * (`etag` → `version` → `size:lastAccessedAt`). Flips on every meaningful
   * mutation, including SWR 304 refreshes. Use as a `key` to force a remount
   * or as an effect dep when you need to react to bytes-changed:
   *
   * ```tsx
   * const { src, version } = useCachedMedia(url);
   * return <img src={src} key={version ?? undefined} />;
   * ```
   *
   * `null` until the first resolution completes. Mirrors the field exposed
   * by the React Native, Capacitor, and Flutter hooks.
   */
  version: string | null;
  /** Current status of the cache operation. */
  status: CachedMediaStatus;
  /** True while downloading. */
  loading: boolean;
  /** Error if the fetch failed. */
  error: Error | null;
  /** Cancel the in-flight download. */
  cancel: () => void;
  /**
   * Imperatively re-issue the underlying `cache.get(url, options)`. Useful
   * for "pull-to-refresh" gestures, retry buttons, or any flow where the
   * user explicitly asks for a fresh fetch. Cancels the previous handle and
   * starts a new one with the same URL + options.
   *
   * Mirrors the `refresh()` method on the React Native and Capacitor
   * `useCachedMedia` hooks. Added April 2026.
   */
  refresh: () => void;
  /**
   * Resolved cache entry (the value `cache.get()` resolves to). `null` while
   * loading, after an error, or when the request is cancelled. Mirrors the
   * `entry` field on the React Native, Capacitor, and Flutter
   * `useCachedMedia` surfaces - same {@link CachedMedia} shape everywhere.
   */
  entry: CachedMedia | null;
}

/**
 * React hook that resolves a remote URL through MediaCache.
 *
 * **With SW**: returns `src = url` immediately (SW serves transparently).
 * The hook tracks background cache status without blocking render.
 *
 * **Without SW**: waits for `cache.get()` to resolve and returns
 * the cache key / blob URL.
 *
 * During SSR, returns the original URL immediately with status "passthrough".
 * Automatically cancels in-flight downloads on unmount.
 */
export function useCachedMedia(
  url: string | null | undefined,
  options?: UseCachedMediaOptions,
): UseCachedMediaResult {
  const cache = useResolvedCache(options);
  const [state, setState] = useState<{
    src: string | null;
    version: string | null;
    status: CachedMediaStatus;
    loading: boolean;
    error: Error | null;
    entry: CachedMedia | null;
  }>(() => {
    if (isSSR()) {
      return {
        src: url ?? null,
        version: null,
        status: "passthrough",
        loading: false,
        error: null,
        entry: null,
      };
    }
    return {
      src: null,
      version: null,
      status: "idle",
      loading: false,
      error: null,
      entry: null,
    };
  });

  const [handle, setHandle] = useState<DownloadHandle | null>(null);
  // Bumped by `refresh()` to retrigger the resolve effect with the same
  // `(url, options)`. Kept out of the public state shape because consumers
  // never need to read it.
  const [refreshTick, setRefreshTick] = useState(0);

  const cancel = useCallback(() => {
    handle?.cancel();
  }, [handle]);

  const refresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!url || isSSR()) return;

    const h = cache.get(url, options);
    setHandle(h);

    // Sync initial state from the handle (src is set immediately in SW mode)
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
      // Revoke the handle's blob URL (non-SW web mode) so the bytes can be
      // freed - the consuming element is unmounting with us. No-op when
      // `src` is not a blob URL. See DownloadHandle.release().
      h.release();
      setHandle(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache, refreshTick]);

  return { ...state, cancel, refresh };
}

/**
 * Convenience hook - resolves a cached media URL or returns null.
 * Simpler API for cases where you just need the URL.
 */
export function useCachedSrc(
  url: string | null | undefined,
  options?: UseCachedMediaOptions,
): string | null {
  const { src } = useCachedMedia(url, options);
  return src;
}
