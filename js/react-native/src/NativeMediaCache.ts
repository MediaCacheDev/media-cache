import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

/**
 * TurboModule codegen spec for MediaCacheNative.
 *
 * Codegen limitations: only plain Object can cross the boundary -
 * typed interfaces (CacheStats, etc.) are represented as Object here
 * and cast on the TS wrapper side.
 */
export interface Spec extends TurboModule {
  // Lifecycle
  create(config: Object): Promise<number>;
  destroy(instanceId: number): Promise<void>;

  /**
   * Installs the JSI fast-path host functions on the active runtime:
   *   - `globalThis.__mc_readBytes(path: string): ArrayBuffer` - used
   *     by `CachedMedia.data()/.text()/.json()` to skip RN's
   *     networking layer on body reads.
   *   - `globalThis.__mc_writeBytes(instanceId, urlOrNull, ArrayBuffer,
   *     options): string` - used by `MediaCache.put(...)` to skip the
   *     base64-over-bridge encode on blob writes.
   *
   * Returns `true` iff at least one binding is live; `false` means JS
   * will fall back to the async bridge methods (`readBytes` for body
   * reads, `put` for writes), both of which are always correct but
   * slower (base64 transit + JSON marshalling).
   *
   * Idempotent. Synchronous (declared as a blocking sync TurboModule
   * method) so JS can immediately observe the globals on return.
   */
  installJSI(): boolean;

  /**
   * Bridge fallback for `CachedMedia.data()/.text()/.json()` when the JSI
   * host function (`globalThis.__mc_readBytes`) is unavailable - e.g. RN
   * configurations where the JSI install threw, or runtimes that don't
   * expose JSI to old-arch native modules.
   *
   * Returns the cached entry's bytes encoded as a base64 string. The JS
   * layer decodes to an `ArrayBuffer` before handing back to the caller.
   *
   * Why base64 and not raw bytes? RN's old-arch bridge serialises every
   * value as JSON, and JSON has no binary type. New arch could in theory
   * codegen `ArrayBuffer`, but doing so reinvents the JSI fast path -
   * keeping a single bridge-friendly base64 path for the fallback keeps
   * the install matrix simple (any RN ≥ 0.70, both arches, both engines).
   *
   * Throws on unknown key or on read failure (file moved / permissions).
   */
  readBytes(instanceId: number, cacheKey: string): Promise<string>;

  /**
   * Bridge fallback for a held body (a result with no file) when
   * `globalThis.__mc_readHeldBody` is not installed: base64, like
   * {@link readBytes}. `token` is the `heldBody` the `get` reply carried.
   * Rejects with `BODY_RELEASED` once the body was released.
   */
  readHeldBody(token: string): Promise<string>;

  /**
   * Free every held body this cache handed out for `cacheKey`: their `src` stops
   * loading and their readers reject. Called by `cache.release(cacheKey)`.
   * Synchronous, so a `data()` right after it cannot reach the body through
   * the JSI reader before native has freed it.
   */
  releaseHeldBodies(instanceId: number, cacheKey: string): boolean;

  /** Free the one held body under `token`. Called by `handle.release()`. Synchronous, as above. */
  releaseHeldBody(token: string): boolean;

  // Main API
  get(instanceId: number, url: string, options: Object): Promise<Object>;
  /**
   * Insert or replace a cache entry from caller-provided bytes -
   * **bridge fallback path** for binary `put`. The hot path on both
   * arches is the synchronous JSI host fn `globalThis.__mc_writeBytes`
   * (installed by `installJSI()`), which lands bytes zero-copy in the
   * C++ cache without crossing the JSON bridge. This async TurboModule
   * method is the safety-net used when:
   *   - JSI install failed (e.g. JS context unavailable at registration),
   *   - the JS dispatcher hasn't yet primed the install (microsecond
   *     window between TurboModule construction and `tryInstallJSI`),
   *   - a non-RN test harness mocks the native module without JSI.
   *
   * The native side accepts either a `url` (used as the default refetch URL
   * for SWR/expiry) or `null` for purely-key-addressed entries. Binary
   * data crosses the bridge as a base64 string here - same rationale as
   * `readBytes` above - for engine-neutral wire shape.
   *
   * Resolves with the entry's `cacheKey` so callers can immediately store/lookup.
   */
  put(instanceId: number, url: string | null, dataBase64: string, options: Object): Promise<string>;

