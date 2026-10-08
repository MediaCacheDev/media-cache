import type {
  MediaCache,
  BackendLog,
  BackendCacheEvent,
  BackendCacheMetrics,
  BackendCacheEntry,
  BackendCachedMedia,
  BackendEventType,
} from "./backend.js";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  InMemoryBody,
  StoreEntry,
  ResolveOptions,
} from "../state-store.js";
import type {
  CacheMetrics,
  QueueState,
  CacheEntry,
  CacheEvent,
  CacheEventType,
  Priority,
} from "../types.js";
import { asError } from "../errors.js";
import { silentLog } from "../logging/index.js";
import { getBoundIndex, type BoundIndex } from "./jsi-index.js";

// ─── Backend → CacheStore event type mapping ─────────────

const BACKEND_TO_CACHE_EVENT: Record<BackendEventType, CacheEventType> = {
  mediaRequested: "mediaRequested",
  downloadStarted: "downloadStarted",
  downloadProgress: "downloadProgress",
  downloadCompleted: "downloadCompleted",
  downloadFailed: "downloadFailed",
  downloadCancelled: "downloadCancelled",
  cacheHit: "cacheHit",
  cacheMiss: "cacheMiss",
  cacheStored: "cacheStored",
  cacheEvicted: "cacheEvicted",
  cacheExpired: "cacheExpired",
  cacheInvalidated: "cacheInvalidated",
  cacheCleared: "cacheCleared",
  cacheSyncOrphaned: "cacheSyncOrphaned",
  cacheSyncCompleted: "cacheSyncCompleted",
  entryRevalidated: "entryRevalidated",
  error: "error",
  fetchSuppressed: "fetchSuppressed",
  failureRemembered: "failureRemembered",
  failureCleared: "failureCleared",
};

/**
 * Always-on backend events. The store subscribes to these
 * unconditionally so `entries` / `downloads` / `metrics` snapshot
 * slices stay accurate even when no UI is mounted.
 */
const ALWAYS_ON_BACKEND_EVENTS: BackendEventType[] = (
  Object.keys(BACKEND_TO_CACHE_EVENT) as BackendEventType[]
).filter((t) => t !== "downloadProgress");

/**
 * High-frequency backend events the store subscribes to lazily -
 * only while at least one consumer (`subscribe()` / `subscribeCacheKey()`)
 * is interested. Saves the per-event Map mutation, snapshot rebuild,
 * and React-tree fan-out when no UI is observing progress; some
 * backend implementations (e.g. capacitor on web) may also gate
 * native emission on listener count via their own
 * `hasListenersFor`-style mechanism.
 */
const LAZY_BACKEND_EVENTS: BackendEventType[] = ["downloadProgress"];

const EMPTY_BY_PRIORITY: Record<Priority, number> = {
  high: 0, normal: 0, low: 0, background: 0,
};

// ─── Metrics mapping ──────────────────────────────────────

function backendMetricsToCacheMetrics(m: BackendCacheMetrics): CacheMetrics {
  return {
    totalRequests: m.totalRequests,
    cacheHits: m.cacheHits,
    cacheMisses: m.cacheMisses,
    hitRate: m.hitRate,
    totalBytesDownloaded: m.totalBytesDownloaded,
    totalBytesServedFromCache: m.totalBytesServedFromCache,
    bandwidthSaved: m.bandwidthSaved,
    bandwidthSavedPercent: m.bandwidthSavedPercent,
    avgCacheLatencyMs: m.avgCacheLatencyMs,
    avgNetworkLatencyMs: m.avgNetworkLatencyMs,
    totalErrors: m.totalErrors,
    totalRetries: m.totalRetries,
    failedDownloads: m.failedDownloads,
    activeDownloads: m.activeDownloads,
    queuedDownloads: m.queuedDownloads,
    completedDownloads: m.completedDownloads,
    suppressedRequests: m.suppressedRequests,
    activeFailures: m.activeFailures,
  };
}

// ─── Entry mapping ────────────────────────────────────────

