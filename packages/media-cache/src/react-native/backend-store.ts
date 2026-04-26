import type {
  MediaCacheBackend,
  BackendCacheEvent,
  BackendCacheMetrics,
  BackendCacheEntryMetadata,
  BackendEventType,
} from "./backend.js";
import type {
  CacheStore,
  CacheSnapshot,
  DownloadState,
  StoreEntry,
  ResolveOptions,
} from "../state-store.js";
import type {
  CacheMetrics,
  QueueState,
  CacheEntryMetadata,
  CacheEvent,
  CacheEventType,
  Priority,
} from "../types.js";

// ─── Backend → CacheStore event type mapping ─────────────

const BACKEND_TO_CACHE_EVENT: Record<BackendEventType, CacheEventType> = {
  mediaRequested: "mediaRequested",
  downloadStarted: "downloadStarted",
  downloadProgress: "downloadProgress",
  downloadCompleted: "downloadCompleted",
  downloadFailed: "downloadFailed",
  cacheHit: "cacheHit",
  cacheMiss: "cacheMiss",
  cacheStored: "cacheStored",
  cacheEvicted: "cacheEvicted",
  cacheCleared: "cacheCleared",
  entryRevalidated: "entryRevalidated",
  error: "error",
};

const ALL_BACKEND_EVENTS: BackendEventType[] = Object.keys(
  BACKEND_TO_CACHE_EVENT,
) as BackendEventType[];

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
  };
}

// ─── Entry mapping ────────────────────────────────────────

function backendEntryToStoreEntry(
  e: BackendCacheEntryMetadata,
  existing?: StoreEntry | null,
): StoreEntry {
  return {
    key: e.key,
    url: e.url,
    filename: e.key,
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
    uri: existing?.uri ?? null,
    resolveStatus: existing?.resolveStatus ?? (e.complete ? "cached" : "idle"),
    progress: existing?.progress ?? null,
    error: existing?.error ?? null,
  };
}

// ─── Download tracking (mirrors state-store.ts logic) ─────

