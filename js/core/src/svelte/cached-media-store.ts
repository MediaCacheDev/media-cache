import type {
  CacheRequestOptions,
  CachedMedia,
  HandleStatus,
} from "../types.js";
import type { Readable } from "./types.js";
import type { MediaCache } from "../media-cache.js";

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
  loading: boolean;
  error: Error | null;
  status: HandleStatus | "idle";
  /**
   * Resolved cache entry - same shape as the JS-core {@link CachedMedia}
   * (with `data()` / `text()` / `json()` body-reader methods). `null` while
   * loading, after an error, or when the request was cancelled.
   *
   * Added April 2026 to mirror the React / Solid / Preact / Vue / Angular
   * hooks and the React Native / Capacitor / Flutter `entry` field.
   */
  entry: CachedMedia | null;
}

/**
 * Readable store extended with imperative controls. Returned by
 * {@link createCachedMediaStore} so consumers can wire pull-to-refresh /
 * retry buttons without giving up Svelte's `$store` auto-subscription.
 */
export interface CachedMediaStore extends Readable<CachedMediaState> {
  /**
   * Re-issue `cache.get(url, options)`. Cancels the previous handle and
   * starts a new one with the same URL + options. Mirrors the `refresh()`
   * method on the React Native and Capacitor `useCachedMedia` hooks.
   */
  refresh(): void;
  /** Cancel any in-flight download (idempotent). */
  cancel(): void;
}

/**
 * Svelte readable store that resolves a URL through MediaCache.
 *
 * With SW active, `src` is set to the original URL immediately.
 */
export function createCachedMediaStore(
  cache: MediaCache,
  url: string,
  options?: CacheRequestOptions
): CachedMediaStore {
  const subscribers = new Set<(value: CachedMediaState) => void>();
  let state: CachedMediaState;
  let unsubHandle: (() => void) | null = null;
  let handle = cache.get(url, options);

  function notify() {
    for (const fn of subscribers) fn(state);
  }

  function applyState(snapshot: {
    src: string | null;
    version: string | null;
    loading: boolean;
    error: Error | null;
    status: HandleStatus | "idle";
    entry: CachedMedia | null;
  }) {
    state = {
      src: snapshot.src,
      version: snapshot.version,
      loading: snapshot.loading,
      error: snapshot.error,
      status: snapshot.status,
      entry: snapshot.entry,
    };
  }

  function attach() {
    applyState({
      src: handle.src,
      version: handle.version,
      loading: handle.loading,
      error: handle.error,
      status: handle.status,
      entry: handle.entry,
    });
    unsubHandle = handle.onChange((s) => {
      applyState({
        src: s.src,
        version: s.version,
        loading: s.loading,
        error: s.error,
        status: s.status,
        entry: s.entry,
      });
      notify();
    });
  }

  attach();

  return {
    subscribe(run: (value: CachedMediaState) => void): () => void {
      subscribers.add(run);
      run(state);
      return () => {
        subscribers.delete(run);
        if (subscribers.size === 0) {
          unsubHandle?.();
          handle.cancel();
          // Last subscriber gone - revoke the handle's blob URL (non-SW
          // web mode) so the bytes can be freed. No-op otherwise.
          handle.release();
        }
      };
    },
    refresh(): void {
      unsubHandle?.();
      handle.cancel();
      // Revoke the previous handle's blob URL before it is replaced.
      handle.release();
      handle = cache.get(url, options);
      attach();
      notify();
    },
    cancel(): void {
      handle.cancel();
    },
  };
}
