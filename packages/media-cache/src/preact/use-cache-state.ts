import {
  subscribeKeyThrottled,
  type CacheStore,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
} from "../state-store.js";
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
 * fires for events that touch this specific key. Pass `opts` to
 * coalesce re-renders ({@link SubscribeKeyOptions}); terminal state
 * transitions are passed through by default.
 */
export function useCacheDownload(
  store: CacheStore,
  key: string,
  opts?: SubscribeKeyOptions,
  hooks?: PreactHooks
): DownloadState | null {
  if (!hooks) return store.getDownload(key);

  const { useState, useEffect, useRef } = hooks;
  const [state, setState] = useState<DownloadState | null>(store.getDownload(key));
  const optsRef = useRef(opts);
  optsRef.current = opts;

  useEffect(() => {
    return subscribeKeyThrottled(store, key, () => {
      setState(store.getDownload(key));
    }, optsRef.current);
  }, [store, key]);

  return state;
}

/**
 * Reactive read of a single {@link StoreEntry}. Mirrors the React /
 * Vue / Solid / Svelte / Angular equivalents — see the React docstring
 * for the full contract.
 *
 * Auto-triggers `store.resolve()` on mount if the entry isn't cached
 * and no download is in flight. Subscribes via
 * {@link CacheStore.subscribeKey} so other keys' events are skipped.
 */
export function useCachedEntry(
  store: CacheStore,
  urlOrKey: string | null | undefined,
  options?: ResolveOptions,
  hooks?: PreactHooks,
): StoreEntry | null {
  const explicitKey = options?.cacheKey ?? urlOrKey ?? null;

  if (!hooks) {
    return explicitKey ? store.getSnapshot().entries[explicitKey] ?? null : null;
  }

  const { useState, useEffect, useRef } = hooks;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const initial = explicitKey ? store.getSnapshot().entries[explicitKey] ?? null : null;
  const [entry, setEntry] = useState<StoreEntry | null>(initial);

  useEffect(() => {
    if (!explicitKey) {
      setEntry(null);
      return;
    }
    setEntry(store.getSnapshot().entries[explicitKey] ?? null);
    return store.subscribeKey(explicitKey, () => {
      setEntry(store.getSnapshot().entries[explicitKey] ?? null);
    });
  }, [store, explicitKey]);

  useEffect(() => {
    if (!urlOrKey) return;
    const key = optionsRef.current?.cacheKey ?? urlOrKey;
    if (entry?.complete && entry.src) return;
    const dl = store.getDownload(key);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(urlOrKey, optionsRef.current);
  }, [store, urlOrKey, entry?.complete, entry?.src]);

  return entry;
}
