import { asError } from "./errors.js";
import { logOf } from "./logging/index.js";
import type {
  CacheMetrics,
  CacheEntry,
  QueueState,
  CacheEvent,
  CacheEventType,
  CacheDownloadProgressEvent,
  Handle,
  CacheRequestOptions,
  CachedMedia,
  StrategyOption,
  Priority,
  RetryConfig,
} from "./types.js";
import type { MediaCache } from "./media-cache.js";

// ─── Types ───────────────────────────────────────────────

/** Per-download state tracked by the store. */
export interface DownloadState {
  url: string;
  key: string;
  status: "pending" | "downloading" | "complete" | "failed" | "cancelled";
  bytesReceived: number;
  totalBytes: number | null;
  percent: number | null;
  startedAt: number;
}

/**
 * Throttle / coalesce options for {@link subscribeKeyThrottled}.
 *
 * Mirrors the shape of {@link HandleSubscribeOptions} that controls
 * `handle.on('progress', cb, opts)` so consumers see a consistent
 * vocabulary across the per-handle and per-store subscription paths.
 *
 * Throttling is applied to *the listener call*, not to the underlying
 * cache event - `downloads[key]` always reflects the latest event;
 * the listener is just woken at most once every `everyMs`. Terminal
 * status transitions (`complete` / `failed` / `cancelled`) bypass the
 * throttle by default so consumers don't miss the moment a download
 * settles.
 */
export interface SubscribeKeyOptions {
  /**
   * Minimum gap (in ms) between listener invocations. `0` (default)
   * disables throttling. A trailing call is scheduled if events keep
   * landing inside the window so the final state is never lost.
   */
  everyMs?: number;
  /**
   * Wake the listener immediately when `bytesReceived` advances by
   * this many bytes since the last invocation, regardless of
   * `everyMs`. Useful when total size is unknown (`percent` is
   * `null`).
   */
  deltaBytes?: number;
  /**
   * Wake the listener immediately when `percent` advances by at
   * least this many percentage points (0–100), regardless of
   * `everyMs`. Ignored when `percent` is `null`.
   */
  deltaPercent?: number;
  /**
   * Always invoke the listener when `status` flips to a terminal
   * value (`complete` / `failed` / `cancelled`). Default: `true`.
   * Useful to keep on so a finished progress bar always settles to
   * 100%.
   */
  passthroughTerminal?: boolean;
}

/**
 * Wrap a {@link CacheStore.subscribeKey} subscription with
 * throttle / coalesce semantics. Use this from a hook layer when you
 * want to limit re-render rate without sacrificing the snapshot's
 * accuracy:
 *
 * ```ts
 * const unsub = subscribeKeyThrottled(store, key, () => {
 *   const dl = store.getDownload(key);
 *   render(dl);
 * }, { everyMs: 100, deltaPercent: 5 });
 * ```
 *
 * Returns the wrapping unsubscribe function - calling it both
 * detaches from the store *and* clears any pending trailing call.
 */
