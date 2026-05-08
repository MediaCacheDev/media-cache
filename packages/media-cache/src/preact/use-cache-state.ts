import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";
import type { PreactHooks } from "./types.js";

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
 *
 * Subscribes via {@link CacheStore.subscribeKey} so the listener only
 * fires for events that touch this specific key.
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
    return store.subscribeKey(key, () => {
      setState(store.getDownload(key));
    });
  }, [store, key]);

  return state;
}
