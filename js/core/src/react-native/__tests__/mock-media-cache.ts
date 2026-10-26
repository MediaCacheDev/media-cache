import type { BackendCachedMedia, MediaCache } from "../backend.js";

/**
 * A `get` result with the given fields, whose body readers throw - the tests
 * that use it assert on the fields, and a read they did not expect should fail.
 */
export function cachedMedia(
  fields: Pick<BackendCachedMedia, "src" | "fromCache" | "cacheKey" | "sizeBytes">,
): BackendCachedMedia {
  const unread = (): never => {
    throw new Error("CachedMedia body is not mocked in this test");
  };
  return { ...fields, data: unread, text: unread, json: unread };
}

/**
 * A complete {@link MediaCache} whose every member throws when called.
 *
 * Spread it under a test's own mock - `{ ...unmockedMediaCache(), get, on }` -
 * so the mock type-checks as the whole interface while a call the test did
 * not expect fails loudly, rather than returning `undefined` into the code
 * under test.
 */
export function unmockedMediaCache(): MediaCache {
  const unmocked = (name: string) => (): never => {
    throw new Error(`MediaCache.${name} is not mocked in this test`);
  };
  return {
    get: unmocked("get"),
    prefetch: unmocked("prefetch"),
    put: unmocked("put"),
    has: unmocked("has"),
    invalidate: unmocked("invalidate"),
    revalidate: unmocked("revalidate"),
    release: unmocked("release"),
    invalidateMany: unmocked("invalidateMany"),
    invalidateByTag: unmocked("invalidateByTag"),
    pin: unmocked("pin"),
    unpin: unmocked("unpin"),
    clear: unmocked("clear"),
    cancelDownload: unmocked("cancelDownload"),
    cancelAllDownloads: unmocked("cancelAllDownloads"),
    flushIndex: unmocked("flushIndex"),
    sync: unmocked("sync"),
    stats: unmocked("stats"),
    metrics: unmocked("metrics"),
    resetMetrics: unmocked("resetMetrics"),
    listAll: unmocked("listAll"),
    listChunks: unmocked("listChunks"),
    getEntry: unmocked("getEntry"),
    getEntrySync: unmocked("getEntrySync"),
    getMetadataSync: unmocked("getMetadataSync"),
    getFailure: unmocked("getFailure"),
    clearFailure: unmocked("clearFailure"),
    clearFailures: unmocked("clearFailures"),
    on: unmocked("on"),
    once: unmocked("once"),
    createVideoSource: unmocked("createVideoSource"),
    getBufferedRanges: unmocked("getBufferedRanges"),
    getTotalSize: unmocked("getTotalSize"),
    setVideoEvictionMode: unmocked("setVideoEvictionMode"),
    readRange: unmocked("readRange"),
    registerRangeDataSource: unmocked("registerRangeDataSource"),
    unregisterRangeDataSource: unmocked("unregisterRangeDataSource"),
    composite: unmocked("composite"),
    createVideoMemberStore: unmocked("createVideoMemberStore"),
    prefetchStream: unmocked("prefetchStream"),
    warmVideoSection: unmocked("warmVideoSection"),
    destroy: unmocked("destroy"),
  };
}
