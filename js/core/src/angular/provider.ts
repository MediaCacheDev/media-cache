/**
 * Helper to generate Angular provider configuration.
 *
 * Returns a plain object array that Angular's DI can consume.
 * The consumer passes this to their `providers` array.
 *
 * ```typescript
 * // app.config.ts
 * import { provideMediaCache } from "media-cache/angular"
 * import { IndexedDBStorageAdapter } from "media-cache/web"
 *
 * export const appConfig = {
 *   providers: [
 *     ...provideMediaCache({
 *       storage: new IndexedDBStorageAdapter(),
 *     })
 *   ]
 * }
 * ```
 */

import type { MediaCache, MediaCacheConfig } from "../types.js";
import { createMediaCache } from "../media-cache.js";
import { MediaCacheService, MEDIA_CACHE_TOKEN } from "./service.js";

export function provideMediaCache(config: MediaCacheConfig): Array<{
  provide: string | typeof MediaCacheService;
  useValue?: MediaCache;
  useFactory?: () => MediaCacheService;
  deps?: string[];
}> {
  const cache = createMediaCache(config);

  return [
    { provide: MEDIA_CACHE_TOKEN, useValue: cache },
    {
      provide: MediaCacheService,
      useFactory: () => new MediaCacheService(cache),
    },
  ];
}