export function subscribeKeyThrottled(
  store: CacheStore,
  key: string,
  listener: () => void,
  opts?: SubscribeKeyOptions,
): () => void {
  const everyMs = opts?.everyMs ?? 0;
  const deltaBytes = opts?.deltaBytes ?? 0;
  const deltaPercent = opts?.deltaPercent ?? 0;
  const passthroughTerminal = opts?.passthroughTerminal ?? true;

  if (everyMs <= 0 && deltaBytes <= 0 && deltaPercent <= 0) {
    return store.subscribeKey(key, listener);
  }

  let lastFireMs = 0;
  let lastBytes = 0;
  let lastPercent = 0;
  let trailingTimer: ReturnType<typeof setTimeout> | null = null;

  const fire = (): void => {
    if (trailingTimer) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
    const dl = store.getDownload(key);
    lastFireMs = Date.now();
    lastBytes = dl?.bytesReceived ?? lastBytes;
    lastPercent = dl?.percent ?? lastPercent;
    listener();
  };

  const onEvent = (): void => {
    const dl = store.getDownload(key);

    // Always pass through terminal transitions so the final UI state
    // is never lost behind a pending throttle window.
    if (passthroughTerminal && dl) {
      if (
        dl.status === "complete" ||
        dl.status === "failed" ||
        dl.status === "cancelled"
      ) {
        fire();
        return;
      }
    }

    // Byte / percent delta gates fire immediately when met.
    if (dl) {
      if (deltaBytes > 0 && dl.bytesReceived - lastBytes >= deltaBytes) {
        fire();
        return;
      }
      if (
        deltaPercent > 0 &&
        dl.percent !== null &&
        (dl.percent - lastPercent) * 100 >= deltaPercent
      ) {
        fire();
        return;
      }
    }

    // Time-based gate. If we're still inside the window, schedule a
    // trailing call so the final state is delivered once the window
    // elapses (matches `HandleSubscribeOptions.trailing: true`
    // default).
    if (everyMs > 0) {
      const elapsed = Date.now() - lastFireMs;
      if (elapsed >= everyMs) {
        fire();
      } else if (!trailingTimer) {
        trailingTimer = setTimeout(fire, everyMs - elapsed);
      }
    } else {
      // No time gate, but delta-only didn't fire either - drop event.
    }
  };

  const unsub = store.subscribeKey(key, onEvent);
  return () => {
    if (trailingTimer) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
    unsub();
  };
}

/**
 * A row in the keyed cache store.
 *
 * Equivalent to a {@link CacheEntry} (the on-disk metadata) decorated with two
 * runtime-only fields the store maintains for hook consumers:
 *
 *  - `src` - the local file URI / data URI the entry can be served from. Set
 *    once `cache.get()` resolves (or, for entries seeded by `cacheStored`
 *    events, the next time the entry is resolved). `null` while the entry is
 *    only known by metadata.
 *  - `error` - last-known error message for this key. Survives across renders
 *    so consumers can show a persistent error banner without re-running a
 *    failed fetch. Cleared on the next successful resolve.
 *
 * Live, transient resolve state (loading flag, percent progress, status enum)
 * is **not** carried here - those overlap with the per-request
 * {@link Handle} and the per-key entry in `downloads`. Read them off
 * the Handle returned by `cache.get()` / `store.resolve()`, or off
 * `snapshot.downloads[key]` if you only need progress.
 */
export interface StoreEntry extends CacheEntry {
  src: string | null;
  error: string | null;
}

/** Immutable snapshot of cache state at a point in time. */
export interface CacheSnapshot {
  metrics: CacheMetrics;
  queue: QueueState;
  downloads: Readonly<Record<string, DownloadState>>;
  entries: Readonly<Record<string, StoreEntry>>;
  activeCount: number;
  lastEvent: CacheEvent | null;
}

/** Signed URL resolver - returns a concrete URL and optional expiry. */
export interface SignedUrlResult {
  url: string;
  expiresAt?: number;
}

/** Resolver function for signed URLs. */
export type SignedUrlResolver = (key: string) => SignedUrlResult | Promise<SignedUrlResult>;

/**
 * Options for resolve().
 *
 * A deliberate subset of {@link CacheRequestOptions}: the fields that survive
 * a bridge crossing and mean something for a *reactive* read. Fetch-time-only
 * handles (`signal`, `body`, `onProgress`) are excluded - the store owns the
 * request lifecycle, so a hook can't hold the other end of them.
 */
export interface ResolveOptions {
  cacheKey?: string;
  resolveSignedUrl?: SignedUrlResolver;
  strategy?: StrategyOption;
  priority?: Priority;
  ttl?: number;
  tags?: string[];
  pinned?: boolean;
  /** Extra request headers for this resolve - auth tokens, CDN signatures. */
  headers?: Record<string, string>;
  /** Retry policy for this resolve, overriding the cache-level default. */
  retry?: RetryConfig;
}

/**
 * Awaitable result returned by `store.resolve()`. On the JS core this is a
 * full {@link Handle}; on the RN backend store it's the
 * `Promise<BackendCachedMedia> & { cancel?(): void }` returned by
 * `backend.get()`. Both shapes are thenable and optionally cancellable, so
 * the shared interface widens to that lowest common denominator.
 */