function backendEntryToStoreEntry(
  e: BackendCacheEntry,
  existing?: StoreEntry | null,
): StoreEntry {
  return {
    cacheKey: e.cacheKey,
    url: e.url,
    filename: e.cacheKey,
    size: e.cachedBytes,
    contentType: null,
    etag: null,
    lastModified: null,
    createdAt: e.createdAt,
    lastAccessedAt: e.lastAccessedAt,
    expiresAt: e.expiresAt || null,
    swrExpiresAt: null,
    ttl: null,
    strategy: "cache-first",
    tags: [],
    version: null,
    storedHash: null,
    headers: {},
    bytesReceived: e.cachedBytes,
    totalBytes: e.totalSize,
    complete: e.complete,
    stale: false,
    signedUrlExpiresAt: existing?.signedUrlExpiresAt ?? null,
    score: 0,
    accessCount: 0,
    pinned: e.pinned ?? false,
    src: existing?.src ?? null,
    error: existing?.error ?? null,
  };
}

// ─── Download tracking (mirrors state-store.ts logic) ─────

function updateDownloads(
  event: BackendCacheEvent,
  downloads: Map<string, DownloadState>,
): void {
  const cacheKey = event.cacheKey;
  if (!cacheKey) return;

  const now = Date.now();

  switch (event.type) {
    case "mediaRequested":
      // Initialise as `pending` before the bridge confirms the
      // download has actually started. Some plugins emit
      // `mediaRequested`; others go straight to `downloadStarted` -
      // the next branch handles both paths idempotently.
      if (!downloads.has(cacheKey)) {
        downloads.set(cacheKey, {
          url: cacheKey,
          cacheKey,
          status: "pending",
          bytesReceived: 0,
          totalBytes: null,
          percent: null,
          startedAt: now,
        });
      }
      break;

    case "downloadStarted":
      downloads.set(cacheKey, {
        url: downloads.get(cacheKey)?.url ?? cacheKey,
        cacheKey,
        status: "downloading",
        bytesReceived: 0,
        totalBytes: null,
        percent: null,
        startedAt: now,
      });
      break;

    case "downloadProgress": {
      const existing = downloads.get(cacheKey);
      // `totalBytes` is propagated from the native side via the
      // event payload (added 2026-05-09). Older plugin builds that
      // don't send it leave the field `undefined`, in which case we
      // keep the previous value to avoid clobbering a known total.
      const nextTotal =
        event.totalBytes !== undefined
          ? event.totalBytes
          : existing?.totalBytes ?? null;
      downloads.set(cacheKey, {
        url: existing?.url ?? cacheKey,
        cacheKey,
        status: "downloading",
        bytesReceived: event.sizeBytes ?? existing?.bytesReceived ?? 0,
        totalBytes: nextTotal,
        percent: event.percent ?? existing?.percent ?? null,
        startedAt: existing?.startedAt ?? now,
      });
      break;
    }

    case "downloadCompleted": {
      const existing = downloads.get(cacheKey);
      if (existing) {
        downloads.set(cacheKey, { ...existing, status: "complete", percent: 1 });
      }
      break;
    }

    case "downloadFailed": {
      const existing = downloads.get(cacheKey);
      if (existing) {
        downloads.set(cacheKey, { ...existing, status: "failed" });
      }
      break;
    }

    case "downloadCancelled": {
      const existing = downloads.get(cacheKey);
      if (existing) {
        downloads.set(cacheKey, { ...existing, status: "cancelled" });
      }
      break;
    }
  }
}

// ─── Snapshot builder ─────────────────────────────────────

function buildSnapshot(
  metrics: CacheMetrics,
  queue: QueueState,
  downloads: Map<string, DownloadState>,
  entries: Readonly<Record<string, StoreEntry>>,
  lastEvent: CacheEvent | null,
  prev: CacheSnapshot | null,
): CacheSnapshot {
  const reusedMetrics =
    prev && shallowEqual(metrics as any, prev.metrics as any)
      ? prev.metrics
      : metrics;

  const reusedQueue =
    prev && shallowEqual(queue as any, prev.queue as any)
      ? prev.queue
      : queue;

  const reusedEntries = prev && entries === prev.entries ? prev.entries : entries;

  const downloadsRecord: Record<string, DownloadState> = {};
  for (const [k, state] of downloads) {
    downloadsRecord[k] = state;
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

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const cacheKey of keysA) {
    if (a[cacheKey] !== b[cacheKey]) return false;
  }
  return true;
}

// ─── Default metrics ──────────────────────────────────────

const EMPTY_METRICS: CacheMetrics = {
  totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
  totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
  bandwidthSaved: 0, bandwidthSavedPercent: 0,
  avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
  totalErrors: 0, totalRetries: 0, failedDownloads: 0,
  activeDownloads: 0, queuedDownloads: 0, completedDownloads: 0,
  suppressedRequests: 0, activeFailures: 0,
};

