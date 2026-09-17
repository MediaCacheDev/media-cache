/**
 * Reactive media watcher for the Capacitor MediaCache SDK.
 *
 * Bridges the gap between the native `entryRevalidated` event (event id 16,
 * emitted by the C++ core on every SWR background revalidation - 200 swap
 * or 304 TTL refresh) and a framework-agnostic subscribable handle that
 * works with React (`useSyncExternalStore`), Vue (`customRef` / `watch`),
 * Angular (RxJS `from`), Solid (`createStore`), or any future reactive
 * frontend without pulling those frameworks in as peer dependencies.
 *
 * The watcher stamps the resolved URI as `<src>#v=<version>` so consumers
 * binding to `<img>.src` / `<video>.src` re-load when the on-disk bytes
 * change. The fragment is stripped by the browser before the actual GET
 * (it never reaches the file:// reader / blob loader), so it's always
 * safe to append.
 *
 * Usage:
 * ```ts
 * import { MediaCache, watchMedia } from 'media-cache-capacitor';
 *
 * const watcher = watchMedia(MediaCache, cacheId, 'https://cdn/photo.jpg');
 * const unsub = watcher.subscribe(() => {
 *   const { src, version, loading, error } = watcher.getSnapshot();
 *   imgEl.src = src ?? '';
 * });
 * // ...later:
 * unsub();
 * await watcher.destroy();
 * ```
 *
 * React adapter (5 lines):
 * ```ts
 * import { useSyncExternalStore, useEffect, useMemo } from 'react';
 * function useCachedMedia(cacheId, url, opts) {
 *   const w = useMemo(() => watchMedia(MediaCache, cacheId, url, opts), [cacheId, url]);
 *   useEffect(() => () => { w.destroy(); }, [w]);
 *   return useSyncExternalStore(w.subscribe, w.getSnapshot);
 * }
 * ```
 */

import type {
  CachedMedia,
  CachedMediaWire,
  CacheEntry,
  GetOptions,
  MediaCacheEventPayload,
  MediaCachePlugin,
} from './definitions';
import { attachBodyMethods } from './attach-body-methods';

/**
 * Lifecycle status for a watched media entry - mirrors the cross-platform
 * enum used by the web `useCachedMedia` hooks (React/Vue/Solid/Svelte/
 * Angular), the React Native `useCachedMedia`, and the Flutter
 * `MediaCache.watch()` Stream.
 *
 * - `'idle'` - no URL bound, or resolution returned a null result.
 * - `'downloading'` - initial fetch in flight (cache miss / first read).
 * - `'cached'` - entry resolved, bytes available on the local URI.
 * - `'revalidating'` - SWR background revalidation in flight; previously
 *   resolved bytes remain available so the consumer keeps rendering.
 * - `'revalidated'` - revalidation produced fresh bytes (HTTP 200 swap);
 *   the version stamp on `src` has changed so `<img>` / `<video>` reload.
 * - `'error'` - the most recent resolution failed; previously cached
 *   bytes (if any) are still served - `error` is informational.
 */
export type CachedMediaStatus =
  | 'idle'
  | 'downloading'
  | 'cached'
  | 'revalidating'
  | 'revalidated'
  | 'error';

