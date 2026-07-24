import { useSyncExternalStore } from "react";
import { cacheStore } from "../cache.ts";
import type { CacheSnapshot } from "media-cache";

export function useCacheSnapshot(): CacheSnapshot {
  return useSyncExternalStore(
    cacheStore.subscribe,
    cacheStore.getSnapshot,
    cacheStore.getSnapshot
  );
}
