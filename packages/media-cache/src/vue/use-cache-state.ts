import type { CacheStore, CacheSnapshot } from "../state-store.js";
import type { Ref, VueApi } from "./types.js";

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