export interface CachedMediaState {
  /** Stamped local URI ready for direct binding to `<img>` / `<video>`. */
  src: string | null;
  /** Version stamp - flips on every entry mutation so widgets reload. */
  version: string | null;
  /** True while a fetch / revalidation is in flight. */
  loading: boolean;
  /**
   * Lifecycle status - see {@link CachedMediaStatus} for values.
   *
   * Distinguishes a first-time download (`downloading`) from an in-flight
   * SWR revalidation (`revalidating`) and a "fresh bytes just landed"
   * signal (`revalidated`) that `loading` alone cannot express. Use it
   * to drive subtle UI affordances (e.g. spinner overlay during
   * `revalidating`, brief flash on `revalidated`) without losing the
   * previously resolved `src`.
   */
  status: CachedMediaStatus;
  /**
   * The most recent failure, or `null`. Aligned with the cross-platform
   * web hooks (React/Vue/Solid/Svelte/Preact/Angular) which surface
   * `Error | null` rather than a stringified message - preserves the
   * original `Error.name` / cause chain for richer client error
   * handling.
   */
  error: Error | null;
  /**
   * Resolved cache entry - same shape as the JS-core {@link CachedMedia}
   * (with `data()` / `text()` / `json()` body-reader methods that read
   * straight from the on-disk file via `fetch(src)`). `null` while
   * loading, after an unrecoverable error, or when no URL is bound.
   *
   * Read `entry.sizeBytes` / `entry.fromCache` from this entry rather
   * than maintaining duplicate top-level fields - matches the React
   * hook's `entry: CachedMedia | null` contract exactly.
   */
  entry: CachedMedia | null;
}

export interface MediaWatcher {
  /** Returns the current state. Suitable for `useSyncExternalStore`. */
  getSnapshot(): CachedMediaState;
  /**
   * Subscribe to state changes. Returns an unsubscribe function.
   *
   * Bound to `this` already so it can be passed directly to
   * `useSyncExternalStore` without wrapping.
   */
  subscribe(listener: () => void): () => void;
  /**
   * Force a re-fetch (cache-only) and re-emit. Useful when external code
   * mutates the entry through a path that doesn't fire `entryRevalidated`
   * (e.g. manual `invalidate()` followed by a new download).
   */
  refresh(): Promise<void>;
  /**
   * Detach all native + JS listeners. Idempotent. Always call from the
   * framework's teardown hook (`useEffect` cleanup, Vue `onUnmounted`,
   * Angular `ngOnDestroy`).
   */
  destroy(): Promise<void>;
}

const INITIAL: Readonly<CachedMediaState> = Object.freeze({
  src: null,
  version: null,
  loading: false,
  status: 'idle',
  error: null,
  entry: null,
});

/** Append `#v=<version>` to a URI, replacing any existing fragment. */
export function stampUri(uri: string, version: string): string {
  if (!uri) return uri;
  const hashIdx = uri.indexOf('#');
  const base = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
  return `${base}#v=${encodeURIComponent(version)}`;
}

/** Derive a stable version stamp from cached entry metadata. */
export function deriveVersion(
  entry: CacheEntry | null,
  result: CachedMediaWire | null,
): string | null {
  if (entry) {
    // cachedBytes flips on a 200 byte swap; lastAccessedAt flips on every
    // touch (including a 304 TTL refresh) - the pair guarantees a fresh
    // stamp on every meaningful mutation.
    return `${entry.cachedBytes}:${entry.lastAccessedAt}`;
  }
  if (result) return `${result.sizeBytes}:0`;
  return null;
}

/**
 * Build a reactive watcher for a single URL. Uses `MediaCache.on()` to
 * install a native filter for `entryRevalidated`, then receives broadcasts
 * via `MediaCache.addListener('MediaCacheEvent', …)`. Filters every
 * broadcast on `cacheId` + observed key so a single watcher only reacts to
 * its own entry.
 */
