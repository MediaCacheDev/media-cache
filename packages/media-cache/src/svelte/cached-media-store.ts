import type {
  MediaCache,
  CacheRequestOptions,
  CachedMedia,
  HandleStatus,
} from "../types.js";
import type { Readable } from "./types.js";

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
  progress: number;
  status: HandleStatus | "idle";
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
  }) {
    state = {
      src: snapshot.src,
      version: snapshot.version,
      loading: snapshot.loading,
      error: snapshot.error,
      progress: 0,
      status: snapshot.status,
    };
  }

  function attach() {
    applyState({
      src: handle.src,
      version: handle.version,
      loading: handle.loading,
      error: handle.error,
      status: handle.status,
    });
    unsubHandle = handle.onChange((s) => {
      applyState({
        src: s.src,
        version: s.version,
        loading: s.loading,
        error: s.error,
        status: s.status,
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
        }
      };
    },
    refresh(): void {
      unsubHandle?.();
      handle.cancel();
      handle = cache.get(url, options);
      attach();
      notify();
    },
    cancel(): void {
      handle.cancel();
    },
  };
}
