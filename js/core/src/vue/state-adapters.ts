import type { CacheSnapshot, DownloadState } from "../state-store.js";
import { createCacheStore as createCacheStoreFromCore } from "../state-store.js";
import type { MediaCache } from "../media-cache.js";

// ─── Vuex Plugin ──────────────────────────────────────────────────────────────

const VUEX_MUTATION_TYPES = {
  SET_SNAPSHOT: "MEDIA_CACHE/SET_SNAPSHOT",
  DOWNLOAD_PROGRESS: "MEDIA_CACHE/DOWNLOAD_PROGRESS",
  DOWNLOAD_COMPLETE: "MEDIA_CACHE/DOWNLOAD_COMPLETE",
  DOWNLOAD_FAILED: "MEDIA_CACHE/DOWNLOAD_FAILED",
  ENTRY_ADDED: "MEDIA_CACHE/ENTRY_ADDED",
  ENTRY_REMOVED: "MEDIA_CACHE/ENTRY_REMOVED",
  METRICS_UPDATED: "MEDIA_CACHE/METRICS_UPDATED",
} as const;

export { VUEX_MUTATION_TYPES };

export interface VuexStore {
  registerModule(namespace: string, module: any): void;
  commit(type: string, payload?: any): void;
}

/**
 * Vuex 4 plugin that syncs MediaCache state into a `mediaCache` module.
 *
 * ```ts
 * import { createStore } from "vuex"
 * import { createVuexPlugin } from "media-cache/vue"
 *
 * const store = createStore({
 *   plugins: [createVuexPlugin(cache)]
 * })
 * // this.$store.state.mediaCache.metrics
 * // this.$store.state.mediaCache.downloads
 * ```
 */
export function createVuexPlugin(cache: MediaCache) {
  return (store: VuexStore) => {
    const cacheStore = createCacheStoreFromCore(cache);

    store.registerModule("mediaCache", {
      namespaced: true,
      state: () => ({ ...cacheStore.getSnapshot() }),
      mutations: {
        [VUEX_MUTATION_TYPES.SET_SNAPSHOT](state: any, snapshot: CacheSnapshot) {
          Object.assign(state, snapshot);
        },
        [VUEX_MUTATION_TYPES.DOWNLOAD_PROGRESS](
          state: any,
          { cacheKey, download }: { cacheKey: string; download: DownloadState }
        ) {
          state.downloads = { ...state.downloads, [cacheKey]: download };
        },
        [VUEX_MUTATION_TYPES.METRICS_UPDATED](
          state: any,
          metrics: CacheSnapshot["metrics"]
        ) {
          state.metrics = metrics;
        },
      },
    });

    let prevSnapshot = cacheStore.getSnapshot();
    cacheStore.subscribe(() => {
      const snap = cacheStore.getSnapshot();
      const eventType = cacheStore.getLastEventType();

      if (eventType === "downloadProgress") {
        const changedKey = Object.keys(snap.downloads).find(
          (k) => snap.downloads[k] !== prevSnapshot.downloads[k]
        );
        if (changedKey) {
          store.commit(`mediaCache/${VUEX_MUTATION_TYPES.DOWNLOAD_PROGRESS}`, {
            cacheKey: changedKey,
            download: snap.downloads[changedKey],
          });
          prevSnapshot = snap;
          return;
        }
      }

      store.commit(`mediaCache/${VUEX_MUTATION_TYPES.SET_SNAPSHOT}`, snap);
      prevSnapshot = snap;
    });
  };
}

// ─── Pinia Store Factory ──────────────────────────────────────────────────────

export interface PiniaCacheState {
  metrics: CacheSnapshot["metrics"];
  queue: CacheSnapshot["queue"];
  downloads: CacheSnapshot["downloads"];
  entries: CacheSnapshot["entries"];
  activeCount: number;
}

/** Minimal shape of an instantiated Pinia store that `sync()` needs. */
export interface PiniaStoreLike {
  $patch(mutator: (state: PiniaCacheState) => void): void;
}

/**
 * Create a Pinia-compatible store definition for MediaCache state.
 *
 * ```ts
 * import { defineStore } from "pinia"
 * import { createPiniaCacheStore } from "media-cache/vue"
 *
 * const cacheStoreDef = createPiniaCacheStore(cache)
 * export const useCacheStore = defineStore(cacheStoreDef.id, cacheStoreDef)
 *
 * // once, at app startup - keeps the Pinia store in sync with the cache:
 * const store = useCacheStore()
 * const stop = cacheStoreDef.sync(store)
 * ```
 *
 * `sync()` replaces the snapshot references wholesale via the function form
 * of `$patch`. Don't use object-form `$patch({ entries: ... })` for this:
 * the CacheStore's snapshot objects are frozen (immutable by design), and
 * Pinia's object-form patch deep-merges INTO the existing state objects,
 * which throws once a frozen object has landed in state.
 */
export function createPiniaCacheStore(cache: MediaCache) {
  const cacheStore = createCacheStoreFromCore(cache);

  return {
    id: "mediaCache" as const,
    state: (): PiniaCacheState => {
      const snap = cacheStore.getSnapshot();
      return {
        metrics: snap.metrics,
        queue: snap.queue,
        downloads: snap.downloads,
        entries: snap.entries,
        activeCount: snap.activeCount,
      };
    },
    getters: {
      hitRate: (state: PiniaCacheState) => state.metrics.hitRate,
      totalFiles: (state: PiniaCacheState) => Object.keys(state.entries).length,
      activeDownloads: (state: PiniaCacheState) => state.activeCount,
    },
    /**
     * Keep an instantiated Pinia store in sync with the cache. Whole-object
     * reference swaps - Vue tracks the top-level property writes, and the
     * frozen snapshot objects are never mutated. Returns an unsubscribe fn.
     */
    sync(store: PiniaStoreLike): () => void {
      return cacheStore.subscribe(() => {
        const snap = cacheStore.getSnapshot();
        store.$patch((state) => {
          state.metrics = snap.metrics;
          state.queue = snap.queue;
          state.downloads = snap.downloads;
          state.entries = snap.entries;
          state.activeCount = snap.activeCount;
        });
      });
    },
    subscribe: cacheStore.subscribe,
    getSnapshot: cacheStore.getSnapshot,
    _cacheStore: cacheStore,
  };
}

export { createCacheStoreFromCore as createCacheStore };