  /**
   * File-install variant of {@link put}. Adopts an existing on-disk file at
   * `srcPath` rather than transferring bytes across the bridge. The native
   * side either renames the file into the cache (`move = true`) or copies it
   * (`move = false`). Default storage filename is the basename of `srcPath`
   * unless `options.filename` overrides.
   *
   * `srcPath` MUST be an absolute path to a regular file outside the cache's
   * storage tree. Same `url`/`cacheKey` contract as {@link put}.
   */
  putFromPath(instanceId: number, url: string | null, srcPath: string, move: boolean, options: Object): Promise<string>;

  has(instanceId: number, cacheKey: string): Promise<boolean>;
  invalidate(instanceId: number, cacheKey: string, soft: boolean): Promise<void>;
  /**
   * Resolves `{ status, cacheKey, error?, errorCode?, reason? }` - status is
   * `updated`, `not-modified`, `failed` or `unsupported`. JS reads the entry
   * back itself.
   */
  revalidate(instanceId: number, cacheKey: string, force: boolean): Promise<Object>;
  pin(instanceId: number, cacheKey: string): Promise<void>;
  unpin(instanceId: number, cacheKey: string): Promise<void>;
  flushIndex(instanceId: number): Promise<void>;
  checkStoragePressure(
    instanceId: number,
    deviceFreeBytes: number,
    signalled: boolean,
  ): Promise<number>;
  invalidateMany(instanceId: number, cacheKeys: string[], soft: boolean): Promise<number>;
  invalidateByTag(instanceId: number, tag: string, soft: boolean): Promise<number>;
  clear(instanceId: number): Promise<void>;
  stats(instanceId: number): Promise<Object>;
  metrics(instanceId: number): Promise<Object>;
  resetMetrics(instanceId: number): Promise<void>;
  listAll(instanceId: number): Promise<Object[]>;
  getEntry(instanceId: number, cacheKey: string): Promise<Object | null>;
  /**
   * {@link getEntry}, blocking: the entry as JSON, or `"null"` when there is
   * none. The fallback behind `cache.getEntrySync` where `globalThis.__mc_index`
   * is not installed - it holds the JS thread for the round trip, so the JSI
   * index is always tried first.
   *
   * A string rather than `Object | null` because that is the one sync return
   * type codegen and both old-arch bridges agree on.
   */
  getEntrySync(instanceId: number, cacheKey: string): string;
  /**
   * Negative cache introspection. `getFailure` resolves `null` when nothing is
   * known; `clearFailure` resolves `false` when there was no record to drop.
   */
  getFailure(instanceId: number, urlOrCacheKey: string): Promise<Object | null>;
  clearFailure(instanceId: number, urlOrCacheKey: string): Promise<boolean>;
  clearFailures(instanceId: number): Promise<number>;
  listChunks(instanceId: number, cacheKey: string): Promise<Object[]>;
  /**
   * Change what unit an existing video evicts by. Resolves `false` when the
   * entry cannot honour it - a video stored whole has no chunks to reclaim.
   */
  setVideoEvictionMode(instanceId: number, cacheKey: string, mode: string): Promise<boolean>;
  /**
   * `removeOrphans` is three-state because codegen has no nullable boolean:
   * negative = "unspecified, use the configured policy", 0 = false, 1 = true.
   */
  sync(instanceId: number, removeOrphans: number): Promise<Object>;
  cancelDownload(instanceId: number, cacheKey: string): Promise<void>;
  /**
   * Withdraw one caller's interest - the `requestId` its `get` carried - and stop
   * the download only if nobody else is waiting on it. Backs `handle.cancel()`;
   * `cancelDownload` above is the unconditional form.
   */
  cancelDownloadRequest(instanceId: number, cacheKey: string, requestId: number): Promise<void>;
  cancelAllDownloads(instanceId: number): Promise<void>;
  /**
   * Reprioritise an in-flight download. Mirrors `MediaCache::setPriority`
   * on the C++ side; the engine clamps `priority` to its valid
   * `DownloadPriority` range. JS-side mapping uses the same int
   * values as `PRIORITY_MAP` (high=0, normal=1, low=2, background=3).
   * No-op when the key has no in-flight download.
   */
  setPriority(instanceId: number, cacheKey: string, priority: number): Promise<void>;
  /**
   * Resolve the cache key for `(url, options)` *without* dispatching a
   * fetch. Lets `Handle` install per-key listeners *before* `get()` so
   * a fast cache-hit can't fire events between the two calls.
   */
  resolveCacheKey(instanceId: number, url: string, options: Object): Promise<string>;
  createVideoSource(instanceId: number, cacheKey: string, url: string): Promise<Object>;
  on(instanceId: number, eventType: number): Promise<number>;
  /**
   * As {@link on}, but scoped to one cache `cacheKey` - the C++ core's per-key
   * listener index (`EventEmitter::onForCacheKey`), which Swift and Kotlin have
   * always used and this bridge did not.
   *
   * The point is the producer gate, not the delivery. `hasListenersFor(type,
   * key)` decides whether the core computes an event at all, so a cache-wide
   * subscription satisfies it for *every* key: one `downloadProgress`
   * subscriber made every concurrent download produce and ship progress, all
   * of it discarded by the key filter on this side. Scoped to a key, the other
   * downloads do no work and cross no bridge.
   *
   * JS still filters the delivered payload by `(instanceId, type, cacheKey)` -
   * `MediaCacheEvent` is one shared emitter, so a listener sees every
   * subscription's traffic regardless of how narrowly it registered.
   *
   * Required of the native module (both platforms implement it); the runtime
   * `MediaCacheNativeModule` interface in `types.ts` declares it optional so JS on an
   * older native binary falls back to {@link on} with a JS-side key filter.
   */
  onForCacheKey(instanceId: number, eventType: number, cacheKey: string): Promise<number>;
  removeListener(instanceId: number, id: number): void;