// ─── Public API ───────────────────────────────────────────

/**
 * Creates a `CacheStore` backed by a `MediaCache` (typically a
 * `NativeMediaCache` over the C++ core).
 *
 * The store subscribes to all backend events for reactivity. On mutation
 * events, it reads one entry at a time for incremental O(1) updates
 * instead of pulling the full list.
 *
 * Entry reads take one of two transports, chosen once at construction:
 *  - **JSI fast path** (`globalThis.__mc_index` installed): the whole
 *    index, per-event entry refreshes, and the aggregated stats/metrics
 *    counters are read **synchronously** from the canonical C++ core - zero
 *    bridge round-trips, including on the per-event metrics refresh. This is
 *    the Tier 3 zero-copy sharing path (`rn-jsi-index-sharing-plan.md`).
 *  - **Bridge fallback** (default): an initial async `listAll()` hydrates the
 *    store, then `getEntry(cacheKey)` patches individual entries as events
 *    arrive.
 *
 * Metrics come directly from the C++ MetricsCollector over the bridge in
 * both cases.
 *
 * The returned `CacheStore` is directly compatible with:
 * - `useSyncExternalStore` (React 18+)
 * - `createReduxBinding` / `mediaCacheReducer`
 * - `createZustandSlice`
 * - `createMobxBinding`
 */