export type StoreResolveResult =
  PromiseLike<unknown> & { cancel?: () => void };

/** Framework-agnostic observable store for cache state. */
export interface CacheStore {
  /**
   * Subscribe to *every* state change. Suitable for whole-snapshot
   * consumers (Redux / Zustand / MobX projections, `useCacheState`).
   * For hooks that only care about a single keyed row, prefer
   * {@link CacheStore.subscribeKey} - it skips the global fan-out.
   */
  subscribe(listener: () => void): () => void;
  /**
   * Subscribe to changes that affect a single cache key.
   *
   * The listener fires when:
   *  - any event with `event.key === key` is observed (download
   *    started / progress / completed / failed / cancelled, cache
   *    hit / miss / stored / evicted / expired / invalidated /
   *    sync-orphaned / revalidated), or
   *  - `cacheCleared` is observed (every key listener fires because
   *    every keyed row is now gone), or
   *  - `store.resolve(...)` patches `entries[key].src` /
   *    `entries[key].error` directly.
   *
   * Listeners are *not* invoked for events that affect unrelated
   * keys, nor for keyless events such as `cacheSyncCompleted`. This
   * drops the per-event listener fan-out from O(total subscribed
   * hooks) to O(hooks bound to this key) - typically 1 - making the
   * store O(1) per event under heavy hook usage (e.g. infinite-scroll
   * image grids).
   *
   * Returns an unsubscribe function. Pass the same function reference
   * to remove the listener; calling unsubscribe multiple times is a
   * no-op.
   */
  subscribeKey(key: string, listener: () => void): () => void;
  getSnapshot(): CacheSnapshot;
  getDownload(key: string): DownloadState | null;
  getLastEventType(): CacheEventType | null;
  /**
   * Kick off a fetch for `urlOrKey` and return the underlying download
   * handle (a {@link Handle} on the JS core; a backend-specific
   * cancellable promise on RN). The store passively observes cache events
   * and keeps `entries[key]` / `downloads[key]` in sync - callers who only
   * care about the snapshot can ignore the return value.
   *
   * Returns `null` only when:
   *  - the entry is already cached and a fresh fetch isn't needed, or
   *  - a request for the same key is already in flight (the in-flight
   *    handle is owned by the earlier caller and isn't safe to surface a
   *    second time).
   */
  resolve(urlOrKey: string, options?: ResolveOptions): StoreResolveResult | null;
  /**
   * The body of `key`'s network-only result, which no entry stores: the React
   * Native store keeps the result while a hook shows its row. `null` for a
   * stored entry; absent on stores whose rows are all stored.
   */
  inMemoryBody?(key: string): InMemoryBody | null;
  destroy(): void;
}