function updateDownloads(
  event: BackendCacheEvent,
  downloads: Map<string, DownloadState>,
): void {
  const key = event.key;
  if (!key) return;

  const now = Date.now();

  switch (event.type) {
    case "downloadStarted":
      downloads.set(key, {
        url: key,
        key,
        status: "downloading",
        bytesReceived: 0,
        totalBytes: null,
        percent: null,
        startedAt: now,
      });
      break;

    case "downloadProgress": {
      const existing = downloads.get(key);
      downloads.set(key, {
        url: existing?.url ?? key,
        key,
        status: "downloading",
        bytesReceived: event.sizeBytes ?? existing?.bytesReceived ?? 0,
        totalBytes: existing?.totalBytes ?? null,
        percent: event.percent ?? existing?.percent ?? null,
        startedAt: existing?.startedAt ?? now,
      });
      break;
    }

    case "downloadCompleted": {
      const existing = downloads.get(key);
      if (existing) {
        downloads.set(key, { ...existing, status: "complete", percent: 1 });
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
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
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
};

// ─── Public API ───────────────────────────────────────────

/**
 * Creates a `CacheStore` backed by a `MediaCacheBackend` (typically a
 * `NativeBackend` wrapping the C++ core).
 *
 * The store subscribes to all backend events for reactivity. On mutation
 * events, it uses `getEntry(key)` for incremental O(1) updates instead
 * of pulling the full `list()`. The initial `list()` is called once at
 * startup to populate the store, then individual entries are updated
 * via `getEntry()` as events arrive. Metrics come directly from the
 * C++ MetricsCollector.
 *
 * The returned `CacheStore` is directly compatible with:
 * - `useSyncExternalStore` (React 18+)
 * - `createReduxBinding` / `mediaCacheReducer`
 * - `createZustandSlice`
 * - `createMobxBinding`
 */
export function createBackendCacheStore(
  backend: MediaCacheBackend,
): CacheStore {
  const listeners = new Set<() => void>();
  const downloads = new Map<string, DownloadState>();
  const unsubscribers: Array<() => void> = [];

  let entriesMap: Record<string, StoreEntry> = {};
  let frozenEntries: Readonly<Record<string, StoreEntry>> = Object.freeze({});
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

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Listener errors must never break the store
      }
    }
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
        const [freshMetrics, freshStats] = await Promise.all([
          backend.metrics(),
          backend.stats(),
        ]);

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
        notify();
      } catch {
        // Bridge failure should not break the store
      }
    });
  }

  async function refreshEntry(key: string): Promise<void> {
    try {
      const entry = await backend.getEntry(key);
      if (entry) {
        entriesMap[key] = backendEntryToStoreEntry(entry, entriesMap[key]);
      } else {
        delete entriesMap[key];
      }
      freezeEntries();
      snapshot = buildSnapshot(
        lastMetrics,
        { active: lastMetrics.activeDownloads, queued: lastMetrics.queuedDownloads, byPriority: EMPTY_BY_PRIORITY },
        downloads, frozenEntries, snapshot.lastEvent, snapshot,
      );
      notify();
    } catch {
      // getEntry failure should not break the store
    }
  }

  function handleEvent(backendEvent: BackendCacheEvent): void {
    updateDownloads(backendEvent, downloads);

    const cacheEventType = BACKEND_TO_CACHE_EVENT[backendEvent.type];
    lastEventType = cacheEventType;

    const cacheEvent: CacheEvent = {
      type: cacheEventType,
      timestamp: Date.now(),
      key: backendEvent.key,
    };

    // Incremental entry updates based on event type
    switch (backendEvent.type) {
      case "downloadCompleted":
        // Fetch fresh metadata for the completed entry
        refreshEntry(backendEvent.key);
        break;

      case "entryRevalidated":
        // SWR background revalidation produced fresh bytes (200) or refreshed
        // TTL (304). Either way, the on-disk entry has changed under us — pull
        // fresh metadata so consumers (e.g. useCachedEntry) re-render against
        // the new size / etag / expiresAt.
        if (backendEvent.key) {
          refreshEntry(backendEvent.key);
        }
        break;

      case "cacheEvicted":
        if (backendEvent.key && entriesMap[backendEvent.key]) {
          delete entriesMap[backendEvent.key];
          freezeEntries();
        }
        break;

      case "cacheCleared":
        entriesMap = {};
        freezeEntries();
        break;

      case "cacheHit":
      case "cacheMiss":
        // Update lastAccessedAt — fetch fresh entry
        if (backendEvent.key) {
          refreshEntry(backendEvent.key);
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
    notify();

    // Schedule async refresh for metrics
    scheduleMetricsRefresh();
  }

  for (const eventType of ALL_BACKEND_EVENTS) {
    unsubscribers.push(backend.on(eventType, handleEvent));
  }

  // Initial full load — list() once at startup, then incremental
  if (!initialLoadScheduled) {
    initialLoadScheduled = true;
    Promise.resolve().then(async () => {
      try {
        const [allEntries, freshMetrics, freshStats] = await Promise.all([
          backend.list(),
          backend.metrics(),
          backend.stats(),
        ]);

        for (const e of allEntries) {
          entriesMap[e.key] = backendEntryToStoreEntry(e, null);
        }
        freezeEntries();
        lastMetrics = backendMetricsToCacheMetrics(freshMetrics);
        const queue: QueueState = {
          active: freshStats.activeDownloads,
          queued: freshStats.queuedDownloads,
          byPriority: EMPTY_BY_PRIORITY,
        };
        snapshot = buildSnapshot(lastMetrics, queue, downloads, frozenEntries, null, snapshot);
        notify();
      } catch {
        // Initial load failure should not break the store
      }
    });
  }

  const inFlightResolves = new Map<string, Promise<void>>();
  const SIGNED_URL_BUFFER_MS = 30_000;

  function resolve(urlOrKey: string, options?: ResolveOptions): void {
    const key = options?.cacheKey ?? urlOrKey;

    const existing = entriesMap[key];
    if (existing?.uri && existing.resolveStatus === "cached") {
      // Check signed URL expiry — if still valid, no-op
      if (!existing.signedUrlExpiresAt || existing.signedUrlExpiresAt > Date.now() + SIGNED_URL_BUFFER_MS) {
        return;
      }
    }
    if (inFlightResolves.has(key)) return;

    // Mark as resolving immediately
    entriesMap[key] = {
      ...(existing ?? createPlaceholderEntry(key, urlOrKey)),
      resolveStatus: "resolving",
      error: null,
    };
    freezeEntries();
    snapshot = buildSnapshot(
      lastMetrics,
      { active: lastMetrics.activeDownloads, queued: lastMetrics.queuedDownloads, byPriority: EMPTY_BY_PRIORITY },
      downloads, frozenEntries, snapshot.lastEvent, snapshot,
    );
    notify();

    const p = (async () => {
      try {
        let fetchUrl = urlOrKey;
        let signedExpiresAt: number | null = null;

        if (options?.resolveSignedUrl) {
          const signed = await options.resolveSignedUrl(key);
          fetchUrl = signed.url;
          signedExpiresAt = signed.expiresAt ?? null;
        }

        const result = await backend.get(fetchUrl, {
          strategy: options?.strategy,
          priority: options?.priority,
          ttl: options?.ttl,
          tags: options?.tags,
          cacheKey: options?.resolveSignedUrl ? key : options?.cacheKey,
          pinned: options?.pinned,
        });

        // Fetch fresh metadata for the entry
        const freshEntry = await backend.getEntry(result.key);
        const current = entriesMap[key];
        if (freshEntry) {
          entriesMap[key] = {
            ...backendEntryToStoreEntry(freshEntry, current),
            uri: result.uri,
            resolveStatus: "cached",
            progress: 1,
            error: null,
            signedUrlExpiresAt: signedExpiresAt ?? current?.signedUrlExpiresAt ?? null,
          };
        } else {
          entriesMap[key] = {
            ...(current ?? createPlaceholderEntry(key, urlOrKey)),
            uri: result.uri,
            resolveStatus: "cached",
            progress: 1,
            error: null,
            signedUrlExpiresAt: signedExpiresAt ?? current?.signedUrlExpiresAt ?? null,
          };
        }
        freezeEntries();
        snapshot = buildSnapshot(
          lastMetrics,
          { active: lastMetrics.activeDownloads, queued: lastMetrics.queuedDownloads, byPriority: EMPTY_BY_PRIORITY },
          downloads, frozenEntries, snapshot.lastEvent, snapshot,
        );
        notify();

        // Refresh metrics asynchronously
        scheduleMetricsRefresh();
      } catch (err: unknown) {
        // On 403 with a resolver, retry once with a fresh signed URL
        if (options?.resolveSignedUrl && is403Error(err)) {
          try {
            const freshSigned = await options.resolveSignedUrl(key);
            const retryResult = await backend.get(freshSigned.url, {
              strategy: options?.strategy,
              priority: options?.priority,
              ttl: options?.ttl,
              tags: options?.tags,
              cacheKey: options?.cacheKey,
            });
            const freshEntry = await backend.getEntry(retryResult.key);
            const current = entriesMap[key];
            entriesMap[key] = {
              ...(freshEntry ? backendEntryToStoreEntry(freshEntry, current) : (current ?? createPlaceholderEntry(key, urlOrKey))),
              uri: retryResult.uri,
              resolveStatus: "cached",
              progress: 1,
              error: null,
              signedUrlExpiresAt: freshSigned.expiresAt ?? null,
            };
            freezeEntries();
            snapshot = buildSnapshot(
              lastMetrics,
              { active: lastMetrics.activeDownloads, queued: lastMetrics.queuedDownloads, byPriority: EMPTY_BY_PRIORITY },
              downloads, frozenEntries, snapshot.lastEvent, snapshot,
            );
            notify();
            return;
          } catch {
            // Retry failed — fall through to error handling
          }
        }

        const current = entriesMap[key];
        if (current) {
          entriesMap[key] = {
            ...current,
            resolveStatus: "error",
            error: err instanceof Error ? err.message : String(err),
          };
          freezeEntries();
          snapshot = buildSnapshot(
            lastMetrics,
            { active: lastMetrics.activeDownloads, queued: lastMetrics.queuedDownloads, byPriority: EMPTY_BY_PRIORITY },
            downloads, frozenEntries, snapshot.lastEvent, snapshot,
          );
          notify();
        }
      } finally {
        inFlightResolves.delete(key);
      }
    })();

    inFlightResolves.set(key, p);
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    getSnapshot(): CacheSnapshot {
      return snapshot;
    },

    getDownload(key: string): DownloadState | null {
      return downloads.get(key) ?? null;
    },

    getLastEventType(): CacheEventType | null {
      return lastEventType;
    },

    resolve,

    destroy(): void {
      for (const unsub of unsubscribers) unsub();
      unsubscribers.length = 0;
      listeners.clear();
      downloads.clear();
    },
  };
}

function createPlaceholderEntry(key: string, url: string): StoreEntry {
  return {
    key, url, filename: key, size: 0, contentType: null,
    etag: null, lastModified: null, createdAt: Date.now(),
    lastAccessedAt: Date.now(), expiresAt: null, swrExpiresAt: null, ttl: null,
    strategy: "cache-first", tags: [], version: null,
    storedHash: null, headers: {}, bytesReceived: 0, totalBytes: null,
    complete: false, stale: false, signedUrlExpiresAt: null,
    score: 0, accessCount: 0, pinned: false,
    uri: null, resolveStatus: "idle", progress: null, error: null,
  };
}

function is403Error(err: unknown): boolean {
  if (err instanceof Error) {
    return err.message.includes("403") || err.message.includes("Forbidden");
  }
  return String(err).includes("403");
}