  /**
   * Subscription-driven producer cadence for progress events (design §10).
   * `kind`: 0 = downloadProgress, 1 = cacheProgress. `cacheKey`: cache key or `"*"`
   * for a global floor. `intervalMs`/`minBytes`: the resolved values the JS
   * layer computed as the min across live subscribers; `-1` inherits the
   * configured default. Fire-and-forget (synchronous void). `clear` relaxes the
   * key back to the default once the last observer of that rate unsubscribes.
   */
  setProgressCadence(instanceId: number, kind: number, cacheKey: string, intervalMs: number, minBytes: number): void;
  clearProgressCadence(instanceId: number, kind: number, cacheKey: string): void;

  // Streaming
  createStreamingSession(instanceId: number, cacheKey: string, url: string, downloadMode: number, cacheStrategy: string): Promise<number>;
  /**
   * Streaming with the full per-request option bundle (serialized `options`
   * dict carrying strategy/ttl/tags/headers/credentials/priority/retry plus
   * the video shape). Makes the streamed video a first-class cache entry.
   */
  createStreamingSessionWithOptions(instanceId: number, cacheKey: string, url: string, downloadMode: number, options: Object): Promise<number>;
  /**
   * Feed-style stream prefetch (native analogue of web `cache.stream()` without
   * `attach()`): registers `cacheKey` as a first-class entry and warms just its head
   * (`bytes` preferred over `seconds`, both also resolvable from `options`),
   * then forgets it - no session handle is returned. A later
   * `createStreamingSession*` for the same key resumes from the cached head.
   */
  prefetchStream(instanceId: number, cacheKey: string, url: string, bytes: number, seconds: number, options: Object): Promise<void>;
  destroyStreamingSession(instanceId: number, sessionId: number): Promise<void>;
  getBufferedRanges(instanceId: number, cacheKey: string): Promise<Object[]>;
  getTotalSize(instanceId: number, cacheKey: string): Promise<number>;
  requestRange(instanceId: number, sessionId: number, start: number, end: number): void;
  sessionPlayerIdle(instanceId: number, sessionId: number): void;

