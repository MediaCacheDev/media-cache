import { createSignal, createEffect, onCleanup } from "solid-js";
import {
  subscribeKeyThrottled,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
} from "../state-store.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import { useCacheStoreContext } from "./context.js";

export interface CreateCachedEntryOptions
  extends ResolveOptions,
    CacheBindingOptions {}

export interface CreateCacheDownloadOptions
  extends SubscribeKeyOptions,
    CacheBindingOptions {}

/**
 * Solid reactive primitive that subscribes to the cache's reactive
 * store and re-renders when state changes. The store is resolved
 * automatically from the ambient {@link CacheProvider}.
 *
 * ```tsx
 * const state = createCacheState();
 * <div>Hit rate: {(state().metrics.hitRate * 100).toFixed(0)}%</div>
 * ```
 */
export function createCacheState(
  options?: CacheBindingOptions,
): () => CacheSnapshot {
  const store = useCacheStoreContext(options);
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
 * Solid reactive primitive that tracks a single download by cache
 * key.
 *
 * Returns null if the key has no active or completed download.
 * Wired via {@link CacheStore.subscribeKey} so the effect only
 * re-runs for events that touch this specific key.
 *
 * ```tsx
 * const dl = createCacheDownload(() => url);
 * <Show when={dl()}>
 *   {(d) => <progress value={d().percent ?? 0} max={1} />}
 * </Show>
 * ```
 */
export function createCacheDownload(
  key: () => string,
  options?: () => CreateCacheDownloadOptions | undefined,
): () => DownloadState | null {
  const store = useCacheStoreContext(options?.());
  const [download, setDownload] = createSignal<DownloadState | null>(
    store.getDownload(key()),
  );

  createEffect(() => {
    const k = key();
    setDownload(() => store.getDownload(k));

    const unsub = subscribeKeyThrottled(
      store,
      k,
      () => setDownload(() => store.getDownload(k)),
      options?.(),
    );
    onCleanup(unsub);
  });

  return download;
}

/**
 * Solid reactive primitive that reads a single {@link StoreEntry}
 * for `urlOrKey()` and auto-triggers `store.resolve()` if it isn't
 * cached yet. Returns the *raw* store row - for render-ready
 * output use {@link createCachedMedia} instead.
 */
export function createCachedEntry(
  urlOrKey: () => string | null | undefined,
  options?: () => CreateCachedEntryOptions | undefined,
): () => StoreEntry | null {
  const store = useCacheStoreContext(options?.());

  const initialUrl = urlOrKey();
  const initialOpts = options?.();
  const initialKey = initialOpts?.cacheKey ?? initialUrl ?? null;
  const [entry, setEntry] = createSignal<StoreEntry | null>(
    initialKey ? store.getSnapshot().entries[initialKey] ?? null : null,
  );

  createEffect(() => {
    const url = urlOrKey();
    const opts = options?.();
    const key = opts?.cacheKey ?? url ?? null;

    if (!key) {
      setEntry(null);
      return;
    }

    setEntry(() => store.getSnapshot().entries[key] ?? null);

    const unsub = store.subscribeKey(key, () => {
      setEntry(() => store.getSnapshot().entries[key] ?? null);
    });
    onCleanup(unsub);
  });

  // Auto-fetch effect - kept separate so it re-evaluates whenever
  // the entry signal changes (e.g. flips to cached on completion).
  createEffect(() => {
    const url = urlOrKey();
    if (!url) return;
    const opts = options?.();
    const key = opts?.cacheKey ?? url;
    const e = entry();
    if (e?.complete && e.src !== null) return;
    const dl = store.getDownload(key);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(url, opts);
  });

  return entry;
}
