import { NativeMediaCache } from "./native-media-cache";
import type { NativeMediaCacheConfig } from "./types";

/**
 * @deprecated {@link NativeMediaCache} implements the shared `MediaCache`
 * itself, so the wrapper this was has gone and the name points at the class.
 * Kept until the tester app and docs move off it
 * (docs/react-native-api-design.md §8, steps 6 and 7).
 */
export const NativeBackend = NativeMediaCache;
/** @deprecated Renamed {@link NativeMediaCache}. */
export type NativeBackend = NativeMediaCache;

/** @deprecated Use {@link NativeMediaCache.create}. */
export function createNativeBackend(config: NativeMediaCacheConfig): Promise<NativeMediaCache> {
  return NativeMediaCache.create(config);
}
