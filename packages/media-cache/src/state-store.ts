import type {
  MediaCache,
  CacheMetrics,
  CacheEntryMetadata,
  QueueState,
  CacheEvent,
  CacheEventType,
  CacheDownloadProgressEvent,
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

/** Immutable snapshot of cache state at a point in time. */
export interface CacheSnapshot {
  metrics: CacheMetrics;
  queue: QueueState;
  downloads: Readonly<Record<string, DownloadState>>;
  entries: ReadonlyArray<CacheEntryMetadata>;
  activeCount: number;
  lastEvent: CacheEvent | null;
}

/** Framework-agnostic observable store for cache state. */
export interface CacheStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): CacheSnapshot;
  getDownload(key: string): DownloadState | null;
  getLastEventType(): CacheEventType | null;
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
  "error",
];

/** Events that mutate the cache index and require an entries refresh. */
const MUTATION_EVENTS = new Set<CacheEventType>([
  "cacheStored",
  "cacheEvicted",
  "cacheExpired",
  "cacheInvalidated",
  "cacheCleared",
  "cacheSyncOrphaned",
  "cacheSyncCompleted",
  "downloadCompleted",
]);

// ─── Implementation ──────────────────────────────────────

/**
 * Creates a framework-agnostic observable store that tracks cache state.
 *
 * The store subscribes to all cache events and maintains an immutable
 * snapshot that updates on every event. Consumers subscribe via
 * `store.subscribe(listener)` and read via `store.getSnapshot()`.
 *
 * This contract is directly compatible with React's `useSyncExternalStore`,
 * and trivially adaptable to Redux, Zustand, MobX, or vanilla JS.
 *
 * Zero overhead when not created — the cache works in silence.
 */
export function createCacheStore(cache: MediaCache): CacheStore {
  const listeners = new Set<() => void>();
  const downloads = new Map<string, DownloadState>();
  const unsubscribers: Array<() => void> = [];

  let entries: ReadonlyArray<CacheEntryMetadata> = [];
  let entriesStale = true;
  let refreshScheduled = false;

  let snapshot = buildSnapshot(cache, downloads, entries, null, null);
  let lastEventType: CacheEventType | null = null;

  function scheduleEntriesRefresh(): void {
    if (refreshScheduled) return;
    refreshScheduled = true;
    Promise.resolve().then(async () => {
      refreshScheduled = false;
      if (!entriesStale) return;
      try {
        const fresh = await cache.list();
        entries = Object.freeze(fresh);
        entriesStale = false;
        snapshot = buildSnapshot(cache, downloads, entries, snapshot.lastEvent, snapshot);
        notify();
      } catch {
        // list() failure should not break the store
      }
    });
  }

  function handleEvent(event: CacheEvent): void {
    updateDownloads(event, downloads);
    lastEventType = event.type;
    if (MUTATION_EVENTS.has(event.type)) {
      entriesStale = true;
      scheduleEntriesRefresh();
    }
    snapshot = buildSnapshot(cache, downloads, entries, event, snapshot);
    notify();
  }

  function getLastEventType(): CacheEventType | null {
    return lastEventType;
  }

  for (const type of ALL_EVENTS) {
    unsubscribers.push(cache.on(type, handleEvent));
  }

  // Eagerly load entries on creation
  scheduleEntriesRefresh();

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

  return { subscribe, getSnapshot, getDownload, getLastEventType, destroy };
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
  entries: ReadonlyArray<CacheEntryMetadata>,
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