export function watchMedia(
  plugin: MediaCachePlugin,
  cacheId: string,
  url: string | null | undefined,
  options?: GetOptions,
): MediaWatcher {
  let state: CachedMediaState = url
    ? { ...INITIAL, loading: true, status: 'downloading' }
    : INITIAL;
  let observedKey: string | null = null;
  let observedUri: string | null = null;
  let lastVersion: string | null = null;
  let listenerId: string | null = null;
  let pluginListener: { remove: () => Promise<void> } | null = null;
  let destroyed = false;
  let emitting = false;

  const listeners = new Set<() => void>();

  function emit(next: CachedMediaState): void {
    if (destroyed) return;
    state = next;
    for (const l of Array.from(listeners)) {
      try {
        l();
      } catch {
        // never let one bad listener kill others.
      }
    }
  }

  async function emitInitial(): Promise<void> {
    if (destroyed || !url) return;
    if (emitting) return;
    emitting = true;
    try {
      let result: CachedMediaWire | null = null;
      try {
        result = await plugin.get({
          cacheId,
          url,
          options: options ?? {},
        });
      } catch (e) {
        if (destroyed) return;
        emit({
          ...state,
          loading: false,
          status: 'error',
          error: e instanceof Error ? e : new Error(String(e)),
        });
        return;
      }

      if (destroyed) return;

      if (!result) {
        emit({ ...INITIAL, loading: false, status: 'idle' });
        return;
      }

      observedKey = result.key;
      // Every src the hook emits comes off the wrapped entry, so the value the
      // caller binds is the value the body readers fetch. Reading `result.src`
      // straight off the wire skipped the native-path conversion.
      const media = attachBodyMethods(result);
      observedUri = media.src;

      let entry: CacheEntry | null = null;
      try {
        entry = await plugin.getEntry({ cacheId, key: result.key });
      } catch {
        entry = null;
      }
      if (destroyed) return;

      const version = deriveVersion(entry, result);
      const src = version ? stampUri(media.src, version) : media.src;
      lastVersion = version;

      emit({
        src,
        version,
        loading: false,
        status: 'cached',
        error: null,
        // Wrapped so consumers can call `.data()` / `.text()` / `.json()`
        // directly off `state.entry`. We deliberately surface the *raw*
        // `result.sizeBytes` here - `entry.cachedBytes` from the metadata read
        // may already include in-flight bytes from a simultaneous SWR
        // revalidation.
        entry: media,
      });
    } finally {
      emitting = false;
    }
  }

  // Metadata-only re-emit triggered by `entryRevalidated` (or manual
  // `refresh()`). We deliberately *do not* call `plugin.get()` here:
  //   * `cache-only` refuses `max-age=0` entries (the common SWR case)
  //   * `cache-first` / `network-first` would loop on a 200 byte swap
  //   * `stale-while-revalidate` would fire another bg revalidation →
  //     infinite ping-pong with servers that flip bytes per ETag.
  // The on-disk URI is stable across revalidation (same key → same file),
  // so re-reading entry metadata is sufficient to emit a fresh
  // `(src, version)` pair - `RCTImageLoader` / `<img>` invalidate their
  // in-memory cache off the `#v=` fragment change, and the file reader
  // strips fragments before opening the file.
  async function emitRevalidated(): Promise<void> {
    if (destroyed || !url) return;
    if (emitting) return;
    if (!observedKey || !observedUri) return;
    emitting = true;
    try {
      // Surface the in-flight phase so consumers can render a subtle
      // overlay (e.g. spinner) without losing the previously resolved
      // bytes. Mirrors the web `DownloadHandle` contract.
      emit({
        ...state,
        loading: true,
        status: 'revalidating',
      });

      let entry: CacheEntry | null = null;
      try {
        entry = await plugin.getEntry({ cacheId, key: observedKey });
      } catch {
        entry = null;
      }
      if (destroyed) return;

      // No entry means the cache invalidated mid-flight - surface a "gone"
      // snapshot rather than a stale `(src, version)` pair.
      if (!entry) {
        lastVersion = null;
        emit({ ...INITIAL, loading: false, status: 'idle' });
        return;
      }

      const version = deriveVersion(entry, null);
      const src = version ? stampUri(observedUri, version) : observedUri;
      // Distinguish a 200 byte swap from a 304 TTL refresh: a fresh
      // version stamp means new bytes landed (`revalidated`), an
      // unchanged stamp means only `lastAccessedAt` was bumped - fall
      // back to `cached` so consumers can ignore no-op revalidations.
      const fresh = version != null && version !== lastVersion;
      lastVersion = version;

      emit({
        src,
        version,
        loading: false,
        status: fresh ? 'revalidated' : 'cached',
        error: null,
        // Reconstruct a CachedMedia from the post-revalidation metadata
        // so consumers reading `state.entry!.sizeBytes` see the fresh
        // byte count. The on-disk path is stable across revalidation
        // (same key → same file), so body methods read whatever bytes
        // are currently on disk.
        entry: attachBodyMethods({
          src: observedUri,
          fromCache: true,
          sizeBytes: entry.cachedBytes,
          key: observedKey,
        }),
      });
    } finally {
      emitting = false;
    }
  }

  async function attachNativeListener(): Promise<void> {
    if (destroyed || pluginListener) return;
    // 1. JS-side broadcast handler - fires for every event the plugin
    //    publishes, so we filter on (cacheId, type, key) here.
    pluginListener = await plugin.addListener(
      'MediaCacheEvent',
      (evt: MediaCacheEventPayload) => {
        if (destroyed) return;
        if (evt.cacheId !== cacheId) return;
        if (evt.type !== 'entryRevalidated') return;
        if (!observedKey || evt.key !== observedKey) return;
        // Fire-and-forget - emit() handles its own errors.
        void emitRevalidated();
      },
    );
    if (destroyed) {
      // Race: destroy() called before we finished registering.
      void pluginListener.remove();
      pluginListener = null;
      return;
    }
    // 2. Native-side filter. Without this, the C++ core won't actually
    //    surface `entryRevalidated` to the bridge.
    try {
      const reg = await plugin.on({ cacheId, eventType: 'entryRevalidated' });
      if (destroyed) {
        void plugin.removeCacheListener({ cacheId, listenerId: reg.listenerId });
        return;
      }
      listenerId = reg.listenerId;
    } catch {
      // Native filter registration failed - leave the JS handler attached
      // anyway so platforms that emit unconditionally still work, but
      // surface no error: the watcher is best-effort reactive.
    }
  }

  if (url) {
    // Kick off initial fetch + listener registration in parallel, but
    // sequence the listener install AFTER the initial fetch resolves so
    // observedKey is populated before any event filtering runs.
    void (async () => {
      await emitInitial();
      await attachNativeListener();
    })();
  }

  const watcher: MediaWatcher = {
    getSnapshot() {
      return state;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async refresh(): Promise<void> {
      // Manual refresh re-reads entry metadata from disk and re-emits.
      // Matches the event-driven path, so the consumer experiences a
      // single, consistent reactive surface regardless of the trigger
      // (native `entryRevalidated`, manual `refresh()`, or both).
      await emitRevalidated();
    },
    async destroy(): Promise<void> {
      if (destroyed) return;
      destroyed = true;
      listeners.clear();
      if (pluginListener) {
        try {
          await pluginListener.remove();
        } catch {
          /* swallow - teardown is best-effort */
        }
        pluginListener = null;
      }
      if (listenerId) {
        try {
          await plugin.removeCacheListener({ cacheId, listenerId });
        } catch {
          /* swallow */
        }
        listenerId = null;
      }
      // Release the resolved src's backing resources. Web-only effect: in a
      // PWA without a Service Worker the plugin minted a blob URL for this
      // key; revoking it frees the pinned bytes. No-op on iOS/Android
      // (file:// path) and in SW mode. Guarded so older plugin builds
      // without release() degrade gracefully.
      if (observedKey && typeof plugin.release === 'function') {
        try {
          await plugin.release({ cacheId, key: observedKey });
        } catch {
          /* swallow - teardown is best-effort */
        }
      }
    },
  };

  // Pre-bind subscribe so React's `useSyncExternalStore(watcher.subscribe, ...)`
  // works without wrapping - useSyncExternalStore expects subscribe to be a
  // stable reference per render to avoid re-subscribing on every commit.
  watcher.subscribe = watcher.subscribe.bind(watcher);
  watcher.getSnapshot = watcher.getSnapshot.bind(watcher);

  return watcher;
}
