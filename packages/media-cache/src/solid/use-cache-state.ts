import { createSignal, createEffect, onCleanup } from "solid-js";
import {
  subscribeKeyThrottled,
  type CacheStore,
  type CacheSnapshot,
  type DownloadState,
  type StoreEntry,
  type ResolveOptions,
  type SubscribeKeyOptions,
} from "../state-store.js";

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
  key: () => string,
  opts?: () => SubscribeKeyOptions | undefined,
): () => DownloadState | null {
  const [download, setDownload] = createSignal<DownloadState | null>(
    store.getDownload(key())
  );

  createEffect(() => {
    const k = key();
    setDownload(() => store.getDownload(k));

    const unsub = subscribeKeyThrottled(
      store,
      k,
      () => setDownload(() => store.getDownload(k)),
      opts?.(),
    );
    onCleanup(unsub);
  });

  return download;
}

/**
 * Solid reactive primitive that reads a single {@link StoreEntry} for
 * `urlOrKey()` and auto-triggers `store.resolve()` if it isn't cached
 * yet. Returns the *raw* store row (size, etag, expiresAt, pinned,
 * tags, score, …) — for render-ready output use
 * {@link createCachedMedia} instead.
 *
 * Backed by {@link CacheStore.subscribeKey} so the effect only re-runs
 * for events touching this key.
 *
 * Cross-framework parity with `useCachedEntry` (React / Preact / RN /
 * Vue), `createCachedEntryStore` (Svelte), and `service.entry()`
 * (Angular).
 */
export function createCachedEntry(
  store: CacheStore,
  urlOrKey: () => string | null | undefined,
  options?: () => ResolveOptions | undefined,
): () => StoreEntry | null {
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

  // Auto-fetch effect — kept separate so it re-evaluates whenever the
  // entry signal changes (e.g. flips to cached on completion).
  createEffect(() => {
    const url = urlOrKey();
    if (!url) return;
    const opts = options?.();
    const key = opts?.cacheKey ?? url;
    const e = entry();
    if (e?.complete && e.src) return;
    const dl = store.getDownload(key);
    if (dl?.status === "downloading" || dl?.status === "pending") return;
    store.resolve(url, opts);
  });

  return entry;
}
