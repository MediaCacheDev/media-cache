import { createSignal, createEffect, onCleanup } from "solid-js";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";

/**
 * Solid reactive primitive that subscribes to a CacheStore and
 * re-renders when cache state changes.
 *
 * ```tsx
 * const store = createCacheStore(cache);
 * const state = createCacheState(store);
 * <div>Hit rate: {(state().metrics.hitRate * 100).toFixed(0)}%</div>
 * ```
 */
export function createCacheState(store: CacheStore): () => CacheSnapshot {
  const [snapshot, setSnapshot] = createSignal<CacheSnapshot>(store.getSnapshot());

  createEffect(() => {
    const unsub = store.subscribe(() => {
      setSnapshot(() => store.getSnapshot());
    });
    onCleanup(unsub);
  });

  return snapshot;
}

/**
 * Solid reactive primitive that tracks a single download by cache key.
 *
 * Returns null if the key has no active or completed download. Wired
 * via {@link CacheStore.subscribeKey} so the effect only re-runs for
 * events that touch this specific key — events for other keys never
 * trigger a `getDownload()` call here.
 *
 * ```tsx
 * const dl = createCacheDownload(store, () => url);
 * <Show when={dl()}>
 *   {(d) => <progress value={d().percent ?? 0} max={1} />}
 * </Show>
 * ```
 */
export function createCacheDownload(
  store: CacheStore,
  key: () => string
): () => DownloadState | null {
  const [download, setDownload] = createSignal<DownloadState | null>(
    store.getDownload(key())
  );

  createEffect(() => {
    const k = key();
    setDownload(() => store.getDownload(k));

    const unsub = store.subscribeKey(k, () => {
      setDownload(() => store.getDownload(k));
    });
    onCleanup(unsub);
  });

  return download;
}
