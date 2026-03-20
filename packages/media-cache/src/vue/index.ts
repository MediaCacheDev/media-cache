import type {
  MediaCache,
  CacheRequestOptions,
  CacheResult,
  CacheEvent,
} from "../types.js";
import type { CacheStore, CacheSnapshot, DownloadState } from "../state-store.js";

export { createMediaCache } from "../media-cache.js";

type Ref<T> = { value: T };
type Plugin = { install: (app: any) => void };
type WatchSource<T> = Ref<T> | (() => T);

interface VueApi {
  ref<T>(value: T): Ref<T>;
  watch(source: WatchSource<any> | WatchSource<any>[], cb: () => void, options?: { immediate?: boolean }): () => void;
  onUnmounted(fn: () => void): void;
  inject<T>(key: string | symbol): T | undefined;
  provide(key: string | symbol, value: any): void;
}

const CACHE_INJECT_KEY = Symbol("media-cache");

/**
 * Vue 3 plugin that provides the MediaCache instance via inject/provide.
 *
 * Usage: `app.use(createCachePlugin(cache))`
 */
export function createCachePlugin(cache: MediaCache): Plugin {
  return {
    install(app: any) {
      app.provide(CACHE_INJECT_KEY, cache);
    },
  };
}

/**
 * Composable to retrieve the MediaCache instance from the plugin.
 */
export function useMediaCache(vue: VueApi): MediaCache {
  const cache = vue.inject<MediaCache>(CACHE_INJECT_KEY);
  if (!cache) {
    throw new Error(
      "[MediaCache] No cache provided. Use app.use(createCachePlugin(cache)) first."
    );
  }
  return cache;
}

export interface UseCachedMediaResult {
  uri: Ref<string | null>;
  loading: Ref<boolean>;
  error: Ref<Error | null>;
  progress: Ref<number>;
  status: Ref<"idle" | "downloading" | "cached" | "error">;
  cancel: () => void;
}

/**
 * Vue 3 composable that resolves a URL through MediaCache.
 *
 * ```vue
 * <script setup>
 * import { useCachedMedia } from "media-cache/vue"
 * const { uri, loading } = useCachedMedia(cache, "https://cdn.example.com/hero.jpg")
 * </script>
 * ```
 */
export function useCachedMedia(
  cache: MediaCache,
  url: string | Ref<string>,
  options?: CacheRequestOptions,
  vue?: VueApi
): UseCachedMediaResult {
  const resolvedUrl = typeof url === "string" ? url : url.value;
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const uri = defaultRef<string | null>(null);
  const loading = defaultRef(false);
  const error = defaultRef<Error | null>(null);
  const progress = defaultRef(0);
  const status = defaultRef<"idle" | "downloading" | "cached" | "error">("idle");

  let cancelFn: (() => void) | null = null;

  function doFetch(targetUrl: string) {
    if (!targetUrl) return;

    loading.value = true;
    status.value = "downloading";
    error.value = null;

    const handle = cache.get(targetUrl, options);
    cancelFn = handle.cancel;

    handle
      .then((result: CacheResult) => {
        uri.value = result.uri;
        status.value = "cached";
        loading.value = false;
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        error.value = err instanceof Error ? err : new Error(String(err));
        status.value = "error";
        loading.value = false;
      });
  }

  doFetch(resolvedUrl);

  if (vue && typeof url !== "string") {
    vue.watch(url, () => doFetch(url.value));
    vue.onUnmounted(() => cancelFn?.());
  }

  return {
    uri,
    loading,
    error,
    progress,
    status,
    cancel: () => cancelFn?.(),
  };
}

/**
 * Vue 3 composable that subscribes to the CacheStore.
 */
export function useCacheState(
  store: CacheStore,
  vue?: VueApi
): Ref<CacheSnapshot> {
  const defaultRef = <T>(v: T): Ref<T> =>
    vue ? vue.ref(v) : { value: v };

  const state = defaultRef(store.getSnapshot());
  const unsub = store.subscribe(() => {
    state.value = store.getSnapshot();
  });

  if (vue) {
    vue.onUnmounted(unsub);
  }

  return state;
}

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

interface VuexStore {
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
        [VUEX_MUTATION_TYPES.DOWNLOAD_PROGRESS](state: any, { key, download }: { key: string; download: DownloadState }) {
          state.downloads = { ...state.downloads, [key]: download };
        },
        [VUEX_MUTATION_TYPES.METRICS_UPDATED](state: any, metrics: CacheSnapshot["metrics"]) {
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
            key: changedKey,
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

/**
 * Create a Pinia-compatible store definition for MediaCache state.
 *
 * ```ts
 * import { defineStore } from "pinia"
 * import { createPiniaCacheStore } from "media-cache/vue"
 *
 * const useCacheStore = createPiniaCacheStore(cache)
 * // in components: const store = useCacheStore()
 * ```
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
      totalFiles: (state: PiniaCacheState) => state.entries.length,
      activeDownloads: (state: PiniaCacheState) => state.activeCount,
    },
    subscribe: cacheStore.subscribe,
    getSnapshot: cacheStore.getSnapshot,
    _cacheStore: cacheStore,
  };
}

// Re-export createCacheStore as a helper
import { createCacheStore as createCacheStoreFromCore } from "../state-store.js";
export { createCacheStoreFromCore as createCacheStore };

export type { MediaCache, CacheRequestOptions, CacheResult, CacheSnapshot, DownloadState, CacheStore };
