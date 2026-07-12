import { createSignal, createEffect, onCleanup } from "solid-js";
import { isServer } from "solid-js/web";
import type { CachedMedia, CacheRequestOptions, HandleStatus } from "../types.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import { useResolvedCache } from "./context.js";

export interface CreateCachedMediaOptions
  extends CacheRequestOptions,
    CacheBindingOptions {}

export type CachedMediaStatus = HandleStatus | "passthrough";

export interface CachedMediaState {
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
  /**
   * Resolved cache entry. `null` while loading or after an error. Mirrors
   * the `entry` field on the React Native, Capacitor, and Flutter
   * `useCachedMedia` surfaces — same {@link CachedMedia} shape everywhere.
   */
  entry: CachedMedia | null;
}

/**
 * Accessor returned by {@link createCachedMedia}.
 *
 * The state signal exposes a `refresh()` method for re-issuing
 * `cache.get(url, options)` (e.g. on pull-to-refresh). The method is mounted
 * directly on the accessor so the common `const media = createCachedMedia(...)`
 * → `media().src` pattern still works without renaming.
 */
export interface CachedMediaAccessor {
  (): CachedMediaState;
  /** Re-issue the underlying cache.get(). Mirrors RN/Capacitor `refresh()`. */
  refresh: () => void;
}

/**
 * Solid reactive primitive that resolves a remote URL through MediaCache.
 *
 * With SW active, `src` is set to the original URL immediately.
 * During SSR, returns the original URL with status "passthrough".
 * Automatically cancels in-flight downloads on cleanup.
 */
export function createCachedMedia(
  url: () => string | null | undefined,
  options?: CreateCachedMediaOptions,
): CachedMediaAccessor {
  const cache = useResolvedCache(options);

  const initial: CachedMediaState = isServer
    ? { src: url() ?? null, version: null, status: "passthrough", loading: false, error: null, entry: null }
    : { src: null, version: null, status: "idle", loading: false, error: null, entry: null };

  const [state, setState] = createSignal<CachedMediaState>(initial);
  const [refreshTick, setRefreshTick] = createSignal(0);

  let unsubFn: (() => void) | null = null;
  let cancelFn: (() => void) | null = null;
  let releaseFn: (() => void) | null = null;

  createEffect(() => {
    const currentUrl = url();
    refreshTick();

    unsubFn?.();
    cancelFn?.();
    // Revoke the previous handle's blob URL (non-SW web mode) before it is
    // replaced. No-op when src is not a blob URL.
    releaseFn?.();
    unsubFn = null;
    cancelFn = null;
    releaseFn = null;

    if (!currentUrl || isServer) {
      setState({
        src: currentUrl ?? null,
        version: null,
        status: isServer ? "passthrough" : "idle",
        loading: false,
        error: null,
        entry: null,
      });
      return;
    }

    const handle = cache.get(currentUrl, options);
    cancelFn = () => handle.cancel();
    releaseFn = () => handle.release();

    setState({
      src: handle.src,
      version: handle.version,
      status: handle.status,
      loading: handle.loading,
      error: handle.error,
      entry: handle.entry,
    });

    unsubFn = handle.onChange((s) => {
      setState({
        src: s.src,
        version: s.version,
        status: s.status,
        loading: s.loading,
        error: s.error,
        entry: s.entry,
      });
    });
  });

  onCleanup(() => {
    unsubFn?.();
    cancelFn?.();
    releaseFn?.();
  });

  const accessor = (() => state()) as CachedMediaAccessor;
  accessor.refresh = () => setRefreshTick((t) => t + 1);
  return accessor;
}

/**
 * Convenience primitive — resolves a cached media URL or returns null.
 */
export function createCachedSrc(
  url: () => string | null | undefined,
  options?: CreateCachedMediaOptions,
): () => string | null {
  const media = createCachedMedia(url, options);
  return () => media().src;
}
