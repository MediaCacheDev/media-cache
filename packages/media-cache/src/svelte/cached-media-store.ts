import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
  HandleStatus,
} from "../types.js";
import type { Readable } from "./types.js";

export interface CachedMediaState {
  uri: string | null;
  loading: boolean;
  error: Error | null;
  progress: number;
  status: HandleStatus | "idle";
}

/**
 * Svelte readable store that resolves a URL through MediaCache.
 *
 * With SW active, `uri` is set to the original URL immediately.
 */
export function createCachedMediaStore(
  cache: MediaCache,
  url: string,
  options?: CacheRequestOptions
): Readable<CachedMediaState> {
  const subscribers = new Set<(value: CachedMediaState) => void>();
  let state: CachedMediaState;
  let unsubHandle: (() => void) | null = null;

  function notify() {
    for (const fn of subscribers) fn(state);
  }

  const handle = cache.get(url, options);

  state = {
    uri: handle.uri,
    loading: handle.loading,
    error: handle.error,
    progress: 0,
    status: handle.status,
  };

  unsubHandle = handle.onChange((s) => {
    state = {
      uri: s.uri,
      loading: s.loading,
      error: s.error,
      progress: 0,
      status: s.status,
    };
    notify();
  });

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
  };
}
