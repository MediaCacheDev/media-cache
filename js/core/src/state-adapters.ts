import type { CacheStore, CacheSnapshot } from "./state-store.js";
import type { CacheEventType } from "./types.js";

/**
 * Action types dispatched by the Redux binding.
 * Each maps to a specific cache event for granular reducer handling.
 */
export const REDUX_ACTION_TYPES = {
  DOWNLOAD_STARTED: "MEDIA_CACHE/DOWNLOAD_STARTED",
  DOWNLOAD_PROGRESS: "MEDIA_CACHE/DOWNLOAD_PROGRESS",
  DOWNLOAD_COMPLETED: "MEDIA_CACHE/DOWNLOAD_COMPLETED",
  DOWNLOAD_FAILED: "MEDIA_CACHE/DOWNLOAD_FAILED",
  DOWNLOAD_CANCELLED: "MEDIA_CACHE/DOWNLOAD_CANCELLED",
  CACHE_HIT: "MEDIA_CACHE/CACHE_HIT",
  CACHE_MISS: "MEDIA_CACHE/CACHE_MISS",
  CACHE_STORED: "MEDIA_CACHE/CACHE_STORED",
  CACHE_EVICTED: "MEDIA_CACHE/CACHE_EVICTED",
  CACHE_INVALIDATED: "MEDIA_CACHE/CACHE_INVALIDATED",
  CACHE_CLEARED: "MEDIA_CACHE/CACHE_CLEARED",
  STATE_CHANGED: "MEDIA_CACHE/STATE_CHANGED",
} as const;

const EVENT_TO_ACTION: Partial<Record<CacheEventType, string>> = {
  downloadStarted: REDUX_ACTION_TYPES.DOWNLOAD_STARTED,
  downloadProgress: REDUX_ACTION_TYPES.DOWNLOAD_PROGRESS,
  downloadCompleted: REDUX_ACTION_TYPES.DOWNLOAD_COMPLETED,
  downloadFailed: REDUX_ACTION_TYPES.DOWNLOAD_FAILED,
  downloadCancelled: REDUX_ACTION_TYPES.DOWNLOAD_CANCELLED,
  cacheHit: REDUX_ACTION_TYPES.CACHE_HIT,
  cacheMiss: REDUX_ACTION_TYPES.CACHE_MISS,
  cacheStored: REDUX_ACTION_TYPES.CACHE_STORED,
  cacheEvicted: REDUX_ACTION_TYPES.CACHE_EVICTED,
  cacheInvalidated: REDUX_ACTION_TYPES.CACHE_INVALIDATED,
  cacheCleared: REDUX_ACTION_TYPES.CACHE_CLEARED,
};

/**
 * Declared as a type alias rather than an `interface` on purpose: TypeScript
 * only gives *type aliases* an implicit index signature, so this is assignable
 * to Redux Toolkit's `UnknownAction` (`{ type: string; [k: string]: unknown }`).
 * As an interface it is not, and `store.dispatch(action)` fails to typecheck
 * inside `syncToRedux` without a cast at every call site.
 */
export type ReduxAction = {
  type: string;
  payload: CacheSnapshot;
};

/**
 * What the reducer actually receives: real Redux stores also dispatch
 * their own actions (`@@INIT`, `@@redux/PROBE_UNKNOWN_ACTION`, app actions)
 * that carry no CacheSnapshot payload - the reducer must accept them to
 * satisfy Redux's `Reducer` contract.
 */
export type ReduxActionLike = {
  type: string;
  payload?: CacheSnapshot;
};

/**
 * Redux binding - dispatches granular actions per cache event type.
 *
 * Progress events for download A do not cause the reducer to replace
 * the entire state tree - only the download entry for A is updated.
 *
 * Usage:
 * ```ts
 * const binding = createReduxBinding(cacheStore);
 * const unsub = binding.syncToRedux(reduxStore.dispatch);
 * ```
 */
export function createReduxBinding(store: CacheStore) {
  return {
    syncToRedux(
      dispatch: (action: ReduxAction) => void,
      actionType?: string
    ): () => void {
      return store.subscribe(() => {
        const eventType = store.getLastEventType();
        const type = actionType ??
          (eventType ? EVENT_TO_ACTION[eventType] : null) ??
          REDUX_ACTION_TYPES.STATE_CHANGED;
        dispatch({ type, payload: store.getSnapshot() });
      });
    },
  };
}

/**
 * Redux reducer for the MediaCache state slice.
 *
 * Handles granular action types and updates only the changed portion.
 * Progress events only update `downloads[cacheKey]`, not the entire slice.
 *
 * Usage:
 * ```ts
 * import { combineReducers } from "redux"
 * const rootReducer = combineReducers({
 *   mediaCache: mediaCacheReducer,
 *   user: userReducer,
 * })
 * ```
 */