  // ── Byte-range read + composite members ────────────────────────────
  // Base64 bridge fallback for the binary methods (the new-arch JSI host
  // fns `__mc_readRange` / `__mc_composite*` are the zero-copy fast path).
  // Returns base64 bytes; `""` signals "not fully present".
  readRange(instanceId: number, cacheKey: string, start: number, end: number): Promise<string>;
  compositeWriteMember(instanceId: number, parentCacheKey: string, memberId: string, dataBase64: string, ttlSec: number): Promise<void>;
  compositeReadMember(instanceId: number, parentCacheKey: string, memberId: string): Promise<string>;
  compositeHasMember(instanceId: number, parentCacheKey: string, memberId: string): Promise<boolean>;
  compositeListMembers(instanceId: number, parentCacheKey: string): Promise<Object[]>;
  compositeEvictMember(instanceId: number, parentCacheKey: string, memberId: string): Promise<void>;
  // Layer-1 offset chunks (base64 bytes; `""` from read = not fully present).
  compositeWriteChunk(instanceId: number, cacheKey: string, offset: number, dataBase64: string): Promise<void>;
  compositeReadChunk(instanceId: number, cacheKey: string, offset: number, length: number): Promise<string>;
  /** Flat `[start0, end0, start1, end1, …]` of cached byte ranges. */
  compositeGetRanges(instanceId: number, cacheKey: string): Promise<number[]>;
  compositeEvictChunk(instanceId: number, cacheKey: string, offset: number, length: number): Promise<void>;

  // ── Per-video member store (stateful native handle) ─────────────────
  // `config.hasResolver` arms the native→JS signed-URL resolver round-trip:
  // native emits a `MediaCacheSignedUrlRequest` event ({instanceId, storeId,
  // requestId, key}) and blocks its fetch thread until JS calls
  // `resolveSignedUrlReply` / `resolveSignedUrlReplyError`.
  createVideoMemberStore(instanceId: number, config: Object): Promise<number>;
  destroyVideoMemberStore(instanceId: number, storeId: number): Promise<void>;
  videoMemberNote(instanceId: number, storeId: number, url: string, isManifest: boolean): Promise<void>;
  videoMemberParentCacheKey(instanceId: number, storeId: number): Promise<string>;
  videoMemberMemberId(instanceId: number, storeId: number, url: string, fromBytes: number, toBytes: number): Promise<string>;
  videoMemberRead(instanceId: number, storeId: number, url: string, fromBytes: number, toBytes: number): Promise<string>;
  videoMemberWrite(instanceId: number, storeId: number, url: string, dataBase64: string, kind: number, fromBytes: number, toBytes: number): Promise<void>;
  videoMemberFetchThrough(instanceId: number, storeId: number, url: string, kind: number, fromBytes: number, toBytes: number): Promise<string>;
  videoMemberSignUrl(instanceId: number, storeId: number, url: string, forceRefresh: boolean): Promise<string>;
  videoMemberInvalidateSignedUrl(instanceId: number, storeId: number, url: string): Promise<void>;
  // Warm a SECTION of an HLS/DASH video into the store's composite entry - bytes
  // never cross the bridge. Returns { membersWarmed, membersFailed }.
  warmVideoSection(instanceId: number, storeId: number, manifestUrl: string, fromSeconds: number, toSeconds: number, variantPreference: number, maxBitrate: number): Promise<Object>;
  resolveSignedUrlReply(instanceId: number, requestId: number, url: string, expiresAtMs: number): void;
  resolveSignedUrlReplyError(instanceId: number, requestId: number, message: string): void;

  // ── range-source data source (alpha-video, alpha-video-gpu) ─────────
  // `downloadMode` is 'progressive' or 'full'; `optionsJson` is the
  // `serializeStreamOptions` bundle. Resolves false when the app has no range-source.
  registerRangeDataSource(instanceId: number, name: string, downloadMode: string, optionsJson: string): Promise<boolean>;
  unregisterRangeDataSource(instanceId: number, name: string): Promise<void>;

  // RN event emitter support
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

export default TurboModuleRegistry.getEnforcing<Spec>('MediaCacheNative');