export function createBackendCacheStore(
  backend: MediaCache,
  parentLog: BackendLog = silentLog,
): CacheStore {
  const log = parentLog.child({ plugin: "backend-store" });
  // Tier 3 JSI fast path: when the native module installed
  // `globalThis.__mc_index`, entry metadata is read **synchronously** from
  // the canonical C++ index (zero bridge round-trips) for both the initial
  // hydration and per-event refreshes. Falls back to the async bridge
  // (`listAll()` / `getEntry()`) transparently when the host object is absent
  // (web, paper arch without JSI, mocked native module in tests).
  // See `rn-jsi-index-sharing-plan.md`.
  //
  // Resolved lazily per read rather than once at construction: JSI install
  // is eager on iOS but LAZY on Android (it only fires on the first body
  // read / put). A store created before that first trigger must still pick
  // the fast path up once it lands - so we re-probe `globalThis.__mc_index`
  // on every access. `getBoundIndex` is a cheap global lookup.
  const resolveIndex = (): BoundIndex | null => getBoundIndex(backend._nativeInstanceId, log);

  const listeners = new Set<() => void>();
  // Per-key listener buckets - populated by `subscribeCacheKey()`. Each event
  // touches only the bucket(s) for the keys it actually affects, so hooks
  // like `useCachedEntry(store, "foo")` aren't woken by events for "bar".
  const keyedListeners = new Map<string, Set<() => void>>();
  const downloads = new Map<string, DownloadState>();
  const unsubscribers: Array<() => void> = [];

  let entriesMap: Record<string, StoreEntry> = {};
  let frozenEntries: Readonly<Record<string, StoreEntry>> = Object.freeze({});
  // Network-only results, by key: nothing in the index backs their rows. Kept
  // because native frees the body (and its `src`) once JS collects the result.
  const heldResults = new Map<string, BackendCachedMedia>();
  let lastMetrics: CacheMetrics = EMPTY_METRICS;
  let metricsRefreshScheduled = false;
  let initialLoadScheduled = false;
  let lastEventType: CacheEventType | null = null;

  let snapshot = buildSnapshot(
    EMPTY_METRICS,
    { active: 0, queued: 0, byPriority: EMPTY_BY_PRIORITY },
    downloads,
    frozenEntries,
    null,
    null,
  );

  function callListener(listener: () => void): void {
    try {
      listener();
    } catch (err) {
      // The store survives a broken subscriber, but the subscriber's own error
      // would otherwise disappear entirely.
      log.error("listener.threw", { reason: "backend-store-subscriber", error: asError(err) });
    }
  }

  function notifyGlobal(): void {
    for (const listener of listeners) callListener(listener);
  }

  function notifyKeyed(cacheKey: string): void {
    const bucket = keyedListeners.get(cacheKey);
    if (!bucket) return;
    for (const listener of bucket) callListener(listener);
  }

  function notifyAllKeyed(): void {
    for (const bucket of keyedListeners.values()) {
      for (const listener of bucket) callListener(listener);
    }
  }

  /** Globals + every per-key bucket. Use after whole-snapshot mutations. */
  function notifyAll(): void {
    notifyGlobal();
    notifyAllKeyed();
  }

  /** Globals + just the per-key bucket for `cacheKey`. */
  function notifyForCacheKey(cacheKey: string): void {
    notifyGlobal();
    notifyKeyed(cacheKey);
  }

  /**
   * Globals + per-key listeners that match the event:
   *  - `cacheCleared` → every key bucket;
   *  - keyed events → just the bucket for `event.cacheKey`;
   *  - keyless events → globals only.
   */
  function notifyForEvent(eventType: CacheEventType, eventCacheKey: string | null): void {
    notifyGlobal();
    if (eventType === "cacheCleared") {
      notifyAllKeyed();
      return;
    }
    if (eventCacheKey) notifyKeyed(eventCacheKey);
  }

  function freezeEntries(): void {
    frozenEntries = Object.freeze({ ...entriesMap });
  }

  function scheduleMetricsRefresh(): void {
    if (metricsRefreshScheduled) return;
    metricsRefreshScheduled = true;
    Promise.resolve().then(async () => {
      metricsRefreshScheduled = false;
      try {
        // JSI fast path: read aggregated counters synchronously from the
        // native `MediaCache` (no bridge round-trip). The microtask
        // coalescing is preserved either way so we rebuild the snapshot at
        // most once per event burst. Falls back to the bridge per-call when
        // the host object (or its stats/metrics fns) is absent.
        const idx = resolveIndex();
        const jsiMetrics = idx?.metrics() ?? null;
        const jsiStats = idx?.stats() ?? null;
        const freshMetrics = jsiMetrics ?? (await backend.metrics());
        const freshStats = jsiStats ?? (await backend.stats());

        lastMetrics = backendMetricsToCacheMetrics(freshMetrics);
        const queue: QueueState = {
          active: freshStats.activeDownloads,
          queued: freshStats.queuedDownloads,
          byPriority: EMPTY_BY_PRIORITY,
        };
        snapshot = buildSnapshot(
          lastMetrics, queue, downloads,
          frozenEntries, snapshot.lastEvent, snapshot,
        );
        // Metrics refresh affects the snapshot's `metrics` slice, not
        // any keyed row - only wake whole-snapshot consumers.
        notifyGlobal();
      } catch (err) {
        // Metrics silently stop updating: the numbers on screen freeze at their
        // last good values rather than showing anything wrong.
        log.warn("bridge.call_failed", {
          method: "stats",
          reason: "metrics-refresh",
          error: asError(err),
        });
      }
    });
  }

  async function refreshEntry(cacheKey: string): Promise<void> {
    try {
      // JSI fast path: synchronous, zero-copy read straight from the
      // native index. No bridge round-trip, no await.
      const idx = resolveIndex();
      const entry = idx ? idx.get(cacheKey) : await backend.getEntry(cacheKey);
      if (entry) {
        // A stored entry replaces a held result, whose `src` dies with it.
        const current = heldResults.delete(cacheKey) ? { ...entriesMap[cacheKey], src: null } : entriesMap[cacheKey];
        entriesMap[cacheKey] = backendEntryToStoreEntry(entry, current);
      } else if (!heldResults.has(cacheKey)) {
        delete entriesMap[cacheKey];
      }
      freezeEntries();
      snapshot = buildSnapshot(
        lastMetrics,
        { active: lastMetrics.activeDownloads, queued: lastMetrics.queuedDownloads, byPriority: EMPTY_BY_PRIORITY },
        downloads, frozenEntries, snapshot.lastEvent, snapshot,
      );
      notifyForCacheKey(cacheKey);
    } catch (err) {
      // The row keeps whatever it had, so a cached entry can appear stale or
      // missing in the UI for as long as the bridge stays broken.
      log.warn("bridge.call_failed", {
        method: "getEntry",
        cacheKey: cacheKey,
        reason: "entry-refresh",
        error: asError(err),
      });
    }
  }

  function handleEvent(backendEvent: BackendCacheEvent): void {
    updateDownloads(backendEvent, downloads);

    const cacheEventType = BACKEND_TO_CACHE_EVENT[backendEvent.type];
    lastEventType = cacheEventType;

    const cacheEvent: CacheEvent = {
      type: cacheEventType,
      timestamp: Date.now(),
      cacheKey: backendEvent.cacheKey,
    };

    // Incremental entry updates based on event type
    switch (backendEvent.type) {
      case "downloadCompleted":
      case "cacheStored":
        // Fetch fresh metadata for the newly-finalized entry.
        //
        // `cacheStored` is the canonical "entry is now finalized in the
        // index" signal - the C++ core emits it immediately after
        // `index.put()` with the final byte count. `downloadCompleted`
        // is *not* guaranteed to land after that put: on iOS it can
        // arrive first, so a refresh keyed only off `downloadCompleted`
        // reads a partial entry (`cachedBytes: 0`, `complete: false`)
        // and never corrects it, since `cacheStored` was previously
        // ignored here. Refreshing on both events makes the store robust
        // to native event ordering; the extra wake is idempotent.
        if (backendEvent.cacheKey) refreshEntry(backendEvent.cacheKey);
        break;

      case "entryRevalidated":
        // SWR background revalidation produced fresh bytes (200) or refreshed
        // TTL (304). Either way, the on-disk entry has changed under us - pull
        // fresh metadata so consumers (e.g. useCachedEntry) re-render against
        // the new size / etag / expiresAt.
        if (backendEvent.cacheKey) {
          refreshEntry(backendEvent.cacheKey);
        }
        break;

      case "cacheInvalidated":
      case "cacheExpired":
        // Parity with the web `state-store` (state-store.ts:402-411): an
        // invalidated entry is gone from the index (refreshEntry → getEntry
        // returns null → the row is dropped from the snapshot), while an
        // expired entry's metadata (stale flag / expiresAt) has changed
        // under us - either way re-read so consumers stop rendering a stale
        // row. Keyless bulk invalidations surface separately as
        // `cacheCleared`, so a missing key here is a safe no-op. Invalidating
        // a network-only key forgets its result too, so a hook fetches again.
        if (backendEvent.type === "cacheInvalidated" && backendEvent.cacheKey) {
          heldResults.delete(backendEvent.cacheKey);
        }
        if (backendEvent.cacheKey) refreshEntry(backendEvent.cacheKey);
        break;

      case "cacheEvicted":
        if (backendEvent.cacheKey && entriesMap[backendEvent.cacheKey]) {
          delete entriesMap[backendEvent.cacheKey];
          freezeEntries();
        }
        break;

      case "cacheCleared":
        entriesMap = {};
        heldResults.clear();
        freezeEntries();
        break;

      case "cacheHit":
      case "cacheMiss":
        // Update lastAccessedAt - fetch fresh entry
        if (backendEvent.cacheKey) {
          refreshEntry(backendEvent.cacheKey);
        }
        break;
    }

    // Immediate snapshot with current downloads + last known metrics
    const queue: QueueState = {
      active: lastMetrics.activeDownloads,
      queued: lastMetrics.queuedDownloads,
      byPriority: EMPTY_BY_PRIORITY,
    };
    snapshot = buildSnapshot(lastMetrics, queue, downloads, frozenEntries, cacheEvent, snapshot);
    // Synchronous fan-out for the immediate snapshot update. Event
    // types that schedule an async `refreshEntry()` above will fire a
    // second `notifyForCacheKey(cacheKey)` once fresh metadata lands - both
    // wakes are intentional.
    notifyForEvent(cacheEventType, backendEvent.cacheKey ?? null);

    // Schedule async refresh for metrics
    scheduleMetricsRefresh();
  }

  for (const eventType of ALWAYS_ON_BACKEND_EVENTS) {
    unsubscribers.push(backend.on(eventType, handleEvent));
  }

  // Lazy progress subscription. See `LAZY_BACKEND_EVENTS` rationale.
  let lazyUnsubscribers: Array<() => void> = [];
  function attachLazyListeners(): void {
    if (lazyUnsubscribers.length > 0) return;
    for (const eventType of LAZY_BACKEND_EVENTS) {
      lazyUnsubscribers.push(backend.on(eventType, handleEvent));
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

  // Initial full load. JSI fast path reads the whole index plus the
  // aggregated stats/metrics synchronously from native (no `listAll()` /
  // `metrics()` / `stats()` round-trips); otherwise each falls back to the
  // bridge.
  if (!initialLoadScheduled) {
    initialLoadScheduled = true;
    Promise.resolve().then(async () => {
      try {
        const initialIdx = resolveIndex();
        const jsiMetrics = initialIdx?.metrics() ?? null;
        const jsiStats = initialIdx?.stats() ?? null;
        const [allEntries, freshMetrics, freshStats] = await Promise.all([
          initialIdx
            ? Promise.resolve(initialIdx.entries().map(([, e]) => e))
            : backend.listAll(),
          jsiMetrics ?? backend.metrics(),
          jsiStats ?? backend.stats(),
        ]);

        for (const e of allEntries) {
          entriesMap[e.cacheKey] = backendEntryToStoreEntry(e, null);
        }
        freezeEntries();
        lastMetrics = backendMetricsToCacheMetrics(freshMetrics);
        const queue: QueueState = {
          active: freshStats.activeDownloads,
          queued: freshStats.queuedDownloads,
          byPriority: EMPTY_BY_PRIORITY,
        };
        snapshot = buildSnapshot(lastMetrics, queue, downloads, frozenEntries, null, snapshot);
        // Initial load populates entries (and metrics). Globals always
        // wake; per-key listeners only wake if hydration actually
        // produced rows - otherwise we'd spuriously fire every keyed
        // listener (e.g. one registered for a yet-to-be-cached URL).
        if (allEntries.length > 0) {
          notifyAll();
        } else {
          notifyGlobal();
        }
      } catch (err) {
        // Hydration is the only bulk read: without it every cached entry reads
        // as a miss until an event happens to touch it.
        log.warn("bridge.call_failed", {
          method: "listAll",
          reason: "store-hydration",
          error: asError(err),
          message: "the store starts empty, so cached entries read as misses until touched",
        });
      }
    });
  }

  const inFlightResolves = new Map<string, ReturnType<MediaCache["get"]>>();
  const SIGNED_URL_BUFFER_MS = 30_000;

  /** Forget a network-only row nothing shows any more, freeing its body. */
  function dropHeldResult(cacheKey: string): void {
    if (!heldResults.delete(cacheKey)) return;
    delete entriesMap[cacheKey];
    freezeEntries();
    rebuildSnapshotForResolveSideEffects();
    notifyGlobal();
  }

  function rebuildSnapshotForResolveSideEffects(): void {
    snapshot = buildSnapshot(
      lastMetrics,
      {
        active: lastMetrics.activeDownloads,
        queued: lastMetrics.queuedDownloads,
        byPriority: EMPTY_BY_PRIORITY,
      },
      downloads,
      frozenEntries,
      snapshot.lastEvent,
      snapshot,
    );
  }

  function resolve(
    urlOrCacheKey: string,
    options?: ResolveOptions,
  ): ReturnType<MediaCache["get"]> | null {
    const cacheKey = options?.cacheKey ?? urlOrCacheKey;

    const existing = entriesMap[cacheKey];
    const inflight = inFlightResolves.get(cacheKey);
    if (inflight) return null;
    // A network-only row always goes back to the network.
    if (existing?.complete && existing.src !== null && !heldResults.has(cacheKey)) {
      // Mirror the signed-URL refresh logic that lives in `backend.get` -
      // serve from cache without going to the network if still valid.
      if (
        !existing.signedUrlExpiresAt ||
        existing.signedUrlExpiresAt > Date.now() + SIGNED_URL_BUFFER_MS
      ) {
        return null;
      }
    }

    // Clear any stale error before starting a new attempt.
    if (existing?.error) {
      entriesMap[cacheKey] = { ...existing, error: null };
      freezeEntries();
      rebuildSnapshotForResolveSideEffects();
      notifyForCacheKey(cacheKey);
    }

    // Delegate to the backend - same code path the user would call directly
    // via `backend.get()` / `cache.get()`. The store passively observes the
    // stream of events that fall out (downloadStarted / downloadProgress /
    // downloadCompleted / cacheStored / etc.) and updates `downloads[cacheKey]`
    // and `entries[cacheKey]` accordingly. We only patch `entries[cacheKey].src` /
    // `.error` here because the bridge result carries the concrete local
    // file URI for this key - the event stream alone doesn't.
    const handle = backend.get(urlOrCacheKey, {
      strategy: options?.strategy,
      priority: options?.priority,
      ttl: options?.ttl,
      tags: options?.tags,
      cacheKey: options?.cacheKey,
      pinned: options?.pinned,
      resolveSignedUrl: options?.resolveSignedUrl,
      headers: options?.headers,
      retry: options?.retry,
    });
    inFlightResolves.set(cacheKey, handle);

    handle
      .then(async (result) => {
        const resolveIdx = resolveIndex();
        const freshEntry = resolveIdx
          ? resolveIdx.get(result.cacheKey)
          : await backend.getEntry(result.cacheKey);
        const current = entriesMap[result.cacheKey] ?? entriesMap[cacheKey];
        // No index entry after a successful get: a network-only result.
        if (freshEntry) heldResults.delete(result.cacheKey);
        else heldResults.set(result.cacheKey, result);
        const merged = freshEntry
          ? backendEntryToStoreEntry(freshEntry, current)
          : heldEntry(current ?? createPlaceholderEntry(result.cacheKey, urlOrCacheKey), result);
        entriesMap[result.cacheKey] = {
          ...merged,
          src: result.src,
          error: null,
        };
        freezeEntries();
        rebuildSnapshotForResolveSideEffects();
        notifyForCacheKey(result.cacheKey);
        // If the cache promoted us under a different key (signed-URL
        // resolved path), wake listeners on the *original* key too.
        if (result.cacheKey !== cacheKey) notifyKeyed(cacheKey);
        scheduleMetricsRefresh();
      })
      .catch((err: unknown) => {
        const current = entriesMap[cacheKey];
        if (current) {
          entriesMap[cacheKey] = {
            ...current,
            error: err instanceof Error ? err.message : String(err),
          };
          freezeEntries();
          rebuildSnapshotForResolveSideEffects();
          notifyForCacheKey(cacheKey);
        } else {
          notifyKeyed(cacheKey);
        }
      })
      .finally(() => {
        inFlightResolves.delete(cacheKey);
      });

    return handle;
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      syncLazyListeners();
      return () => {
        listeners.delete(listener);
        syncLazyListeners();
      };
    },

    subscribeCacheKey(cacheKey: string, listener: () => void): () => void {
      let bucket = keyedListeners.get(cacheKey);
      if (!bucket) {
        bucket = new Set();
        keyedListeners.set(cacheKey, bucket);
      }
      bucket.add(listener);
      syncLazyListeners();
      return () => {
        const b = keyedListeners.get(cacheKey);
        if (!b) return;
        b.delete(listener);
        if (b.size === 0) {
          keyedListeners.delete(cacheKey);
          // Deferred so a resubscribe in the same tick (StrictMode, a key
          // that only changed identity) keeps the body.
          queueMicrotask(() => {
            if (!keyedListeners.has(cacheKey)) dropHeldResult(cacheKey);
          });
        }
        syncLazyListeners();
      };
    },

    inMemoryBody(cacheKey: string): InMemoryBody | null {
      return heldResults.get(cacheKey) ?? null;
    },

    getSnapshot(): CacheSnapshot {
      return snapshot;
    },

    getDownload(cacheKey: string): DownloadState | null {
      return downloads.get(cacheKey) ?? null;
    },

    getLastEventType(): CacheEventType | null {
      return lastEventType;
    },

    resolve,

    destroy(): void {
      for (const unsub of unsubscribers) unsub();
      unsubscribers.length = 0;
      detachLazyListeners();
      listeners.clear();
      keyedListeners.clear();
      downloads.clear();
      heldResults.clear();
    },
  };
}

/** The row for a network-only result: complete, though no entry stores it. */
function heldEntry(base: StoreEntry, result: BackendCachedMedia): StoreEntry {
  return {
    ...base,
    size: result.sizeBytes,
    bytesReceived: result.sizeBytes,
    totalBytes: result.sizeBytes,
    complete: true,
    strategy: "network-only",
    lastAccessedAt: Date.now(),
  };
}

function createPlaceholderEntry(cacheKey: string, url: string): StoreEntry {
  return {
    cacheKey, url, filename: cacheKey, size: 0, contentType: null,
    etag: null, lastModified: null, createdAt: Date.now(),
    lastAccessedAt: Date.now(), expiresAt: null, swrExpiresAt: null, ttl: null,
    strategy: "cache-first", tags: [], version: null,
    storedHash: null, headers: {}, bytesReceived: 0, totalBytes: null,
    complete: false, stale: false, signedUrlExpiresAt: null,
    score: 0, accessCount: 0, pinned: false,
    src: null, error: null,
  };
}
