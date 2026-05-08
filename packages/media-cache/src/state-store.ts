import type {
  MediaCache,
  CacheMetrics,
  CacheEntry,
  QueueState,
  CacheEvent,
  CacheEventType,
  CacheDownloadProgressEvent,
  DownloadHandle,
  CacheRequestOptions,
  CachedMedia,
  CacheStrategy,
  Priority,
} from "./types.js";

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
 * A row in the keyed cache store.
 *
 * Equivalent to a {@link CacheEntry} (the on-disk metadata) decorated with two
 * runtime-only fields the store maintains for hook consumers:
 *
 *  - `src` — the local file URI / data URI the entry can be served from. Set
 *    once `cache.get()` resolves (or, for entries seeded by `cacheStored`
 *    events, the next time the entry is resolved). `null` while the entry is
 *    only known by metadata.
 *  - `error` — last-known error message for this key. Survives across renders
 *    so consumers can show a persistent error banner without re-running a
 *    failed fetch. Cleared on the next successful resolve.
 *
 * Live, transient resolve state (loading flag, percent progress, status enum)
 * is **not** carried here — those overlap with the per-request
 * {@link DownloadHandle} and the per-key entry in `downloads`. Read them off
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

/** Signed URL resolver — returns a concrete URL and optional expiry. */
export interface SignedUrlResult {
  url: string;
  expiresAt?: number;
}

/** Resolver function for signed URLs. */
export type SignedUrlResolver = (key: string) => SignedUrlResult | Promise<SignedUrlResult>;

/** Options for resolve(). */
export interface ResolveOptions {
  cacheKey?: string;
  resolveSignedUrl?: SignedUrlResolver;
  strategy?: CacheStrategy;
  priority?: Priority;
  ttl?: number;
  tags?: string[];
  pinned?: boolean;
}

/**
 * Awaitable result returned by `store.resolve()`. On the JS core this is a
 * full {@link DownloadHandle}; on the RN backend store it's the
 * `Promise<BackendCachedMedia> & { cancel?(): void }` returned by
 * `backend.get()`. Both shapes are thenable and optionally cancellable, so
 * the shared interface widens to that lowest common denominator.
 */
export type StoreResolveResult =
  PromiseLike<unknown> & { cancel?: () => void };

/** Framework-agnostic observable store for cache state. */
export interface CacheStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): CacheSnapshot;
  getDownload(key: string): DownloadState | null;
  getLastEventType(): CacheEventType | null;
  /**
   * Kick off a fetch for `urlOrKey` and return the underlying download
   * handle (a {@link DownloadHandle} on the JS core; a backend-specific
   * cancellable promise on RN). The store passively observes cache events
   * and keeps `entries[key]` / `downloads[key]` in sync — callers who only
   * care about the snapshot can ignore the return value.
   *
   * Returns `null` only when:
   *  - the entry is already cached and a fresh fetch isn't needed, or
   *  - a request for the same key is already in flight (the in-flight
   *    handle is owned by the earlier caller and isn't safe to surface a
   *    second time).
   */
  resolve(urlOrKey: string, options?: ResolveOptions): StoreResolveResult | null;
  destroy(): void;
}

// ─── All event types we subscribe to ─────────────────────

const ALL_EVENTS: CacheEventType[] = [
  "mediaRequested",
  "downloadStarted",
  "downloadProgress",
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
 * lookup) — there's no full `cache.list()` rebuild on the hot path.
 *
 * Compatible with React's `useSyncExternalStore`, Redux, Zustand, and MobX.
 * Zero overhead when not created — the cache works in silence without it.
 */
export function createCacheStore(cache: MediaCache): CacheStore {
  const listeners = new Set<() => void>();
  const downloads = new Map<string, DownloadState>();
  const unsubscribers: Array<() => void> = [];

  let entriesMap: Record<string, StoreEntry> = {};
  let frozenEntries: Readonly<Record<string, StoreEntry>> = Object.freeze({});
  let snapshot = buildSnapshot(cache, downloads, frozenEntries, null, null);
  let lastEventType: CacheEventType | null = null;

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

    // Incremental, O(1) entry maintenance — no full list() rebuild on the hot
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
    notify();
  }

  for (const type of ALL_EVENTS) {
    unsubscribers.push(cache.on(type, handleEvent));
  }

  // Initial entries hydration — single `cache.list()` at startup, then
  // incremental from events.
  void (async () => {
    try {
      const fresh = await cache.list();
      const map: Record<string, StoreEntry> = {};
      for (const m of fresh) map[m.key] = entryToStoreEntry(m);
      entriesMap = map;
      freezeEntries();
      rebuildSnapshot(null);
      notify();
    } catch {
      // list() failure should not break the store
    }
  })();

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function getSnapshot(): CacheSnapshot {
    return snapshot;
  }

  function getDownload(key: string): DownloadState | null {
    return downloads.get(key) ?? null;
  }

  function destroy(): void {
    for (const unsub of unsubscribers) unsub();
    unsubscribers.length = 0;
    listeners.clear();
    downloads.clear();
  }

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Listener errors must never break the store
      }
    }
  }

  // Track in-flight resolves so back-to-back `resolve()` calls for the same
  // key dedupe at the store boundary too. We can't return the original handle
  // (its consumer owns its lifecycle) — null signals "in flight elsewhere".
  const inFlightResolves = new Map<string, DownloadHandle>();

  function resolve(urlOrKey: string, options?: ResolveOptions): StoreResolveResult | null {
    const key = options?.cacheKey ?? urlOrKey;

    // If already cached AND not chasing an expired signed URL, no work to do.
    const existing = entriesMap[key];
    const inflight = inFlightResolves.get(key);
    if (inflight) return null;
    if (existing?.complete && existing.src) {
      // Mirror the signed-URL refresh logic that lives in `cache.get()` —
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
      notify();
    }

    // Delegate the actual fetch to `cache.get()` — same code path users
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
        const cur = entriesMap[result.metadata.key] ?? entriesMap[key];
        const target = cur ?? entryToStoreEntry(result.metadata);
        entriesMap[result.metadata.key] = {
          ...target,
          ...result.metadata,
          src: result.src,
          error: null,
        };
        freezeEntries();
        rebuildSnapshot(null);
        notify();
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
          notify();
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

  return { subscribe, getSnapshot, getDownload, getLastEventType, resolve, destroy };
}

// ─── Internal Helpers ────────────────────────────────────

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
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
  const metrics = cache.getMetrics();
  const queue = cache.getQueueState();

  const reusedMetrics =
    prev && shallowEqual(metrics as unknown as Record<string, unknown>, prev.metrics as unknown as Record<string, unknown>)
      ? prev.metrics
      : metrics;

  const reusedQueue =
    prev && shallowEqual(queue as unknown as Record<string, unknown>, prev.queue as unknown as Record<string, unknown>)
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