/** A network-only result's body, read from memory. */
export interface InMemoryBody {
  data(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

// ─── All event types we subscribe to ─────────────────────

/**
 * Always-on events. Low frequency, cheap to observe - the store
 * subscribes to these unconditionally so `entries` / `downloads` /
 * `metrics` snapshot slices stay accurate even when no UI is mounted.
 */
const ALWAYS_ON_EVENTS: CacheEventType[] = [
  "mediaRequested",
  "downloadStarted",
  "downloadCompleted",
  "downloadFailed",
  "downloadCancelled",
  "cacheHit",
  "cacheMiss",
  "cacheStored",
  "cacheEvicted",
  "cacheExpired",
  "cacheInvalidated",
  "cacheCleared",
  "cacheSyncOrphaned",
  "cacheSyncCompleted",
  "entryRevalidated",
  "error",
];

/**
 * High-frequency events that the store only subscribes to lazily -
 * the cache emitter gates emission on `hasListenersFor(type)`, so as
 * long as the store doesn't register a listener, the cache won't
 * allocate progress event objects or stream the response body in
 * chunks. The store attaches/detaches its listener as `subscribe()`
 * / `subscribeKey()` consumers come and go.
 */
const LAZY_EVENTS: CacheEventType[] = ["downloadProgress"];

// ─── Implementation ──────────────────────────────────────

function entryToStoreEntry(
  m: CacheEntry,
  existing?: StoreEntry | null,
): StoreEntry {
  return {
    ...m,
    src: existing?.src ?? null,
    error: existing?.error ?? null,
  };
}

/**
 * Creates a framework-agnostic observable store that tracks cache state.
 *
 * The store subscribes to all cache events and maintains an immutable
 * snapshot. Per-mutation updates are incremental (single `getEntrySync(key)`
 * lookup) - there's no full `cache.listAll()` rebuild on the hot path.
 *
 * Compatible with React's `useSyncExternalStore`, Redux, Zustand, and MobX.
 * Zero overhead when not created - the cache works in silence without it.
 */
export function createCacheStore(cache: MediaCache): CacheStore {
  const log = logOf(cache).child({ plugin: "state-store" });
  const listeners = new Set<() => void>();
  // Per-key listener buckets - populated by `subscribeKey()`. Each event
  // touches only the bucket(s) for the keys it actually affects, so hooks
  // like `useCachedEntry(store, "foo")` aren't woken by events for "bar".
  const keyedListeners = new Map<string, Set<() => void>>();
  const downloads = new Map<string, DownloadState>();
  const unsubscribers: Array<() => void> = [];

  let entriesMap: Record<string, StoreEntry> = {};
  let frozenEntries: Readonly<Record<string, StoreEntry>> = Object.freeze({});
  let snapshot = buildSnapshot(cache, downloads, frozenEntries, null, null);
  let lastEventType: CacheEventType | null = null;
  let destroyed = false;

  function freezeEntries(): void {
    frozenEntries = Object.freeze({ ...entriesMap });
  }

  function refreshEntry(key: string): void {
    const fresh = cache.getEntrySync(key);
    if (fresh) {
      entriesMap[key] = entryToStoreEntry(fresh, entriesMap[key]);
    } else if (key in entriesMap) {
      delete entriesMap[key];
    }
    freezeEntries();
  }

  function rebuildSnapshot(event: CacheEvent | null): void {
    snapshot = buildSnapshot(
      cache,
      downloads,
      frozenEntries,
      event ?? snapshot.lastEvent,
      snapshot,
    );
  }

  function handleEvent(event: CacheEvent): void {
    updateDownloads(event, downloads);
    lastEventType = event.type;

    // Incremental, O(1) entry maintenance - no full list() rebuild on the hot
    // path. `cache.getEntrySync` is a Map lookup against the in-memory
    // metadata store.
    switch (event.type) {
      case "cacheStored":
      case "cacheInvalidated":
      case "cacheExpired":
      case "downloadCompleted":
      case "entryRevalidated":
      case "cacheHit":
      case "cacheMiss":
      case "cacheSyncOrphaned":
      case "cacheSyncCompleted":
        if (event.key) refreshEntry(event.key);
        break;

      case "cacheEvicted":
        if (event.key && entriesMap[event.key]) {
          delete entriesMap[event.key];
          freezeEntries();
        }
        break;

      case "cacheCleared":
        entriesMap = {};
        freezeEntries();
        break;

      case "downloadFailed": {
        if (event.key) {
          const errMessage =
            (event as CacheEvent & { error?: string }).error ?? "download failed";
          const existing = entriesMap[event.key];
          if (existing) {
            entriesMap[event.key] = { ...existing, error: errMessage };
            freezeEntries();
          }
        }
        break;
      }
    }

    rebuildSnapshot(event);
    notifyForEvent(event);

    // Terminal download events are emitted from inside the download's own
    // execute path - BEFORE the DownloadQueue's `.finally()` decrements its
    // active counter. The snapshot built above therefore still counts the
    // finished download as active, and since no further event follows the
    // decrement, it would stay stale forever (activeCount pinned at 1 after
    // the last download). Reconcile once the current task settles.
    switch (event.type) {
      case "downloadCompleted":
      case "downloadFailed":
      case "downloadCancelled":
      case "cacheStored":
        scheduleQueueReconcile();
        break;
    }
  }

  let queueReconcileScheduled = false;
  function scheduleQueueReconcile(): void {
    if (queueReconcileScheduled) return;
    queueReconcileScheduled = true;
    setTimeout(() => {
      queueReconcileScheduled = false;
      if (destroyed) return;
      const live = cache.getQueueState();
      if (
        live.active !== snapshot.queue.active ||
        live.queued !== snapshot.queue.queued
      ) {
        rebuildSnapshot(null);
        notifyAll();
      }
    }, 0);
  }

  for (const type of ALWAYS_ON_EVENTS) {
    unsubscribers.push(cache.on(type, handleEvent));
  }

  // Lazy `downloadProgress` subscription. The cache emitter gates
  // event emission on `hasListenersFor("downloadProgress", key)` -
  // if neither the store nor any handle is listening, the cache
  // skips chunked-body streaming and per-chunk allocation entirely.
  // We track our own lazy attachment so progress flows only while at
  // least one consumer (`subscribe` / `subscribeKey`) is interested.
  let lazyUnsubscribers: Array<() => void> = [];
  function attachLazyListeners(): void {
    if (lazyUnsubscribers.length > 0) return;
    for (const type of LAZY_EVENTS) {
      lazyUnsubscribers.push(cache.on(type, handleEvent));
    }
  }
  function detachLazyListeners(): void {
    if (lazyUnsubscribers.length === 0) return;
    for (const off of lazyUnsubscribers) off();
    lazyUnsubscribers = [];
  }
  function syncLazyListeners(): void {
    const wantsProgress = listeners.size > 0 || keyedListeners.size > 0;
    if (wantsProgress) attachLazyListeners();
    else detachLazyListeners();
  }

  // Initial entries hydration - single `cache.listAll()` at startup, then
  // incremental from events.
  void (async () => {
    try {
      const fresh = await cache.listAll();
      if (fresh.length === 0) return; // nothing to project
      const map: Record<string, StoreEntry> = {};
      for (const m of fresh) map[m.key] = entryToStoreEntry(m);
      entriesMap = map;
      freezeEntries();
      rebuildSnapshot(null);
      // Initial hydration touched real entries - wake the per-key
      // listeners that were registered before hydration finished.
      notifyAll();
    } catch (err) {
      // The store still works, but it starts empty: every already-cached entry
      // reads as a miss until something touches it, which looks like a cache
      // that forgot everything.
      log.warn("index.refresh_failed", {
        reason: "store-hydration",
        error: asError(err),
        message: "the store starts empty, so cached entries read as misses until touched",
      });
    }
  })();

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    syncLazyListeners();
    return () => {
      listeners.delete(listener);
      syncLazyListeners();
    };
  }

  function subscribeKey(key: string, listener: () => void): () => void {
    let bucket = keyedListeners.get(key);
    if (!bucket) {
      bucket = new Set();
      keyedListeners.set(key, bucket);
    }
    bucket.add(listener);
    syncLazyListeners();
    return () => {
      const b = keyedListeners.get(key);
      if (!b) return;
      b.delete(listener);
      if (b.size === 0) keyedListeners.delete(key);
      syncLazyListeners();
    };
  }

  function getSnapshot(): CacheSnapshot {
    return snapshot;
  }

  function getDownload(key: string): DownloadState | null {
    return downloads.get(key) ?? null;
  }

  function destroy(): void {
    destroyed = true;
    for (const unsub of unsubscribers) unsub();
    unsubscribers.length = 0;
    detachLazyListeners();
    listeners.clear();
    keyedListeners.clear();
    downloads.clear();
  }

  function callListener(listener: () => void): void {
    try {
      listener();
    } catch (err) {
      // Isolating the store from a broken subscriber is right, but the
      // subscriber's own error would otherwise vanish - and a component that
      // throws on every render update is invisible from the outside.
      log.error("listener.threw", { reason: "store-subscriber", error: asError(err) });
    }
  }

  /** Fire every global subscriber. */
  function notifyGlobal(): void {
    for (const listener of listeners) callListener(listener);
  }

  /** Fire per-key listeners for a single key (no globals). */
  function notifyKeyed(key: string): void {
    const bucket = keyedListeners.get(key);
    if (!bucket) return;
    for (const listener of bucket) callListener(listener);
  }

  /** Fire per-key listeners for *every* registered key. */
  function notifyAllKeyed(): void {
    for (const bucket of keyedListeners.values()) {
      for (const listener of bucket) callListener(listener);
    }
  }

  /**
   * Fire global subscribers + every per-key listener. Used after
   * mutations that affect the whole snapshot (e.g. initial list()
   * hydration) where we don't have a single `event.key` to dispatch on.
   */
  function notifyAll(): void {
    notifyGlobal();
    notifyAllKeyed();
  }

  /**
   * Fire global subscribers + the per-key listener bucket for `key`.
   * Used by `resolve()` side effects that mutate `entries[key]` directly
   * outside the cache event stream.
   */
  function notifyForKey(key: string): void {
    notifyGlobal();
    notifyKeyed(key);
  }

  /**
   * Fire global subscribers + per-key listeners that match the event:
   *  - `cacheCleared` → every key bucket (the snapshot is wiped);
   *  - keyed events → just the bucket for `event.key`;
   *  - keyless events (e.g. `cacheSyncCompleted`) → globals only.
   */
  function notifyForEvent(event: CacheEvent): void {
    notifyGlobal();
    if (event.type === "cacheCleared") {
      notifyAllKeyed();
      return;
    }
    if (event.key) notifyKeyed(event.key);
  }

  // Track in-flight resolves so back-to-back `resolve()` calls for the same
  // key dedupe at the store boundary too. We can't return the original handle
  // (its consumer owns its lifecycle) - null signals "in flight elsewhere".
  const inFlightResolves = new Map<string, Handle>();

  function resolve(urlOrKey: string, options?: ResolveOptions): StoreResolveResult | null {
    const key = options?.cacheKey ?? urlOrKey;

    // If already cached AND not chasing an expired signed URL, no work to do.
    const existing = entriesMap[key];
    const inflight = inFlightResolves.get(key);
    if (inflight) return null;
    // `src !== null`, not `src` - the two falsy values mean opposite things.
    // `null` is "never resolved", which is how startup hydration seeds every
    // entry `cache.listAll()` reports, and those still need a resolve to get a
    // URL. `""` is a *completed* resolve that had no URL to offer, which is the
    // honest answer for memory storage off the web; treating it as unresolved
    // re-fetches something already cached on every call.
    if (existing?.complete && existing.src !== null) {
      // Mirror the signed-URL refresh logic that lives in `cache.get()` -
      // if the URL is still valid we can serve from cache without going to
      // the network.
      const expiresAt = existing.signedUrlExpiresAt;
      if (!expiresAt || expiresAt > Date.now() + 30_000) {
        return null;
      }
    }

    // Clear stale error before kicking off a new attempt so consumers don't
    // see a phantom failed-state for a request that's about to start.
    if (existing?.error) {
      entriesMap[key] = { ...existing, error: null };
      freezeEntries();
      rebuildSnapshot(null);
      notifyForKey(key);
    }

    // Delegate the actual fetch to `cache.get()` - same code path users
    // would invoke directly. The cache handles dedup, signed-URL refresh,
    // 403 retries, SWR, etc. The store just observes the events that fall
    // out of it and keeps `entries[key].src` populated so the snapshot
    // exposes a stable local file URL after resolution.
    const requestOpts: CacheRequestOptions = {
      strategy: options?.strategy,
      priority: options?.priority,
      ttl: options?.ttl,
      tags: options?.tags,
      pinned: options?.pinned,
      cacheKey: options?.cacheKey,
      resolveSignedUrl: options?.resolveSignedUrl,
    };
    const handle = cache.get(urlOrKey, requestOpts);
    inFlightResolves.set(key, handle);

    handle
      .then((result: CachedMedia) => {
        const resolvedKey = result.metadata.key;
        const cur = entriesMap[resolvedKey] ?? entriesMap[key];
        const target = cur ?? entryToStoreEntry(result.metadata);
        entriesMap[resolvedKey] = {
          ...target,
          ...result.metadata,
          src: result.src,
          error: null,
        };
        freezeEntries();
        rebuildSnapshot(null);
        notifyForKey(resolvedKey);
        // If the cache promoted us under a different key (e.g. signed
        // URL resolved to a different stable key), wake listeners on
        // the *original* key too - they're tracking the URL the caller
        // asked for, not the canonical key.
        if (resolvedKey !== key) notifyKeyed(key);
      })
      .catch((err: unknown) => {
        const cur = entriesMap[key];
        if (cur) {
          entriesMap[key] = {
            ...cur,
            error: err instanceof Error ? err.message : String(err),
          };
          freezeEntries();
          rebuildSnapshot(null);
          notifyForKey(key);
        } else {
          // No entry to write to, but consumers tracking this key still
          // want to know the resolve attempt finished.
          notifyKeyed(key);
        }
      })
      .finally(() => {
        inFlightResolves.delete(key);
      });

    return handle;
  }

  function getLastEventType(): CacheEventType | null {
    return lastEventType;
  }

  return {
    subscribe,
    subscribeKey,
    getSnapshot,
    getDownload,
    getLastEventType,
    resolve,
    destroy,
  };
}

// ─── Internal Helpers ────────────────────────────────────

function shallowEqual<T extends object>(a: T, b: T): boolean {
  const keysA = Object.keys(a) as (keyof T)[];
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function buildSnapshot(
  cache: MediaCache,
  downloads: Map<string, DownloadState>,
  entries: Readonly<Record<string, StoreEntry>>,
  lastEvent: CacheEvent | null,
  prev: CacheSnapshot | null
): CacheSnapshot {
  const metrics = cache._metricsSync();
  const queue = cache.getQueueState();

  const reusedMetrics =
    prev && shallowEqual(metrics, prev.metrics)
      ? prev.metrics
      : metrics;

  const reusedQueue =
    prev && shallowEqual(queue, prev.queue)
      ? prev.queue
      : queue;

  const reusedEntries = prev && entries === prev.entries ? prev.entries : entries;

  const downloadsRecord: Record<string, DownloadState> = {};
  for (const [key, state] of downloads) {
    downloadsRecord[key] = state;
  }

  return Object.freeze({
    metrics: reusedMetrics,
    queue: reusedQueue,
    downloads: Object.freeze(downloadsRecord),
    entries: reusedEntries,
    activeCount: queue.active,
    lastEvent,
  });
}

function updateDownloads(
  event: CacheEvent,
  downloads: Map<string, DownloadState>
): void {
  const key = event.key;
  if (!key) return;

  switch (event.type) {
    case "downloadStarted":
      downloads.set(key, {
        url: event.url ?? key,
        key,
        status: "downloading",
        bytesReceived: 0,
        totalBytes: null,
        percent: null,
        startedAt: event.timestamp,
      });
      break;

    case "downloadProgress": {
      const existing = downloads.get(key);
      const progress = event as CacheDownloadProgressEvent;
      downloads.set(key, {
        url: existing?.url ?? event.url ?? key,
        key,
        status: "downloading",
        bytesReceived: progress.bytesReceived,
        totalBytes: progress.totalBytes,
        percent: progress.percent,
        startedAt: existing?.startedAt ?? event.timestamp,
      });
      break;
    }

    case "downloadCompleted": {
      const existing = downloads.get(key);
      if (existing) {
        downloads.set(key, {
          ...existing,
          status: "complete",
          percent: 1,
        });
      }
      break;
    }

    case "downloadFailed": {
      const existing = downloads.get(key);
      if (existing) {
        downloads.set(key, { ...existing, status: "failed" });
      }
      break;
    }

    case "downloadCancelled": {
      const existing = downloads.get(key);
      if (existing) {
        downloads.set(key, { ...existing, status: "cancelled" });
      }
      break;
    }

    // mediaRequested initializes as pending before downloadStarted
    case "mediaRequested": {
      if (!downloads.has(key)) {
        downloads.set(key, {
          url: event.url ?? key,
          key,
          status: "pending",
          bytesReceived: 0,
          totalBytes: null,
          percent: null,
          startedAt: event.timestamp,
        });
      }
      break;
    }
  }
}