export function mediaCacheReducer(
  state: CacheSnapshot | undefined,
  action: ReduxActionLike
): CacheSnapshot {
  if (!state) {
    return action.payload && action.payload.metrics
      ? action.payload
      : {
          metrics: {
            totalRequests: 0, cacheHits: 0, cacheMisses: 0, hitRate: 0,
            totalBytesDownloaded: 0, totalBytesServedFromCache: 0,
            bandwidthSaved: 0, bandwidthSavedPercent: 0,
            avgCacheLatencyMs: 0, avgNetworkLatencyMs: 0,
            totalErrors: 0, totalRetries: 0, failedDownloads: 0, activeDownloads: 0,
          } as CacheSnapshot["metrics"],
          queue: { active: 0, queued: 0, byPriority: {} } as CacheSnapshot["queue"],
          downloads: {} as CacheSnapshot["downloads"],
          entries: {} as CacheSnapshot["entries"],
          activeCount: 0,
          lastEvent: null,
        };
  }

  const { type, payload } = action;
  // Foreign actions (redux init/probe, app actions) never carry a snapshot.
  if (!type.startsWith("MEDIA_CACHE/") || !payload) return state;

  switch (type) {
    case REDUX_ACTION_TYPES.DOWNLOAD_PROGRESS:
      return {
        ...state,
        downloads: payload.downloads,
        activeCount: payload.activeCount,
        lastEvent: payload.lastEvent,
      };

    case REDUX_ACTION_TYPES.DOWNLOAD_STARTED:
    case REDUX_ACTION_TYPES.DOWNLOAD_COMPLETED:
    case REDUX_ACTION_TYPES.DOWNLOAD_FAILED:
    case REDUX_ACTION_TYPES.DOWNLOAD_CANCELLED:
      return {
        ...state,
        downloads: payload.downloads,
        metrics: payload.metrics,
        queue: payload.queue,
        activeCount: payload.activeCount,
        lastEvent: payload.lastEvent,
      };

    case REDUX_ACTION_TYPES.CACHE_STORED:
    case REDUX_ACTION_TYPES.CACHE_EVICTED:
    case REDUX_ACTION_TYPES.CACHE_INVALIDATED:
    case REDUX_ACTION_TYPES.CACHE_CLEARED:
      return { ...payload };

    default:
      return { ...payload };
  }
}

/**
 * Zustand slice creator - shallow-merges only changed fields.
 *
 * Progress events only update `downloads`, leaving other fields
 * referentially stable for selector optimization.
 *
 * Usage:
 * ```ts
 * const useAppStore = create((set) => ({
 *   ...createZustandSlice(cacheStore)(set),
 *   // ...other slices
 * }));
 * ```
 */
export function createZustandSlice(store: CacheStore) {
  return (set: (partial: Record<string, unknown>) => void) => {
    let prev = store.getSnapshot();

    store.subscribe(() => {
      const next = store.getSnapshot();
      const patch: Record<string, unknown> = {};
      let changed = false;

      if (next.metrics !== prev.metrics) {
        patch.cacheMetrics = next.metrics;
        changed = true;
      }
      if (next.queue !== prev.queue) {
        patch.cacheQueue = next.queue;
        changed = true;
      }
      if (next.downloads !== prev.downloads) {
        patch.cacheDownloads = next.downloads;
        changed = true;
      }
      if (next.entries !== prev.entries) {
        patch.cacheEntries = next.entries;
        changed = true;
      }
      if (next.activeCount !== prev.activeCount) {
        patch.cacheActiveCount = next.activeCount;
        changed = true;
      }
      if (next.lastEvent !== prev.lastEvent) {
        patch.cacheLastEvent = next.lastEvent;
        changed = true;
      }

      prev = next;

      if (changed) {
        set(patch);
      }
    });

    return {
      cacheState: prev,
      cacheMetrics: prev.metrics,
      cacheQueue: prev.queue,
      cacheDownloads: prev.downloads,
      cacheEntries: prev.entries,
      cacheActiveCount: prev.activeCount,
      cacheLastEvent: prev.lastEvent,
    };
  };
}

/**
 * MobX binding - updates only the individual properties that changed.
 *
 * An `autorun` watching `target.cacheMetrics.hitRate` will NOT fire
 * when a download progress event only updates `target.cacheDownloads`.
 *
 * Usage:
 * ```ts
 * class AppStore {
 *   cacheState: CacheSnapshot = cacheStore.getSnapshot();
 *   cacheMetrics = cacheStore.getSnapshot().metrics;
 *   cacheDownloads = cacheStore.getSnapshot().downloads;
 *   constructor() { makeAutoObservable(this); }
 * }
 * const appStore = new AppStore();
 * const binding = createMobxBinding(cacheStore);
 * const unsub = binding.syncToObservable(appStore, runInAction);
 * ```
 */
export function createMobxBinding(store: CacheStore) {
  return {
    syncToObservable(
      target: {
        cacheState: CacheSnapshot;
        cacheMetrics?: CacheSnapshot["metrics"];
        cacheDownloads?: CacheSnapshot["downloads"];
        cacheQueue?: CacheSnapshot["queue"];
        cacheEntries?: CacheSnapshot["entries"];
      },
      runInAction: (fn: () => void) => void
    ): () => void {
      let prev = store.getSnapshot();

      return store.subscribe(() => {
        const next = store.getSnapshot();
        runInAction(() => {
          target.cacheState = next;

          if (next.metrics !== prev.metrics && target.cacheMetrics !== undefined) {
            target.cacheMetrics = next.metrics;
          }
          if (next.downloads !== prev.downloads && target.cacheDownloads !== undefined) {
            target.cacheDownloads = next.downloads;
          }
          if (next.queue !== prev.queue && target.cacheQueue !== undefined) {
            target.cacheQueue = next.queue;
          }
          if (next.entries !== prev.entries && target.cacheEntries !== undefined) {
            target.cacheEntries = next.entries;
          }

          prev = next;
        });
      });
    },
  };
}
