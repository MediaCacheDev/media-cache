import type { CacheStore, CacheSnapshot } from "./state-store.js";

/**
 * Redux binding — syncs cache state into a Redux store via dispatch.
 *
 * No runtime dependency on Redux. The developer provides their own dispatch.
 *
 * Usage:
 * ```ts
 * const binding = createReduxBinding(cacheStore);
 * const unsub = binding.syncToRedux(reduxStore.dispatch);
 * // later: unsub();
 * ```
 */
export function createReduxBinding(store: CacheStore) {
  return {
    syncToRedux(
      dispatch: (action: { type: string; payload: CacheSnapshot }) => void,
      actionType = "CACHE_STATE_CHANGED"
    ): () => void {
      return store.subscribe(() => {
        dispatch({ type: actionType, payload: store.getSnapshot() });
      });
    },
  };
}

/**
 * Zustand slice creator — returns a slice that keeps cacheState in sync.
 *
 * No runtime dependency on Zustand. The developer provides the set function.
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
  return (set: (partial: { cacheState: CacheSnapshot }) => void) => {
    store.subscribe(() => {
      set({ cacheState: store.getSnapshot() });
    });
    return { cacheState: store.getSnapshot() };
  };
}

/**
 * MobX binding — syncs cache state into a MobX observable property.
 *
 * No runtime dependency on MobX. The developer provides their own
 * runInAction function and target observable.
 *
 * Usage:
 * ```ts
 * class AppStore {
 *   cacheState: CacheSnapshot = cacheStore.getSnapshot();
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
      target: { cacheState: CacheSnapshot },
      runInAction: (fn: () => void) => void
    ): () => void {
      return store.subscribe(() => {
        runInAction(() => {
          target.cacheState = store.getSnapshot();
        });
      });
    },
  };
}
