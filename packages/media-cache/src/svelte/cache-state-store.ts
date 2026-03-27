import type { CacheStore, CacheSnapshot } from "../state-store.js";
import type { Readable } from "./types.js";

/**
 * Svelte readable store for CacheSnapshot state.
 */
export function createCacheStateStore(
  store: CacheStore
): Readable<CacheSnapshot> {
  return {
    subscribe(run: (value: CacheSnapshot) => void): () => void {
      run(store.getSnapshot());
      return store.subscribe(() => {
        run(store.getSnapshot());
      });
    },
  };
}
