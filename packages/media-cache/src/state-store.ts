import type {
  MediaCache,
  CacheMetrics,
  CacheEntry,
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

/** Resolution status for a store entry. */
export type ResolveStatus = "idle" | "resolving" | "cached" | "downloading" | "error";

/** Extended entry with resolution state, used in the keyed store. */
export interface StoreEntry extends CacheEntry {
  /**
   * Local file URI / data URI once the entry has been resolved (i.e. bytes
   * are on disk). `null` while the entry is downloading or has only been
   * registered as metadata (e.g. emitted by `entrySaved` before download
   * completes for a chunked / streamed asset).
   *
   * Aligned with `CachedMedia.src` on every other binding (web `cache.get()`
   * result, RN `useCachedMedia(...).src`, Capacitor watcher, Flutter
   * `MediaCache.watch()` Stream, Swift / Kotlin `CachedMedia.src`). Renamed
   * from `uri` to `src` in 2026-04-29 (Bucket B7) so the lower-level
   * `useCachedEntry` hook returns the same field name as the higher-level
   * `useCachedMedia`.
   */
  src: string | null;
  resolveStatus: ResolveStatus;
  progress: number | null;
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
  strategy?: import("./types.js").CacheStrategy;
  priority?: import("./types.js").Priority;
  ttl?: number;
  tags?: string[];
  pinned?: boolean;
}

/** Framework-agnostic observable store for cache state. */
export interface CacheStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): CacheSnapshot;
  getDownload(key: string): DownloadState | null;
  getLastEventType(): CacheEventType | null;
  resolve(urlOrKey: string, options?: ResolveOptions): void;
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
  // SWR background revalidation: 200 swaps the on-disk bytes (and metadata),
  // 304 refreshes the TTL. Both must trigger a snapshot refresh so consumers
  // (useCachedEntry, useCachedMedia, etc.) re-render with the new entry state.
  "entryRevalidated",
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
function metadataToStoreEntry(m: CacheEntry): StoreEntry {
  return {
    ...m,
    src: null,
    resolveStatus: m.complete ? "cached" : "idle",
    progress: null,
    error: null,
  };
}

export function createCacheStore(cache: MediaCache): CacheStore {
  const listeners = new Set<() => void>();
  const downloads = new Map<string, DownloadState>();
  const unsubscribers: Array<() => void> = [];

  let entries: Readonly<Record<string, StoreEntry>> = {};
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
        const record: Record<string, StoreEntry> = {};
        for (const m of fresh) {
          const existing = (entries as Record<string, StoreEntry>)[m.key];
          record[m.key] = {
            ...metadataToStoreEntry(m),
            src: existing?.src ?? null,
            resolveStatus: existing?.resolveStatus ?? (m.complete ? "cached" : "idle"),
            progress: existing?.progress ?? null,
            error: existing?.error ?? null,
          };
        }
        for (const [k, v] of Object.entries(entries as Record<string, StoreEntry>)) {
          if (!(k in record) && inFlightResolves.has(k)) {
            record[k] = v;
          }
        }
        entries = Object.freeze(record);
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

  const inFlightResolves = new Map<string, Promise<void>>();

  function resolve(urlOrKey: string, options?: ResolveOptions): void {
    const key = options?.cacheKey ?? urlOrKey;

    const existing = (entries as Record<string, StoreEntry>)[key];
    if (existing?.src && existing.resolveStatus === "cached") return;
    if (inFlightResolves.has(key)) return;

    // Mark as resolving
    const mutable = { ...(entries as Record<string, StoreEntry>) };
    mutable[key] = {
      ...(existing ?? metadataToStoreEntry({
        key, url: urlOrKey, filename: key, size: 0, contentType: null,
        etag: null, lastModified: null, createdAt: Date.now(),
        lastAccessedAt: Date.now(), expiresAt: null, ttl: null,
        strategy: "cache-first", tags: [], version: null,
        storedHash: null, headers: {}, bytesReceived: 0, totalBytes: null,
        complete: false, stale: false, signedUrlExpiresAt: null,
        swrExpiresAt: null, score: 0, accessCount: 0, pinned: false,
      })),
      resolveStatus: "resolving",
      error: null,
    };
    entries = Object.freeze(mutable);
    snapshot = buildSnapshot(cache, downloads, entries, snapshot.lastEvent, snapshot);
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

        const result = await cache.get(fetchUrl, {
          strategy: options?.strategy,
          priority: options?.priority,
          ttl: options?.ttl,
          tags: options?.tags,
          cacheKey: options?.resolveSignedUrl ? key : options?.cacheKey,
          pinned: options?.pinned,
        });

        const freshMeta = cache.getEntrySync(key);
        const current = (entries as Record<string, StoreEntry>)[key];
        const updated = { ...(entries as Record<string, StoreEntry>) };
        updated[key] = {
          ...(freshMeta ? metadataToStoreEntry(freshMeta) : (current ?? mutable[key])),
          src: result.src,
          resolveStatus: "cached" as const,
          progress: 1,
          error: null,
          signedUrlExpiresAt: signedExpiresAt ?? current?.signedUrlExpiresAt ?? null,
        };
        entries = Object.freeze(updated);
        snapshot = buildSnapshot(cache, downloads, entries, snapshot.lastEvent, snapshot);
        notify();
      } catch (err) {
        const current = (entries as Record<string, StoreEntry>)[key];
        if (current) {
          const updated = { ...(entries as Record<string, StoreEntry>) };
          updated[key] = {
            ...current,
            resolveStatus: "error" as const,
            error: err instanceof Error ? err.message : String(err),
          };
          entries = Object.freeze(updated);
          snapshot = buildSnapshot(cache, downloads, entries, snapshot.lastEvent, snapshot);
          notify();
        }
      } finally {
        inFlightResolves.delete(key);
      }
    })();

    inFlightResolves.set(key, p);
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
