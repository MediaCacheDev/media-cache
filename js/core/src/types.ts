/**
 * Storage adapter interface - the contract every storage backend must fulfill.
 * Any storage that implements this interface can serve as the vessel of memory.
 */
export interface StorageWriteOptions {
  /** MIME type to store alongside the data (e.g. "image/png"). */
  contentType?: string;
}

/** Options handed to {@link StorageAdapter.downloadToStorage}. */
export interface DownloadToStorageInit {
  /** Request headers (auth, etc.). Conditional headers are NOT sent here -
   *  the engine only takes the native path on a clean (non-revalidating) fetch. */
  headers?: Record<string, string>;
  /** Abort signal wired to the caller's cancel(). */
  signal?: AbortSignal;
  /** Native byte-progress callback (`total` is null when unknown). */
  onProgress?: (received: number, total: number | null) => void;
}

/** Result of a {@link StorageAdapter.downloadToStorage} call. */
export interface DownloadToStorageResult {
  /** Bytes persisted to disk under `key`. */
  size: number;
  /** HTTP status code (drives non-2xx cleanup / retry). */
  status: number;
  /** Response headers (drives TTL / ETag / Last-Modified parsing). */
  headers: Record<string, string>;
}

export interface StorageAdapter {
  /**
   * Receive the log of the cache that is about to use this adapter. Called once
   * at construction; adapters that do not implement it are silent. Internal -
   * apps never call this.
   * @internal
   */
  _attachLog?(log: import("./logging/index.js").Log): void;
  read(key: string): Promise<ArrayBuffer | null>;
  write(key: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void>;
  /**
   * Optional random-access write: write `data` at absolute byte `offset`
   * within the single file stored at `key`, growing the file (sparsely) as
   * needed and preserving existing bytes outside the written window.
   *
   * Adapters backed by a real seekable file implement this (OPFS via
   * `createWritable({ keepExistingData: true })` + `seek`; Node FS via
   * `pwrite`). It unlocks `videoStorageMode: "sparse"` (single file) and lets
   * `"segmented"` fill partial segments without a read-modify-write cycle.
   * Adapters that omit it fall back to RMW for segments and cannot serve
   * `"sparse"`.
   */
  writeAt?(key: string, offset: number, data: ArrayBuffer): Promise<void>;
  /**
   * Optional random-access read: read up to `length` bytes starting at
   * absolute byte `offset` from the single file at `key`. Returns `null` when
   * the file is missing and may return fewer bytes than requested when the
   * file is shorter than `offset + length`.
   */
  readAt?(key: string, offset: number, length: number): Promise<ArrayBuffer | null>;
  /**
   * Optional zero-copy installer for an existing on-disk file. Storage
   * adapters that can directly `rename(2)` / `copyFile` should implement
   * this (Node `FilesystemStorageAdapter` does); the JS engine's
   * `put({ path })` dispatcher falls back to `fs.readFile + write` when a
   * backend leaves it unimplemented.
   *
   * `move = true` deletes the source on success; `move = false` leaves it
   * in place. Returns the byte size that ended up persisted under `key`.
   *
   * Implementations MUST reject sources that live inside the storage tree
   * (would otherwise corrupt the index).
   */
  writeFromPath?(
    key: string,
    srcPath: string,
    options?: StorageWriteOptions & { move?: boolean }
  ): Promise<number>;
  /**
   * Optional native fetch-to-disk capability. Adapters backed by a library
   * with a direct download API (react-native-blob-util's
   * `.config({ path }).fetch`, react-native-fs `downloadFile`,
   * expo-file-system `downloadAsync`) implement this so the engine can
   * persist a network response **without the bytes ever entering the JS
   * heap or crossing the bridge** - they stream straight to disk natively.
   *
   * The engine only routes through this when nothing in JS needs the bytes
   * (no `cacheWillWrite` plugin, default fetcher, no conditional revalidation
   * in flight); otherwise it falls back to the standard `Fetcher → write`
   * path. See {@link DownloadToStorageResult} for the metadata the engine
   * needs to drive TTL / ETag / Last-Modified without the body.
   *
   * Implementations download straight to the destination for `key` (creating
   * parent directories as needed) and must surface the response status +
   * headers so the engine can detect non-2xx and clean up.
   */
  downloadToStorage?(
    key: string,
    url: string,
    init: DownloadToStorageInit
  ): Promise<DownloadToStorageResult>;
  /**
   * Optional in-storage move/rename of one key's payload onto another key,
   * replacing any existing destination. Used by the native download path to
   * commit a staged download (`<key>.part`) onto its final key only after the
   * response is verified 2xx - so a 403/4xx/5xx never clobbers the live file.
   *
   * Implementations should prefer an atomic `rename(2)` (both keys live in the
   * same storage tree). When an adapter leaves this unimplemented the engine
   * falls back to `read(src) + write(dest) + delete(src)` (correct, but pulls
   * the bytes through the JS heap).
   */
  /**
   * Optional absolute path of the file backing `key`.
   *
   * Implemented by adapters whose bytes are real files (Node's
   * `FilesystemStorageAdapter`, the React Native ones). This is what lets
   * {@link CachedMedia.src} be a `file://` URI off the web instead of a
   * `blob:` URL that copies the whole asset into the heap and pins it there.
   *
   * Adapters that leave it unimplemented are treated as not file-backed, and
   * `src` falls back per the runtime (see `src-resolution.ts`). May be sync or
   * async; callers always `await`.
   */
  getFilePath?(key: string): string | null | Promise<string | null>;
  /**
   * Optional content type recorded alongside the bytes.
   *
   * Adapters that keep sidecar metadata (OPFS, Node's filesystem) can answer
   * this without consulting the index. The Service Worker handler uses it to
   * set `Content-Type` on a served response; without it the response falls
   * back to `application/octet-stream`, which browsers will refuse to play.
   */
  readContentType?(key: string): Promise<string | null>;
  move?(srcKey: string, destKey: string): Promise<void>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  getSize(key: string): Promise<number | null>;
  listKeys(prefix?: string): Promise<string[]>;
  getTotalSize(): Promise<number>;
  /**
   * Optional companion-index factory (storage-vs-index design §8 Phase 2).
   * A data adapter whose backend can also serve as a **granular** metadata
   * index (IndexedDB, OPFS, Cache API, SQLite, …) returns a fresh
   * `IndexAdapter` on the same backend family - its highest supported tier -
   * kept in a separate bucket/db/dir from the data.
   *
   * When the user passes `storage` but no `indexStorage`, the core resolves
   * `indexStorage ?? storage.createIndexAdapter?.() ?? blob-tier wrapper`, so
   * a granular-capable backend is never silently degraded to the blob tier
   * (one whole-index JSON rewritten per flush).
   */
  createIndexAdapter?(): import("./index-storage.js").IndexAdapter;
}

/**
 * Tagged-object form of {@link PutData} that adopts an existing on-disk
 * file rather than transferring bytes through the engine. On Node the
 * filesystem storage either renames the file into the cache (`move = true`;
 * `rename(2)`, atomic on the same filesystem, copy + unlink across
 * filesystems) or copies it (`move = false`, default). On platforms with
 * no filesystem (browser, service worker) the engine throws.
 *
 * `path` MUST be an absolute path to a regular file outside of the cache's
 * storage tree.
 */
export interface PutFilePath {
  path: string;
  move?: boolean;
}

/**
 * Discriminated input accepted by {@link MediaCache.put}:
 *
 * - `ArrayBuffer` / `Uint8Array` - binary payload (most efficient when the
 *   bytes are already in JS memory).
 * - `string` - base64-encoded payload. Plain string is always interpreted
 *   as base64 in put-time (mirrors the native bridges that have to
 *   serialise binary as base64 across the JSON bridge).
 * - {@link PutFilePath} - adopt an existing file on disk (Node only).
 *
 * Optional filename / extension overrides live on
 * {@link CacheRequestOptions.filename}.
 */
export type PutData = ArrayBuffer | Uint8Array | string | PutFilePath;

/**
 * Type guard - narrows {@link PutData} to its file-path variant. Exported
 * so backend adapters and tests can share the same predicate.
 */
export function isPutFilePath(data: PutData): data is PutFilePath {
  return (
    typeof data === "object" &&
    data !== null &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    typeof (data as PutFilePath).path === "string"
  );
}

/** Cache strategy names - the five paths of resolution. */
export type CacheStrategy =
  | "cache-first"
  | "network-first"
  | "stale-while-revalidate"
  | "cache-only"
  | "network-only";

/** Priority levels for download queue ordering. */
export type Priority = "high" | "normal" | "low" | "background";

/** HTTP methods supported for media requests. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "HEAD";

/** Naming strategy for cached files. */
export type NamingStrategy = "original" | "uuid" | "custom";

/**
 * On-disk layout for a cached entry inside the resolved cache root.
 *
 * Decides how the (already-resolved) `cacheKey` is mapped to a physical
 * path / storage key. Orthogonal to:
 * - Where the cache *root* lives (`location` + `name` + `basePath`).
 * - The chosen *filename* within the path (`naming` + `filename`).
 *
 * - `"mirror"` - sanitised cacheKey path segments become folders.
 *   `https://example.com/company/team/img.png` →
 *   `<root>/example.com/company/team/img.png`. Default. Inspectable on
 *   disk; sibling URLs cluster naturally. On web Cache API / IDB this is
 *   virtual nesting (the path segments live in the key string); on OPFS
 *   and Node FS it is real directory hierarchy.
 *
 * - `"flat"` - single directory, basename only. Concise on disk; forces
 *   `naming: "uuid"` (or auto hash-suffix on collision) to avoid clashes
 *   between two distinct keys whose URLs end with the same basename.
 *
 * - `"hashed"` - one opaque `<fnv1a64-hex(key)>` directory per entry,
 *   with the chosen filename inside. Useful when keys contain PII or
 *   are very long. This is what the libmediacache C++ engine shipped
 *   pre-`layout`.
 */
export type StorageLayout = "mirror" | "flat" | "hashed";

/**
 * The vocabulary shared by both video knobs - `videoStorageMode` ("how are the
 * bytes laid out?") and `videoEvictionMode` ("what unit does eviction
 * reclaim?"), at both cache and per-request level.
 *
 * - `"whole"` - the video is one thing: one file where the adapter allows it,
 *   and one eviction candidate.
 * - `"chunk"` - the video is many things: stored in pieces, and reclaimable a
 *   piece at a time.
 *
 * Leaving a knob undefined is not the same as setting it to `"whole"`. An
 * undefined knob is quietly adapted when something else forces the issue; a
 * chosen one is honoured, or refused with a warning.
 */
export type VideoShape = "whole" | "chunk";

/**
 * Physical on-disk shape for a streamed / range-cached resource. **Internal**:
 * derived from {@link VideoShape} plus what the storage adapter can do, never
 * set directly by a caller. Write-side only - the reader (including the
 * Service Worker) discovers the shape from the self-describing range manifest.
 *
 * - `"chunked"` - one blob per written range (`key:range:start-end`). Works on
 *   any key/value adapter; finest eviction granularity.
 * - `"segmented"` - fixed-size segment files (`key:seg:N`). Random-access
 *   friendly; evict whole segments to reclaim disk. Needs `writeAt`/`readAt`
 *   for cheap partial fills (falls back to read-modify-write otherwise).
 * - `"sparse"` - a single file written at byte offsets (`writeAt`). Simplest
 *   shape; whole-file eviction only. Requires a random-access adapter.
 */
export type VideoStorageMode = "chunked" | "segmented" | "sparse";

/** Invalidation mode - soft marks stale, hard deletes immediately. */
export type InvalidationMode = "soft" | "hard";

/** Network fetcher function signature - pluggable networking. */
/**
 * Init bag passed to a {@link Fetcher}. Extends the standard `RequestInit`
 * with an optional `onProgress` callback the cache wires up when at least
 * one listener has subscribed to `downloadProgress` for the request's key.
 *
 * Adapters that have native byte-progress (XHR `onprogress`, axios
 * `onDownloadProgress`, RN bridge fetchers wrapping NSURLSession / OkHttp)
 * SHOULD invoke `onProgress(...)` as bytes arrive. The cache uses that
 * signal to skip its own response-body stream reader - saving a chunked
 * read loop and (for RN bridges) a serialisation hop per chunk.
 *
 * Plain `fetch` adapters should ignore `onProgress`; the cache falls back
 * to streaming `response.body.getReader()` for progress.
 */
export interface FetcherInit extends RequestInit {
  onProgress?: (event: { bytesReceived: number; totalBytes: number | null }) => void;
}

export type Fetcher = (
  url: string,
  init?: FetcherInit
) => Promise<Response>;

/**
 * Metadata stored alongside each cached entry.
 * This is the memory's memory - what it knows about what it holds.
 */
export interface CacheEntry {
  key: string;
  url: string;
  filename: string;
  size: number;
  contentType: string | null;
  etag: string | null;
  lastModified: string | null;
  createdAt: number;
  lastAccessedAt: number;
  expiresAt: number | null;
  ttl: number | null;
  strategy: CacheStrategy;
  tags: string[];
  version: string | null;
  storedHash: string | null;
  headers: Record<string, string>;
  bytesReceived: number;
  totalBytes: number | null;
  complete: boolean;
  stale: boolean;
  /** Epoch timestamp (ms) when the stale-while-revalidate window ends. Null = no window. */
  swrExpiresAt: number | null;
  /** Epoch timestamp (ms) when the signed URL expires. Null when unknown. */
  signedUrlExpiresAt: number | null;
  /** Decay score - updated on every access, decays over time. */
  score: number;
  /** Total number of cache hits for this entry. */
  accessCount: number;
  /** If true, this entry survives eviction policies and sweeps. Only TTL expiry removes it. */
  pinned: boolean;
  /** Non-empty for chunk entries - references the parent video key. */
  parentKey?: string;
  /** Chunk index within the parent video (-1 or undefined = not a chunk). */
  chunkIndex?: number;
  /** Byte offset start in parent file (progressive only). */
  chunkStart?: number;
  /** Byte offset end, exclusive (progressive only). */
  chunkEnd?: number;
  /**
   * How this video's bytes were laid out, as resolved at the first write - set
   * on parent entries only. Recorded because the shape is frozen from then on,
   * so later decisions (notably whether chunk eviction can reclaim anything)
   * have to be judged against it rather than against current config.
   */
  videoStorageMode?: VideoShape;
  /** What eviction reclaims for this video - set on parent entries only. */
  videoEvictionMode?: VideoShape;
  /** "progressive", "hls", or "dash" - set on parent entries only. */
  chunkType?: string;

  // ── Persisted request defaults ─────────────────────────────────────
  // These mirror the fetch-context fields on `CacheRequestOptions` and are
  // populated last-write-wins by every successful `put()` and `get()` call.
  // The strategy engine consumes them via the 3-tier `resolveFetchContext`
  // helper (call > entry > cache config) so a refetch on TTL expiry replays
  // the same fetch context that originally created the entry.

  /** Persisted DownloadPriority for refetch queue ordering. */
  priority?: Priority;
  /** Persisted credentials mode for refetch fetch(). */
  credentials?: RequestCredentials;
  /**
   * Persisted RetryConfig for refetch. Wire format on native bridges is JSON;
   * round-tripped through `MetadataStore` persist/load.
   */
  retry?: RetryConfig;
  /**
   * What is known about this asset's failures - see {@link FailureRecord}.
   * Written by the negative cache; absent until something fails. An entry can
   * carry this *and* bytes, which is what lets `staleIfError` keep serving a
   * stale copy while the origin is spared.
   */
  failure?: FailureRecord;
  /** Persisted ignoreServerHeaders for refetch response parsing. */
  ignoreServerHeaders?: boolean;
  /** Persisted includeQueryString - affects cacheKey re-derivation on refetch. */
  includeQueryString?: boolean;
  /** Persisted NamingStrategy for the storage adapter. */
  naming?: NamingStrategy;

  // ── Packed chunk table (design §6) ─────────────────────────────────
  /**
   * Per-chunk metadata for composite parents (HLS/DASH/byte-range), keyed by a
   * byte-window id (`"<start>-<end>"`) on web; the native core keys by member
   * id. One record per cached chunk, carrying the full eviction-relevant stat
   * set so a 1000-segment video stays ONE index entry instead of 1000 child
   * rows. Authoritative for `bytesReceived` on composites: it equals the sum of
   * `chunks[*].length`. Absent on ordinary (non-composite) entries.
   */
  chunks?: Record<string, ChunkMeta>;
}

/**
 * The persisted request defaults of a {@link CacheEntry}, grouped the way every
 * binding's facade exposes them.
 *
 * This core keeps the fields flat on the entry (see the
 * `── Persisted request defaults ──` block above) while the native cores keep a
 * nested `CacheEntry.requestDefaults` and every SDK surfaces the nested form.
 * That mismatch is the whole reason for this type: it names the grouping once,
 * here, so the bindings stop each inventing it. `toRequestDefaults` in
 * `facade-entry.ts` does the regrouping.
 *
 * Absent a field means unset, which is distinct from `false` for the booleans:
 * unset falls through to cache-level config at resolve time.
 */
export interface RequestDefaults {
  strategy?: CacheStrategy;
  priority?: Priority;
  ignoreServerHeaders?: boolean;
  includeQueryString?: boolean;
  credentials?: RequestCredentials;
  naming?: NamingStrategy;
  /** Content version stamp; omitted = unset. */
  version?: string;
  headers?: Record<string, string>;
  retry?: RetryConfig;
  /** True iff the entry stores a non-empty refetch URL. */
  refetchable: boolean;
}

/**
 * One chunk/member's metadata inside a parent's packed chunk table (design §6).
 * Mirrors the native `ChunkMeta` struct so both cores rank chunks with the same
 * policy inputs. Persisted compactly in the index (see metadata-store).
 */
export interface ChunkMeta {
  /** Byte offset in the parent's synthetic space. */
  offset: number;
  /** Byte length of the chunk. */
  length: number;
  /** Epoch ms - recency for LRU/Decay. */
  lastAccessedAt: number;
  /** Hit count for LFU. */
  accessCount: number;
  /** Decay score. */
  score?: number;
  /** Per-chunk TTL in seconds; omitted when unset. */
  ttl?: number;
  /** Epoch ms when first written. */
  createdAt: number;
}

/**
 * Index persistence cadence & mode (design §9.6). The mode is resolved from the
 * adapter's capabilities: `auto` ⇒ coalesced write-back on a blob backend,
 * through-capable on a granular one. `through` is honoured only on granular
 * backends (it falls back to coalesced + a warning on a blob backend).
 */
export interface IndexPersistenceConfig {
  /** `auto` (default) | `coalesced` (debounced write-back) | `through` (per-mutation, granular only). */
  mode?: "auto" | "coalesced" | "through";
  /** Coalesce window in ms before a write-back fires. Default 100. */
  debounceMs?: number;
  /** Cap so a steady write stream still flushes at least this often. Default 1000. */
  maxDelayMs?: number;
  /** Flush after this many pending changes regardless of the timer. Default 256. */
  maxBatch?: number;
  /** Also flush on destroy / pagehide / visibilitychange:hidden. Default true. */
  flushOnHidden?: boolean;
}

/**
 * Cross-realm index coherence (design §9.6) - for sharing one index across tabs
 * / processes / replicas. Off by default and requires a granular backend.
 * Same-realm sharing is handled by strict naming, not this.
 */
export interface IndexCoherenceConfig {
  /**
   * Opt into cross-realm sharing. Default false. Implies `readThrough` (unless
   * explicitly disabled) and turns local periodic sweeps OFF - a single
   * designated holder owns eviction (index-persistence design §5.7).
   */
  shared?: boolean;
  /**
   * Consult the backing index on public reads so cross-realm create / update /
   * delete are reflected. Granular adapters only (a blob backend would reparse
   * the whole index per read - warned + ignored). Default: `shared`.
   */
  readThrough?: boolean;
  /**
   * Re-read a key only if the local copy is older than this many ms.
   * `0` (default) = consult the backend on every coherent read.
   */
  staleMs?: number;
}

/** Eviction policy - controls which items are removed first when the cache is full. */
export type EvictionPolicyType = "lru" | "lfu" | "decay";

/** Configuration specific to the decay eviction policy. */
export interface DecayPolicyConfig {
  /** Time in ms for score to halve if not accessed. Default: 604800000 (7 days). */
  decayHalfLifeMs?: number;
  /** Signed weight adjusting eviction priority by file size. Default: 0 (neutral). */
  sizeWeight?: number;
  /** Signed weight adjusting eviction priority by time-in-cache. Default: 0 (neutral). */
  ageWeight?: number;
}

/**
 * Result of resolving a signed URL.
 * `expiresAt` is an epoch timestamp (ms) - if provided, the library will
 * proactively re-resolve before expiry rather than waiting for a 403.
 */
export interface SignedUrlResult {
  url: string;
  expiresAt?: number;
}

/**
 * Callback to resolve a signed URL from a cache key. Called before fetch when
 * the actual download URL must be obtained dynamically (e.g. S3/CloudFront
 * signed URLs that expire).
 *
 * Returns a {@link SignedUrlResult} either synchronously or as a `Promise`.
 * If `expiresAt` is omitted, the cache auto-parses common signed-URL
 * query-string formats (`X-Amz-Expires` / `X-Goog-Expires` / `se` / `exp`)
 * to populate it.
 *
 * Aligned with the resolver signature on every other binding (Capacitor:
 * `SignedUrlResult | Promise<SignedUrlResult>`; Flutter:
 * `Future<SignedUrlResult>`; Swift: `@Sendable (String) async throws ->
 * SignedUrlResult`). The plain-string overload was removed in 2026-04-29
 * (Bucket B4) - wrap a bare URL with `{ url }`.
 */
export type SignedUrlResolver = (key: string) => Promise<SignedUrlResult> | SignedUrlResult;

/** Cache synchronisation configuration. */
export interface SyncConfig {
  /**
   * Reconcile the index against storage shortly after the cache initialises.
   * Default: **true**. An index that over-reports its size is something the
   * cache can fix by itself, and making every app opt in to that defeats the
   * point. It costs one pass over the index per launch, off the critical path -
   * `create()` does not wait for it, and it deletes nothing (see
   * `removeOrphanedFiles`).
   */
  onStartup?: boolean;
  /** Also reconcile on a timer. Default: false. */
  periodic?: boolean;
  /** Interval for periodic sync in ms. Default: 3600000 (1 hour). */
  intervalMs?: number;
  /**
   * Let the automatic passes delete: files in storage that no index entry
   * claims, and rows whose bytes are gone. Default: **false**, and deliberately
   * not tied to `onStartup` - repairing records is safe and repeatable,
   * deleting is neither. Two cases decide it. A version rollback: an older
   * build cannot read newer index records, skips them, and every file they
   * named then looks like an orphan. And concurrency: a row written just before
   * its bytes land reads exactly like a row whose bytes are gone, so an
   * automatic pass that pruned would race the app's own writes.
   *
   * Left off, an automatic pass only repairs accounting. A manual
   * `sync({ removeOrphans: true })` does the lot, at a moment the app chose.
   */
  removeOrphanedFiles?: boolean;
}

/** Proactive sweep configuration - periodically trim cache below a target size. */
export interface ProactiveSweepConfig {
  /** Enable proactive sweep. Default: false (opt-in). */
  enabled?: boolean;
  /** Target cache size as a percentage of maxSizeBytes (0-100). Default: 50. */
  targetPercent?: number;
  /** How often to run the sweep, in hours. Default: 24. */
  intervalHours?: number;
}

/** Idle cache decay configuration - shrink cache budget during inactivity. */
export interface IdleCacheDecayConfig {
  /** Enable idle cache decay. Default: false (opt-in). */
  enabled?: boolean;
  /** Days of inactivity for the cache budget to halve. Default: 7. */
  halfLifeDays?: number;
  /** Minimum cache budget floor in bytes. Default: 0. */
  minBudgetBytes?: number;
  /** How often to check and sweep during idle, in hours. Default: 12. */
  sweepIntervalHours?: number;
}

/** Video prefetch configuration - cache-level defaults for video sessions. */
export interface VideoPrefetchConfig {
  /** Bytes to prefetch before playback starts (fast-start). Per-session overrides take precedence. */
  prefetchBytes?: number;
  /**
   * Seconds of video to prefetch before playback starts. Resolved to bytes
   * at runtime once total size and duration are discovered. Useful when you
   * know roughly how much start-up buffer you want but not the encoding bitrate.
   *
   * Precedence: `prefetchBytes` (session) > `prefetchSeconds` (session)
   * > `prefetchBytes` (cache) > `prefetchSeconds` (cache).
   */
  prefetchSeconds?: number;
  /**
   * Sliding fetch-ahead window in SECONDS kept buffered ahead of the playhead
   * during streaming. Per-session `StreamOptions.fetchAheadSeconds` wins.
   * Default: 10 (10s). Converted to ms internally.
   */
  fetchAheadSeconds?: number;
  /** Download mode: 'progressive' streams sequentially, 'full' downloads entire file. Default: 'progressive'. */
  downloadMode?: "progressive" | "full";
}

/** Options for createMediaCache - the birth configuration of the cache. */
export interface MediaCacheConfig {
  /** Instance name - used to namespace internal keys when multiple caches share a StorageAdapter. */
  name?: string;
  /**
   * Where cached payloads are persisted. Optional - when omitted, the
   * cache picks a sensible default for the runtime:
   *
   *   - Browser / Service Worker: {@link CacheApiStorageAdapter} (Cache API
   *     bucket named `"media-cache"`).
   *   - Anywhere else (Node, React Native, tests with no Cache API): an
   *     in-memory adapter is used and a one-time warning is logged. Pass
   *     an explicit adapter (`FileSystemStorageAdapter`,
   *     `RNFSStorageAdapter`, etc.) for persistent caching off the web.
   */
  storage?: StorageAdapter;
  /** Optional separate storage for the metadata index (MMKV, AsyncStorage, etc.). Falls back to main storage if omitted. */
  indexStorage?: import("./index-storage.js").IndexAdapter;
  /** Index persistence cadence / mode (design §9.6). Defaults are sensible. */
  indexPersistence?: IndexPersistenceConfig;
  /** Cross-realm index coherence (design §9.6). Off by default; granular only. */
  indexCoherence?: IndexCoherenceConfig;
  request?: Fetcher;
  method?: HttpMethod;
  headers?: Record<string, string>;
  /** Credentials mode for all fetch requests (e.g. "include" for cross-origin cookies). */
  credentials?: RequestCredentials;
  defaultStrategy?: CacheStrategy;
  /**
   * How a video's bytes are laid out. Undefined (the default) resolves to
   * `"whole"` - one file - except where the storage adapter cannot do that, or
   * where `videoEvictionMode` asks for `"chunk"`. Per-call
   * `StreamOptions.videoStorageMode` wins. See {@link VideoShape}.
   *
   * Not applicable to HLS/DASH: adaptive segments are already separate objects
   * at manifest-defined sizes, so adaptive videos are always chunk-stored.
   */
  videoStorageMode?: VideoShape;
  /**
   * What unit eviction reclaims from a video. Undefined (the default) resolves
   * to `"whole"` - the video is a single eviction candidate. `"chunk"` makes
   * individual chunks candidates and is what turns on the per-chunk
   * bookkeeping, so it costs nothing unless asked for.
   */
  videoEvictionMode?: VideoShape;
  /**
   * The chunk unit in bytes: the segment size for chunked storage, and the
   * granularity at which chunk eviction reclaims. Default 4 MiB. Exact on
   * random-access adapters; on key/value adapters, where a chunk is whatever
   * range was written, it is a target rather than a grid. Progressive video
   * only - adaptive segment sizes come from the manifest.
   */
  chunkSizeBytes?: number;
  /**
   * Default TTL in seconds applied to every entry.
   *
   * - `undefined` / `null` (default) - fall through to server headers
   *   (`Cache-Control: max-age`, `Expires`).
   * - `> 0` - a fixed lifetime in seconds; server hints are ignored.
   * - `0` - expire immediately. Entries are still written and still served;
   *   they just start out stale, so every read revalidates. This is *not* a way
   *   to disable caching - for that, use the `network-only` strategy.
   *
   * With the `stale-while-revalidate` strategy and no `stale-while-revalidate`
   * response directive, the stale window is unlimited, so `0` gives you "always
   * serve the cached copy, always revalidate behind it".
   *
   * `0` means the same thing in every binding (Swift, Kotlin, RN native,
   * Flutter, Capacitor) and in the C++ core, which spells *absent* as `-1`
   * because `int64_t` has no null. Any other negative also reads as absent.
   */
  defaultTTL?: number | null;
  /**
   * Soft cap on total cached bytes. Eviction sweeps at the next opportunity
   * once usage exceeds this value. Defaults to **500 MiB** (524_288_000),
   * matching every native binding (Swift / Kotlin / Capacitor / Flutter /
   * React Native). Pass `Infinity` (or a very large number) to effectively
   * disable the cap and rely on the storage adapter / OPFS quota / OS.
   */
  maxSizeBytes?: number;
  /**
   * How often the eviction manager wakes up and runs a maintenance pass
   * (proactive sweep, idle decay, expired entries). Milliseconds. Default:
   * `3_600_000` (1 hour). Aligned with `cleanupIntervalMs` on every native
   * binding.
   */
  cleanupIntervalMs?: number;
  /**
   * Maximum concurrent in-flight downloads across all hosts.
   *
   * `undefined` / `null` / `0` / `-1` (the default) means "unlimited" - the
   * `DownloadQueue` applies an internal safety ceiling
   * (`DownloadQueue.UNLIMITED_CONCURRENCY_CAP`, currently 64) so the queue
   * stays bounded. The browser fetch stack already throttles per-host (~6
   * connections under HTTP/1.1, multiplexed under HTTP/2), so the cap is
   * almost never hit in practice. Set a positive integer to impose a strict
   * app-level cap (e.g. `2` on metered connections). Aligned with
   * `maxConcurrentDownloads` on every native binding.
   */
  maxConcurrentDownloads?: number | null;
  /**
   * Emit-side coalescing for `downloadProgress` events, mirroring the native
   * core. The producer rate-limits per key by interval (ms) **and** a minimum
   * byte advance; the terminal (100%) always flushes. Defaults: 100 ms / 0.
   * Set `downloadProgressIntervalMs: 0` to emit one event per network chunk.
   * Only relevant while at least one `downloadProgress` listener is attached
   * (the emit is listener-gated regardless). Aligned with the C++/native
   * `downloadProgressIntervalMs` / `downloadProgressMinBytes` config.
   */
  downloadProgressIntervalMs?: number;
  downloadProgressMinBytes?: number;
  /**
   * Emit-side coalescing for `cacheProgress` (streamed-write) events. Independent
   * of the `downloadProgress*` knobs. Default cadence 100 ms / 0 bytes; used as
   * the default for `cache.stream()`'s per-session `cacheInterval`. Aligned with
   * the C++/native `cacheProgressIntervalMs` / `cacheProgressMinBytes` config.
   */
  cacheProgressIntervalMs?: number;
  cacheProgressMinBytes?: number;
  retry?: RetryConfig;
  /**
   * Negative caching - stop re-requesting an asset that keeps failing.
   * Off until `{ enabled: true }`; see {@link NegativeCacheConfig}.
   */
  negativeCache?: NegativeCacheConfig;
  plugins?: MediaCachePlugin[];
  /**
   * Minimum severity to emit. Default `"warn"` - real problems surface, normal
   * operation is silent. `"silent"` disables logging entirely.
   *
   * `MEDIACACHE_LOG_LEVEL` (env var, or `localStorage` in a browser) overrides
   * this, because its purpose is turning logging on in a deployed app you cannot
   * rebuild. It overrides the level only, never the sink.
   */
  logLevel?: import("./logging/index.js").LogLevel;
  /**
   * Where records go. Defaults to a console sink. Supply your own to forward
   * into pino, winston, Sentry or anything else - it is one `log()` method.
   */
  logger?: import("./logging/index.js").Logger;
  /**
   * Strip credentials and query strings from URLs before they reach the logger.
   * Default `true`, because signed URLs carry their authorisation in the query
   * string and would otherwise land in a log aggregator. Turn it off only for
   * local debugging.
   */
  redactUrls?: boolean;
  ignoreServerHeaders?: boolean;
  /**
   * stale-if-error (RFC 5861): whether an EXPIRED cached entry may be served
   * as a last resort when the network attempt fails (offline, DNS, 5xx…).
   * Applies to `cache-first`, `network-first`, and the too-stale
   * `stale-while-revalidate` branch. Never makes expired content the first
   * choice - a reachable network always refetches. `cache-only` is exempt
   * (it never attempts the network, so there is no error to fall back from).
   *
   *   - `true` (default) - serve expired fallbacks with no time bound.
   *   - `false` - never serve expired content.
   *   - number - serve only within N seconds past `expiresAt`.
   *
   * Per-request `options.staleIfError` overrides this.
   */
  staleIfError?: boolean | number;
  resolveSignedUrl?: SignedUrlResolver;
  /**
   * Whether a 403 on a **freshly minted** signed URL also earns the single
   * free re-resolve. Default `false`: a URL this `get()` just asked the
   * resolver for is assumed good, so its 403 is a genuine authorization
   * failure governed by `retry.perStatusCode` - only a *reused* signature is
   * treated as possibly stale.
   *
   * Set `true` when the resolver can hand back an already-dead URL, which it
   * can whenever it serves tokens from its own cache: the signature is fresh
   * to us and stale to the origin. Costs one extra request per genuine 403.
   *
   * Applies to the `get()` download path. The RN backends default it on, so
   * `get()` recovers the same way on web as it does through the native
   * facade's own retry - see `JsBackend`'s constructor.
   */
  reresolveFreshSignedUrlOn403?: boolean;
  /** Include query-string parameters in derived cache keys. Default: true. Per-request overrides take precedence. */
  includeQueryString?: boolean;
  /**
   * On-disk layout for cached entries inside the resolved cache root.
   * See {@link StorageLayout} for the per-mode semantics. Default: `"mirror"`.
   *
   * `location` / `name` / `basePath` decide *where the cache root lives*;
   * `layout` decides *how each entry is laid out below it*. The two layers
   * are orthogonal.
   */
  layout?: StorageLayout;
  /**
   * Default {@link NamingStrategy} applied to entries when a per-call
   * `naming` override is absent. Default: `"original"` (use the URL
   * basename). Per-request `options.naming` always wins.
   */
  defaultNaming?: NamingStrategy;
  /** Cache synchronisation options. */
  sync?: SyncConfig;
  /**
   * Eviction policy - controls which items are removed first when the cache
   * exceeds `maxSizeBytes`.  Pass a policy **object** for full control
   * (including custom implementations), or a shorthand string for built-ins.
   *
   * ```ts
   * evictionPolicy: new DecayEvictionPolicy({ decayHalfLifeMs: 86_400_000 })
   * evictionPolicy: "lru"  // shorthand - equivalent to new LRUEvictionPolicy()
   * ```
   *
   * Default: `new DecayEvictionPolicy()`.
   */
  evictionPolicy?: import("./eviction-policy.js").EvictionPolicy | EvictionPolicyType;
  /**
   * Decay-policy parameters used when `evictionPolicy` is the string
   * `"decay"`. Pass an instantiated `new DecayEvictionPolicy({ ... })`
   * directly to `evictionPolicy` for full control; this field is the
   * shorthand path.
   */
  decayPolicy?: DecayPolicyConfig;
  /**
   * Opt-in in-memory LRU read cache layered over the storage adapter.
   * Whole-blob entries are kept in RAM after write/read so repeat reads
   * skip the IndexedDB / OPFS / Cache API round-trip. `true` uses defaults
   * (50 MB); pass `{ maxBytes }` to configure the budget.
   *
   * Not to be confused with the streaming `TeeBuffer` (always-on per-key
   * sliding window near the playback position) - this caches *whole* blobs
   * for all reads. Only accelerates main-thread reads; in SW mode media is
   * served inside the Service Worker and never hits this layer. If you want
   * the entire cache in RAM instead of a hot layer, use
   * `MemoryStorageAdapter` as the storage itself.
   */
  memoryReadCache?: boolean | import("./memory-read-cache.js").MemoryReadCacheConfig;
  /** Proactive sweep - periodically evict low-priority items to a target size. */
  proactiveSweep?: ProactiveSweepConfig;
  /** Idle cache decay - shrink cache budget exponentially during inactivity. */
  idleCacheDecay?: IdleCacheDecayConfig;
  /** Video prefetch defaults - applied to all video sessions unless overridden per-session. */
  videoPrefetch?: VideoPrefetchConfig;
  /**
   * When true, indicates a Service Worker is controlling fetch events and
   * can serve cached resources transparently. In this mode, `cache.get()`
   * returns `handle.uri = originalUrl` immediately (the SW will serve it)
   * and runs the cache resolution in the background.
   *
   * Default: auto-detected via `navigator.serviceWorker?.controller`.
   * Set explicitly to `true` or `false` to override detection.
   */
  serviceWorkerControlled?: boolean;
}

/** Per-status-code retry behaviour. */
export interface StatusCodeRetryConfig {
  retry?: boolean;
  backoffMs?: number;
  maxRetries?: number;
}

/**
 * HTTP-lane retry policy - retries for requests that **completed** but came
 * back with a retryable HTTP error status (5xx, 408, 429 by default;
 * per-code overrides via {@link HttpRetryConfig.perStatusCode}).
 *
 * Disabled by default: the engine never blindly retries HTTP error codes
 * unless you explicitly opt in with `enabled: true`.
 */
export interface HttpRetryConfig {
  /** Lane switch. Default: `false` - HTTP errors are not retried. */
  enabled?: boolean;
  /** Max retries once the lane is enabled. Default: 3. */
  maxRetries?: number;
  backoff?: "fixed" | "exponential" | "linear";
  /** Base backoff in milliseconds. Default: 1000. */
  backoffDelayMs?: number;
  /** Ceiling on any single backoff delay (ms). Default: 60 000. */
  maxBackoffDelayMs?: number;
  /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default: 0.2. */
  backoffJitter?: number;
  /** Per-HTTP-status-code overrides (only consulted when the lane is enabled). */
  perStatusCode?: Record<number, StatusCodeRetryConfig>;
}

/**
 * Transport-lane retry policy - retries for requests that **never completed**
 * (offline, DNS failure, TCP reset, timeout). Enabled by default so a
 * download resumes automatically the moment the network comes back.
 */
export interface TransportRetryConfig {
  /** Lane switch. Default: `true` - transport failures are retried. */
  enabled?: boolean;
  /** Max transport-lane retries. -1 = unbounded; 0 = none. Default: 3. */
  maxRetries?: number;
  /**
   * When true (default), a retry triggered while the runtime reports offline
   * first parks on the `online` event (up to `reconnectWaitMs`) instead of
   * burning attempts against a dead network.
   */
  waitForReconnect?: boolean;
  /** Max wait for reconnect, in ms. -1 / omitted = unbounded. */
  reconnectWaitMs?: number;
  backoff?: "fixed" | "exponential" | "linear";
  /** Base backoff in milliseconds. Default: 1000. */
  backoffDelayMs?: number;
  /** Ceiling on any single backoff delay (ms). Default: 60 000. */
  maxBackoffDelayMs?: number;
  /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default: 0.2. */
  backoffJitter?: number;
}

/**
 * Retry policy used at both the cache level (`MediaCacheConfig.retry`) and
 * per-request level (`CacheRequestOptions.retry`). Two fully independent
 * lanes, each with its own `enabled` switch and backoff curve:
 *
 * - **`transport`** - the request never completed (offline, DNS, reset).
 *   On by default, with wait-for-reconnect.
 * - **`http`** - the request completed with a retryable error status.
 *   Off by default (opt-in).
 *
 * Item-level fields merge per-lane, per-field onto cache-level defaults: a
 * per-request `{ http: { maxRetries: 5 } }` overrides only that field and
 * inherits everything else.
 */
export interface RetryConfig {
  /** Transport lane - connectivity failures. Default: enabled. */
  transport?: TransportRetryConfig;
  /** HTTP lane - retryable error statuses. Default: disabled. */
  http?: HttpRetryConfig;
}

// ─── Negative caching (remembering a failure) ────────────────────────────

/** Per-status-code negative-cache behaviour. See {@link NegativeCacheConfig}. */
export interface StatusNegativeCacheConfig {
  /** Whether this status is remembered at all. */
  remember?: boolean;
  /** Consecutive terminal failures before suppression starts. */
  after?: number;
  /** Base suppression window, in seconds. */
  ttlSeconds?: number;
  /** Ceiling on the window as it doubles. */
  maxTtlSeconds?: number;
}

/**
 * Negative caching - remembering that a fetch *failed*, so a permanently broken
 * asset stops being re-requested on every render.
 *
 * Distinct from {@link RetryConfig}, and composed with it in series rather than
 * competing: retry decides how hard to try *within* one request (in memory, with
 * timers), while this decides when the asset may be tried *again* (persisted on
 * the entry, compared against the clock at read time). A suppressed request never
 * reaches the retry machinery, because no request is made.
 *
 * **Off by default** - `enabled` must be set explicitly. Suppression swallows
 * errors, and in development you want to see them; this is a damage-control
 * feature for production traffic. Everything else has a recommended default, so
 * `{ enabled: true }` is the whole opt-in:
 *
 * ```ts
 * createMediaCache({
 *   negativeCache: { enabled: process.env.NODE_ENV === "production" },
 * })
 * ```
 *
 * The recommended policy is deliberately conservative - it remembers failures
 * that are statements about the *asset* (404, 410, and the other deterministic
 * 4xx) on the first failure, gives transient failures (429, 5xx) three chances
 * and a short window, and never remembers `401`/`403` or transport failures at
 * all. The last of those matters most: a transport failure describes the
 * client's network, not the asset, so remembering one would let a train tunnel
 * poison the whole cache.
 */
export interface NegativeCacheConfig {
  /** Master switch. Default: `false`. */
  enabled?: boolean;
  /**
   * Read existing records, i.e. actually suppress. Default: `true`.
   *
   * `{ enabled: true, consult: false }` is the rollout mode: records and logs
   * every failure, suppresses nothing, so you can see what *would* have been
   * suppressed before letting it.
   */
  consult?: boolean;
  /** Write new records. Default: `true`. */
  remember?: boolean;
  /** Consecutive terminal failures before suppressing. Default: per status. */
  after?: number;
  /** Base suppression window in seconds. Default: per status. */
  ttlSeconds?: number;
  /** Ceiling on any single window as it doubles. Default: per status. */
  maxTtlSeconds?: number;
  /** Growth curve between `ttlSeconds` and `maxTtlSeconds`. Default: exponential. */
  backoff?: "fixed" | "exponential" | "linear";
  /**
   * Honour `Retry-After` and `Cache-Control` on the *error* response. Default:
   * `true` (unless `ignoreServerHeaders` is set). RFC 9111 already makes 404 and
   * 410 cacheable, so an origin with an opinion about its own errors should win
   * over any default here. `no-store` on an error means "do not remember this".
   */
  honorServerHeaders?: boolean;
  /**
   * Remember transport failures (offline, DNS, connection reset) too.
   * Default: `false` - see the note on this interface.
   */
  transport?: boolean;
  /**
   * Per-status overrides. Same key space as
   * {@link HttpRetryConfig.perStatusCode}, different question: that map asks
   * "is this worth re-attempting now", this one asks "how long is it remembered".
   */
  perStatusCode?: Record<number, StatusNegativeCacheConfig>;
  /**
   * Ceiling on remembered failures per cache, evicted least-recent-first.
   * Default: 2048 (~400 KB of index). Bounds an app that walks thousands of
   * dead URLs.
   */
  maxEntries?: number;
  /**
   * How long a record outlives its own window before being swept, in seconds.
   * Default: 3600. Non-zero because dropping the record also drops
   * `consecutive`, which resets the escalation and hands a chronically dead
   * asset its full request budget back.
   */
  retainAfterExpirySeconds?: number;
}

/**
 * What is known about an asset's failures. Present on {@link CacheEntry.failure}
 * once {@link NegativeCacheConfig} is enabled and something has failed.
 *
 * An annotation on the entry rather than an entry of its own, so that an asset
 * can have *both* bytes and a failure - a cached image whose revalidation now
 * 500s keeps serving under `staleIfError` while the origin is still spared.
 */
export interface FailureRecord {
  /** HTTP status, or `0` for a transport failure. */
  status: number;
  /** Stable code from the log vocabulary, e.g. `HTTP_ERROR`, `NETWORK_TIMEOUT`. */
  errorCode: string;
  /** Short human-facing discriminant, for logs and devtools. */
  reason: string;
  firstFailedAt: number;
  lastFailedAt: number;
  /** Terminal failures in a row. Reset to 0 by any success. */
  consecutive: number;
  /**
   * Wall-clock ms until which requests are answered from this record.
   * `0` means the failure is being *counted* but not yet suppressed - the
   * status has an `after` threshold that has not been reached.
   */
  suppressUntil: number;
  /** How many requests this record has answered. Diagnostics only. */
  suppressedHits: number;
}

// ─── Range + composite request types (byte-range get, HLS/DASH) ──────────

/**
 * Byte window for a ranged fetch - the generic, asset-agnostic request form.
 *
 * `toBytes` is exclusive. Valid for any asset the server serves with
 * `206`/`Content-Range`.
 *
 * One shape describes a byte window everywhere: this, the coverage
 * {@link ByteRange} the RangeStore reports, and the facades. They were three
 * different spellings of the same two numbers (`fromBytes`/`toBytes` here,
 * `start`/`end` in coverage, `start`/`end` again but half-open differently on
 * Capacitor and RN), which is what made a shape mismatch between them
 * type-check quietly.
 */
export interface ByteRangeRequest {
  fromBytes: number;
  toBytes: number;
}

/**
 * Time window for a ranged fetch. Only resolvable for **time-addressable**
 * assets (video/audio/HLS/DASH/indexed-progressive). On a non-time-addressable
 * asset a seconds range is a **soft reject** (`warn` + `handle.error`, no
 * network/partial write) - never a throw and never a silent full download.
 * `toSeconds` is exclusive.
 */
export interface TimeRange {
  fromSeconds: number;
  toSeconds: number;
}

/**
 * Generic fetch window accepted by `range` on {@link CacheRequestOptions}.
 * Accepts BOTH units everywhere; the engine resolves them against the asset.
 */
export type RangeRequest = ByteRangeRequest | TimeRange;

/**
 * Minimal variant descriptor for an adaptive (HLS/DASH) rendition - unifies an
 * HLS variant and a DASH representation.
 */
export interface VariantInfo {
  /** Declared bitrate in bits/sec (HLS `BANDWIDTH` / DASH `@bandwidth`). */
  bandwidth: number;
  width: number | null;
  height: number | null;
  codecs: string | null;
  /** The variant/representation playlist or base URL, when known. */
  uri?: string;
}

/**
 * Opt-in HLS/DASH / composite-specific knobs, nested under
 * {@link CacheRequestOptions.composite} so they never pollute the top-level
 * autocomplete of a normal image/json/file `get`. Absent for non-adaptive gets.
 */
export interface CompositeRequestOptions {
  /**
   * Which rendition to materialise, as a {@link StreamOptions.bitrate} string -
   * `"highest"` (default) / `"lowest"` / `"auto"`, or a bits/sec cap like
   * `"2500000"` / `"2500k"` / `"2.5M"` (highest rendition at or below the cap).
   */
  bitrate?: string;
  /** TTL (s) for the manifest/playlist member - short for live, long/omit for VOD. */
  manifestTtl?: number;
  /** TTL (s) for media-segment members - usually long. */
  segmentTtl?: number;
  /** TTL (s) for the HLS AES key member (optional). */
  keyTtl?: number;
  /**
   * What eviction reclaims for this composite. Mirrors the top-level
   * {@link CacheRequestOptions.videoEvictionMode}; when both are set the
   * nested value wins. Default `"whole"`.
   *
   * There is no companion storage knob: adaptive members are already separate
   * objects sized by the manifest, so a composite is always chunk-stored and
   * `"chunk"` eviction is always available to it.
   */
  videoEvictionMode?: VideoShape;
  /** The chunk unit in bytes for this composite. */
  chunkSizeBytes?: number;
  /** Explicit manifest-format override when content-type/extension are ambiguous. */
  format?: "hls" | "dash";
}

/**
 * Flat option bag accepted by `cache.composite(parentKey, opts?)` - base request
 * options plus the composite knobs merged (no nesting, because the composite
 * context is inherently streaming), plus an optional `totalSize` construction
 * hint for the parent range map.
 */
export type CompositeOptions = CacheRequestOptions &
  CompositeRequestOptions & {
    /** Known total byte size for the parent range map, if available up front. */
    totalSize?: number;
  };

/** One member's accounting, returned by {@link CompositeMembers.list}. */
export interface CompositeMemberInfo {
  /** Member id (HLS/DASH = the segment URL; byte-range form `url#start-end`). */
  id: string;
  /** Stored byte length of the member. */
  size: number;
  /** True iff the member's whole byte span is currently present (not evicted). */
  present: boolean;
}

/** Per-member write options. */
export interface MemberWriteOptions {
  /** Per-member TTL (s); overrides the parent/class TTL for this member. */
  ttl?: number;
}

/**
 * Layer 2 - id-addressed members on top of a {@link CompositeEntry}. A thin
 * allocator + member map (`id → {offset,len,ttl?}`) over the offset-addressed
 * Layer 1. Member presence is **derived from Layer-1 coverage** (no second
 * source of truth): evicting the backing chunk simply makes the member
 * `present:false`.
 */
export interface CompositeMembers {
  /** Allocate an offset (append) and write `data` under `memberId`. */
  write(
    memberId: string,
    data: ArrayBuffer,
    options?: MemberWriteOptions,
  ): Promise<void>;
  /** Read a member's bytes; `null` if absent or evicted. */
  read(memberId: string): Promise<ArrayBuffer | null>;
  /** Whether the member is recorded and currently fully present. */
  has(memberId: string): Promise<boolean>;
  /** List all recorded members with size + presence. */
  list(): Promise<CompositeMemberInfo[]>;
  /**
   * Drop a member's bytes while RETAINING its slot record, so it becomes
   * `present:false` (presence is derived from Layer-1 coverage). No-op when
   * the member was never recorded. Mirrors the native C++ `evictMember`.
   */
  evict(memberId: string): Promise<void>;
}

/**
 * Layer 1 - a composite cache entry: one parent key whose bytes are written and
 * read by **offset** (over the existing {@link RangeStore} machinery), with
 * chunk-level eviction. The general "one entry, many parts" primitive (HLS/DASH
 * segments, model-weight shards, tiled assets, sprite atlases, any grouped
 * multi-part resource). Returned by {@link MediaCache.composite}.
 */
export interface CompositeEntry {
  /** Write `data` at byte `offset` (RangeStore chunk + child eviction entry). */
  writeChunk(offset: number, data: ArrayBuffer): Promise<void>;
  /** Read `length` bytes at `offset`; `null` if not fully present. */
  readChunk(offset: number, length: number): Promise<ArrayBuffer | null>;
  /** Current byte coverage of the parent entry. */
  ranges(): Promise<ByteRange[]>;
  /** Evict `[offset, offset+length)` (RangeStore `deleteRange`). */
  evictChunk(offset: number, length: number): Promise<void>;
  /** The id-addressed member view (Layer 2) over this entry. */
  members(): CompositeMembers;
}

/** Per-request options passed to cache.get(). */
export interface CacheRequestOptions {
  /**
   * Log level for this request only, so one problematic URL can be traced
   * without turning the level up for everything the cache is doing.
   *
   * `MEDIACACHE_LOG_LEVEL` still wins where it is readable, so this cannot be
   * used to hide records from someone debugging a running app.
   */
  logLevel?: import("./logging/index.js").LogLevel;
  strategy?: CacheStrategy;
  /**
   * TTL in seconds for this request only, overriding the cache's `defaultTTL`.
   *
   * - `undefined` / `null` - not specified: inherit `defaultTTL`, then server
   *   headers. Passing `null` inherits rather than clears.
   * - `0` - expire immediately; the entry is written but starts out stale, so
   *   every read revalidates.
   * - `> 0` - a fixed lifetime; server hints are ignored.
   */
  ttl?: number | null;
  priority?: Priority;
  tags?: string[];
  version?: string;
  filename?: string;
  naming?: NamingStrategy;
  cacheKey?: string;
  headers?: Record<string, string>;
  /** Credentials mode for this request (overrides config-level). */
  credentials?: RequestCredentials;
  method?: HttpMethod;
  body?: string | ArrayBuffer;
  signal?: AbortSignal;
  ignoreServerHeaders?: boolean;
  /**
   * stale-if-error override for this request - see
   * {@link MediaCacheConfig.staleIfError}. `true`/`false`/seconds window.
   */
  staleIfError?: boolean | number;
  retry?: RetryConfig;
  /**
   * Negative-cache override for this request - see
   * {@link MediaCacheConfig.negativeCache}. Fields sparse-merge onto the
   * cache-level policy.
   *
   * `{ consult: false }` is the escape hatch behind a user-facing "try again"
   * button: it bypasses an active suppression window without erasing the
   * history that justified it.
   */
  negativeCache?: NegativeCacheConfig;
  resolveSignedUrl?: SignedUrlResolver;
  /** Include query-string parameters in the cache key for this request. Overrides global config. */
  includeQueryString?: boolean;
  /** Pin this entry - it will survive eviction policies and sweeps. */
  pinned?: boolean;
  /**
   * Generic fetch window - `{ fromBytes, toBytes }` or `{ fromSeconds, toSeconds }`.
   * **Fetch-time-only** (NOT persisted on the entry, like `method`/`body`/
   * `signal`): it says *which bytes/segments to fetch now*. Honored by
   * `get`/`stream`; ignored by `put`. Primarily a single-asset concept - pair
   * with single-URL calls (one `range` across a `prefetch` batch is ambiguous).
   */
  range?: RangeRequest;
  /**
   * Per-item overrides of the cache-level video shape - same three names, same
   * values, same meaning, with the item winning. They apply to any
   * range-backed entry, not just video. Storage shape and chunk size are
   * settled at the first write and cannot change afterwards; eviction mode can
   * be changed later via `setVideoEvictionMode()`.
   */
  videoStorageMode?: VideoShape;
  videoEvictionMode?: VideoShape;
  chunkSizeBytes?: number;
  /**
   * Opt-in HLS/DASH / composite knobs. **Absent** for normal image/json/file
   * gets. Presence (or a `range` / detected manifest URL) is what routes `get`
   * into the composite/member path; `get(manifestUrl, { composite })` forwards
   * to {@link MediaCache.composite}.
   */
  composite?: CompositeRequestOptions;
}

/**
 * One entry in a {@link MediaCache.prefetch} batch - a URL plus its own
 * per-URL options. This is the only form that can carry a per-URL
 * {@link CacheRequestOptions.cacheKey} (or per-URL `headers`/`resolveSignedUrl`),
 * since a batch's shared options can't set a `cacheKey` (every URL would collide
 * onto the same key). Options are merged over the batch's `sharedOptions`
 * (item wins per field; `tags` are unioned).
 */
export interface PrefetchItem {
  url: string;
  options?: CacheRequestOptions;
}

/**
 * Options for {@link MediaCache.stream} - the unified video-streaming verb.
 *
 * A streamed video is a first-class cache entry, so `StreamOptions` extends
 * the full {@link CacheRequestOptions} (`strategy`, `ttl`, `priority`, `tags`,
 * `version`, `cacheKey`, `headers`, `credentials`, `pinned`, `retry`,
 * `resolveSignedUrl`, `includeQueryString`, `signal`, …) and layers the
 * streaming-specific knobs on top.
 *
 * `strategy` is the full string - `"stale-while-revalidate"`, not `"swr"`.
 */
/**
 * How a streamed video is fetched: sequential head-first (`"progressive"`) or
 * the whole file at once (`"full"`). Same name and values on every binding -
 * the React Native components take it as a `source.downloadMode` shorthand.
 */
export type DownloadMode = "progressive" | "full";

export interface StreamOptions extends CacheRequestOptions {
  // ── MSE-only (ignored under SW; the browser demuxes `<video src>`) ──
  /**
   * Full MIME type with codecs, e.g.
   * `'video/mp4; codecs="avc1.42E01E,mp4a.40.2"'`. Required for the MSE feed
   * path (`handle.attach()`); ignored under a controlling Service Worker,
   * where the browser sniffs the container itself.
   */
  mimeType?: string;

  // ── Prefetch / warm-ahead (both paths) ──
  /** Warm the head (moov/init + first N **seconds**) into the cache. */
  prefetchSeconds?: number;
  /** Warm the first N **bytes** into the cache. Wins over `prefetchSeconds`. */
  prefetchBytes?: number;
  /**
   * Sliding fetch-ahead window kept buffered AHEAD of the playhead, in
   * **seconds** (MSE feed). Distinct from the one-shot head warm
   * `prefetchBytes`/`prefetchSeconds`. Default 10s. Same name/unit on every
   * native binding (`StreamingSessionOptions.fetchAheadSeconds`).
   */
  fetchAheadSeconds?: number;
  /**
   * Rendition / bitrate selection for **adaptive** (HLS/DASH) sources. One knob
   * that both caps player ABR and picks which rendition the prefetch warms, so
   * warmed bytes == played bytes.
   *
   * - unset / `"highest"` / `"auto"` - best rendition (default, uncapped).
   * - `"lowest"` - smallest rendition.
   * - `"2500000"` / `"2500k"` / `"2.5M"` - cap at N bits/sec (highest at-or-below).
   *
   * No-op for a progressive (single-rendition) source.
   */
  bitrate?: string;

  // ── Adaptive (HLS/DASH) - cache.stream() façade routes these to the
  //    adaptive player (hls.js / dash.js). Ignored for a progressive source. ──
  /**
   * Force the adaptive container. Omit to sniff from the URL extension
   * (`.m3u8` → HLS, `.mpd` → DASH); required for signed / extensionless
   * manifest URLs. When set (or sniffed), `cache.stream()` drives the
   * cached adaptive player instead of the progressive MSE/SW path.
   */
  format?: "hls" | "dash";
  /**
   * Inject the `hls.js` constructor to skip the dynamic import (app already
   * bundles it / wants a specific build). Adaptive HLS only.
   */
  hlsLib?: unknown;
  /** Inject the `dashjs` module to skip the dynamic import. Adaptive DASH only. */
  dashLib?: unknown;
  /**
   * Escape hatch: called with the constructed adaptive library instance
   * (hls.js `Hls` / dash.js `MediaPlayer`) so advanced per-player config stays
   * reachable through the façade. Adaptive only.
   */
  onReady?: (player: unknown) => void;

  /** Sequential head-first (`"progressive"`) vs whole-file (`"full"`). */
  downloadMode?: DownloadMode;
  /** Stop fetching while the player is paused (MSE feed). */
  pauseOnPause?: boolean;
  /** How often the MSE feed appends to the SourceBuffer, in ms (MSE feed). */
  feedInterval?: number;
  /** How often the MSE feed issues range requests, in ms (MSE feed). */
  cacheInterval?: number;

  // ── Video shape (per-video override of the cache-level defaults) ─────────
  /**
   * How this video's bytes are laid out. See {@link VideoShape}. Settled at
   * the first write - there is no migration of bytes already on disk.
   */
  videoStorageMode?: VideoShape;
  /**
   * What eviction reclaims for this video. `"chunk"` needs chunked storage:
   * combined with an explicit `videoStorageMode: "whole"` it is refused with a
   * warning, but on its own it promotes the storage shape to match.
   */
  videoEvictionMode?: VideoShape;
  /** The chunk unit in bytes for this video. Default 4 MiB. */
  chunkSizeBytes?: number;
  /**
   * Network range-request size in bytes - how much is asked for per fetch
   * while feeding the player. Unrelated to `chunkSizeBytes`, which is about
   * how the bytes are stored once they arrive.
   */
  chunkSize?: number;
  /** Initial probe size in bytes. */
  probeSize?: number;

  /** Override the cache's fetcher for this video only. */
  fetcher?: Fetcher;
}

/**
 * Options for {@link MediaCache.warmVideoSection} - the canonical
 * explicit-window adaptive (HLS/DASH) warm. A flat bag: the window + rendition
 * knobs plus the full {@link CacheRequestOptions} (ttl/tags/headers/priority/
 * strategy/`cacheKey`/pinned/`resolveSignedUrl`/…), mirroring the native SDKs'
 * `cache.warmVideoSection(url, opts)`.
 *
 * Omitting `fromSeconds`/`toSeconds` warms the **whole** video (of the `bitrate`-selected
 * rendition). `store` is a native-only concept (explicit member store) - it is
 * accepted-and-ignored on web, where the composite entry is the store, so the
 * same call site compiles across platforms.
 */
export interface WarmVideoSectionOptions extends CacheRequestOptions {
  /** Window start in seconds (snaps outward to a segment boundary). Omit ⇒ 0. */
  fromSeconds?: number;
  /** Window end in seconds (snaps outward). Omit ⇒ end of video. */
  toSeconds?: number;
  /**
   * Rendition selection for adaptive sources - `"highest"` (default) /
   * `"lowest"` / `"2500000"` / `"2.5M"` (cap). No-op on a progressive source.
   */
  bitrate?: string;
  /** Force the adaptive container; omit to sniff `.m3u8` → HLS / `.mpd` → DASH. */
  format?: "hls" | "dash";
  /** TTL (ms) for the manifest/playlist members. */
  manifestTtl?: number;
  /** TTL (ms) for segment members. */
  segmentTtl?: number;
  /** TTL (ms) for (HLS) AES key members. */
  keyTtl?: number;
}

/**
 * Result of {@link MediaCache.warmVideoSection}. `membersWarmed` counts the
 * manifest/playlist/init/segment/key members that are now present;
 * `membersFailed` counts members whose fetch errored (the warm is tolerant -
 * one bad segment does not sink the section). Same shape as the native SDKs'
 * `WarmSectionResult`, plus `parentKey`/`format`.
 */
export interface WarmVideoSectionResult {
  /** The composite parent cache key the members were warmed under. */
  parentKey: string;
  /** The detected/forced adaptive container. */
  format: "hls" | "dash";
  membersWarmed: number;
  membersFailed: number;
}

/**
 * The resolved cache entry returned by `cache.get()` and exposed as the
 * `entry` escape hatch on the cross-platform `useCachedMedia` hooks
 * (React, Preact, Solid, Angular, Vue, Svelte, React Native, Capacitor,
 * Flutter). The shape is the same everywhere.
 */
export interface CachedMedia {
  /**
   * Usable URL for the cached resource. Bind directly to `<img src>`,
   * `<video src>`, `<audio src>`, etc.
   *
   * What it is depends on where the bytes live, in this order:
   *
   * - **With SW active**: the original request URL (the SW intercepts and serves).
   * - **A byte window** - a ranged `get({ range })` or a manifest: a `blob:`
   *   URL over that window. No path can express "bytes X to Y", so this is the
   *   one case with no alternative.
   * - **File-backed storage** (Node's `FilesystemStorageAdapter`, the React
   *   Native adapters): a `file://` URI. Zero-copy and streamable - unlike a
   *   `blob:` URL, which would copy the whole asset into the heap and pin it
   *   there until {@link DownloadHandle.release}.
   * - **On the web**: a `blob:` URL created from the cached bytes.
   * - **Neither** (memory storage off the web): `""`, with a warning. There is
   *   no honest URL for bytes that live only in a heap `Map` - the cache key
   *   would be the origin URL, so binding it would re-download what you just
   *   cached. Use {@link CachedMedia.data} instead.
   *
   * The list describes *cached* bytes. A result that was never stored - a
   * `network-only` get, or one a plugin supplied - keeps whatever `src` it
   * arrived with, since the origin URL is the only loadable thing there is.
   */
  src: string;
  status: "cached" | "downloaded" | "revalidated" | "passthrough";
  metadata: CacheEntry;
  fromCache: boolean;

  /** Read the cached body as raw bytes (like `Response.arrayBuffer()`). */
  data(): Promise<ArrayBuffer>;
  /** Read the cached body as a UTF-8 string (like `Response.text()`). */
  text(): Promise<string>;
  /** Read and JSON-parse the cached body (like `Response.json()`). */
  json<T = unknown>(): Promise<T>;
  /**
   * A `blob:` URL over the cached bytes, minted on demand.
   *
   * For the case {@link CachedMedia.src} cannot serve: memory storage off the
   * web, where the bytes have no path and so no URL. Reach for it when
   * something needs *a URL* rather than the bytes - otherwise use `data()`,
   * which copies nothing.
   *
   * Nothing is allocated unless you call this. The result is memoised, so
   * calling it twice returns the same URL, and
   * {@link DownloadHandle.release} revokes it. If you are holding a bare
   * `CachedMedia` with no handle, revoke it yourself with
   * `URL.revokeObjectURL` - until you do, the bytes stay pinned in the heap.
   */
  objectUrl(): Promise<string>;
}

/**
 * Live state exposed by a DownloadHandle - same shape regardless of SW mode.
 *
 * `"cancelled"` means this caller withdrew: `handle.cancel()` was called, or the
 * `options.signal` passed to `get()` was aborted. It is reported immediately and
 * locally, without waiting to hear back about the download, because the download
 * may well continue - several `get()` calls for one key share one transfer, and
 * it only stops when the last of them lets go. So a cancelled handle says what
 * *this* caller asked for; `cache.on("downloadCancelled")` says what happened to
 * the download. It is distinct from `"idle"` (nothing was requested, or the
 * request resolved to nothing) and from `"error"` (the download failed, which
 * would have failed for everyone).
 */
export type HandleStatus =
  | "idle"
  | "downloading"
  | "cached"
  | "revalidating"
  | "revalidated"
  | "cancelled"
  | "error";

/** Snapshot of a handle's live state, passed to onChange listeners. */
export interface HandleState {
  /**
   * Usable URL - original URL when SW is active, `blob:` URL otherwise.
   * `null` until the handle resolves (without SW).
   *
   * Once the entry resolves, `src` carries a `#v=<version>` cache-bust
   * fragment so HTML image decode caches re-decode after SWR revalidation
   * (see {@link version}). Servers never see the fragment - HTTP strips it
   * client-side before the request, and the service worker handler also
   * normalises it off the lookup URL - so it's safe for `<img>`, `<video>`
   * and Range-request scenarios. The canonical un-stamped URL is on
   * `entry.src` for power-user direct binding.
   *
   * Always-on stamping mirrors React Native and Capacitor `useCachedMedia`,
   * where the stamp is the only way to bust `RCTImageLoader` /
   * `UIImageView` decode caches on revalidation. Added April 2026.
   *
   * Renamed from `uri` → `src` (April 2026) for cross-platform parity.
   */
  src: string | null;
  /**
   * Change-detecting version stamp derived from the resolved entry's metadata
   * (`etag` → `version` → `size:lastAccessedAt`). Flips on every meaningful
   * mutation - including SWR 304 refreshes that bump `lastAccessedAt` without
   * changing bytes - so consumers can use it as a `key` to force a remount,
   * a `deps` entry to re-run an effect, or to compose their own `#v=<stamp>`
   * URL fragments. `null` until the first resolution completes.
   *
   * Mirrors the `version` field exposed by the React Native, Capacitor, and
   * Flutter `useCachedMedia` hooks. Added April 2026.
   */
  version: string | null;
  status: HandleStatus;
  loading: boolean;
  error: Error | null;
  /**
   * Resolved cache entry (the value `cache.get()` resolves to). `null` while
   * loading, after an error, or when the request is cancelled.
   *
   * Renamed from `result` → `entry` (April 2026) to match the field name
   * exposed by the React Native, Capacitor, and Flutter `useCachedMedia`
   * surfaces. The type is {@link CachedMedia} - the same shape on every
   * platform.
   */
  entry: CachedMedia | null;
}

/** Callback for handle state changes. */
export type HandleChangeListener = (state: HandleState) => void;

/**
 * Tuning knobs for `handle.on(...)` to throttle high-frequency event streams
 * (the canonical case is `downloadProgress`). Rules are OR-combined: an
 * event is delivered when **any** rule advances. Terminal events
 * (`downloadCompleted` / `downloadFailed` / `downloadCancelled`) bypass
 * throttling so consumers never miss the final signal.
 *
 * Defaults: no throttling. Pass `{ everyMs: 100 }` for a UI progress bar,
 * `{ deltaPercent: 5 }` for a 5%-stepped reporter, or both for "smooth UI
 * with a guaranteed update on every 5% jump".
 */
export interface HandleSubscribeOptions {
  /**
   * Minimum gap (in ms) between deliveries. `0` (default) disables.
   * Independent from `deltaPercent` / `deltaBytes` - any rule firing
   * delivers the event. Named `everyMs` for cross-platform parity with the
   * native `SubscribeOptions`.
   */
  everyMs?: number;
  /**
   * Deliver when `percent` advances by at least this much (in percentage
   * points, 0–100). Only checked on `downloadProgress` events.
   */
  deltaPercent?: number;
  /**
   * Deliver when `bytesReceived` advances by at least this many bytes.
   * Useful when total size is unknown (`percent` is null).
   */
  deltaBytes?: number;
  /** Deliver the very first event for free. Default: `true`. */
  leading?: boolean;
  /**
   * Always deliver terminal events (completed / failed / cancelled) even
   * if their delta would otherwise be skipped. Default: `true`.
   */
  trailing?: boolean;
}

/**
 * A download handle returned by `cache.get()`.
 *
 * The handle is a Promise (thenable / awaitable) - `await handle` resolves
 * to a {@link CachedMedia} once the resource is ready, and REJECTS when the
 * strategy cannot produce one (network/HTTP failure with nothing servable
 * cached, `cache-only` miss → `CacheOnlyMissError`) - the
 * "response or throw" contract. Consumers that prefer state over
 * try/catch can read `handle.error` / `onChange` /
 * `on("downloadFailed")` instead - the handle attaches an internal catch,
 * so not awaiting it never produces unhandled-rejection warnings.
 * Alongside that, the
 * handle exposes live synchronous properties (`src`, `status`, `loading`,
 * `error`, `entry`) that update as the operation progresses, plus
 * imperative controls (`cancel()`, `setPriority()`) and event subscription
 * (`on()`, `once()`, `onChange()`). In SW mode `src` is set to the original
 * URL immediately so the SW can serve the resource without waiting for the
 * main-thread cache resolution; without SW `src` starts as `null` and
 * becomes a blob URL once the data is downloaded.
 */
export interface DownloadHandle extends Promise<CachedMedia> {
  cancel(): void;
  setPriority(priority: Priority): void;

  /**
   * Release resources owned by this handle. In non-SW web mode the handle
   * materialises cached bytes into a blob URL (`src`); that URL pins the
   * full payload in the browser's blob store until revoked. `release()`
   * revokes every blob URL the handle created so the bytes can be freed.
   *
   * - Idempotent - safe to call more than once.
   * - No-op when `src` is not a blob URL (SW mode, file paths, cache keys,
   *   React Native), so it is safe to call unconditionally on any platform.
   * - Blob URLs created *after* release (late resolution, in-flight SWR
   *   revalidation) are revoked immediately.
   * - Does **not** cancel an in-flight download - pair with `cancel()` for
   *   full teardown (the framework bindings do both on unmount).
   *
   * Call it when the consuming element is done with `src` (e.g. component
   * unmount). Do not call while a `<video>` element is still attached to a
   * blob `src` - revocation can break subsequent seeks. After release,
   * `src` must not be assigned to new elements; re-issue `cache.get()`
   * instead. The framework hooks (React/Preact/Vue/Solid/Svelte/Angular)
   * call this automatically on unmount/unsubscribe.
   */
  release(): void;

  /**
   * Immediately usable URL. With SW: original URL. Without SW: null, then
   * blob URL. After resolution, carries a `#v=<version>` cache-bust fragment
   * so `<img>` decode caches re-decode on SWR revalidation. See
   * {@link HandleState.src} for the full contract.
   *
   * Renamed from `uri` → `src` (April 2026) for cross-platform parity.
   */
  readonly src: string | null;
  /**
   * Change-detecting version stamp derived from the resolved entry metadata.
   * `null` until the handle resolves. See {@link HandleState.version}.
   */
  readonly version: string | null;
  /** Current operation status. */
  readonly status: HandleStatus;
  /** True while the cache operation is in progress. */
  readonly loading: boolean;
  /** Error if the operation failed. */
  readonly error: Error | null;
  /**
   * Resolved cache entry (available after resolution). The type is
   * {@link CachedMedia} - same shape on every platform.
   *
   * Renamed from `result` → `entry` (April 2026) to match the field name
   * exposed by the React Native, Capacitor, and Flutter `useCachedMedia`
   * surfaces.
   */
  readonly entry: CachedMedia | null;

  /**
   * Cache key for this resource. The same key reported by `entry.key` once
   * resolved, available synchronously from the moment the handle is
   * created. Use it to filter cache-level events, key React lists, or
   * register additional listeners on `cache.events.onForKey(...)`.
   */
  readonly key: string;

  /** Subscribe to state changes. Returns an unsubscribe function. */
  onChange(listener: HandleChangeListener): () => void;

  /**
   * Subscribe to a cache event scoped to **this handle's key**. Backed by
   * the emitter's per-key index - emit fan-out is O(1), no key
   * comparison runs on the hot path. Listeners are auto-disposed when the
   * handle settles (after terminal events fire); use `cache.on(...)` for
   * long-lived observation that outlives a single request.
   *
   * Pass `opts` to throttle progress updates - see {@link HandleSubscribeOptions}.
   *
   * @example
   * ```ts
   * const handle = cache.get(url);
   * const off = handle.on("downloadProgress", (e) => setPercent(e.percent), {
   *   everyMs: 100,       // smooth ~10 fps update
   *   deltaPercent: 5,   // also fire on every 5% jump
   * });
   * await handle;
   * off();
   * ```
   */
  on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>,
    opts?: HandleSubscribeOptions,
  ): () => void;

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type **for this handle's key**, or rejects on
   * timeout / abort signal.
   */
  once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;

  /**
   * Bind the handle's URI to a target object property.
   * Sets `target[attribute]` immediately and auto-updates on every state change.
   * Works with any element (`<img>`, `<video>`, `<audio>`, `<a>`, `<link>`) or plain object.
   * @param attribute - Property name to set. Defaults to `"src"`.
   * @returns An unbind function that stops updates.
   */
  bind(target: Record<string, any>, attribute?: string): () => void;
}

/**
 * Handle returned by {@link MediaCache.stream} - the unified streaming verb.
 *
 * `cache.stream()` registers a range manifest for the key, warms the head into
 * the cache (prefetch-only - it does **not** pull the whole file), and returns
 * this handle. What you do with it picks the playback path:
 *
 * - **SW pull** (a Service Worker controls the page): bind `handle.src` to a
 *   plain `<video src>`; the SW serves `Range` requests from the cache,
 *   filling misses from the network.
 * - **MSE feed** (no SW): call `handle.attach(videoEl)` to feed a MediaSource
 *   from the same cache.
 *
 * `handle.serviceWorker` tells you which path is active so you can branch.
 *
 * **Prefetch-only contract:** on its own the handle warms the head and stops.
 * The full fetch begins only on `attach()`/play (MSE) or the first `Range:`
 * request (SW). Call `cancel()` to drop an unwatched warm (e.g. scroll-away).
 */
export interface StreamHandle {
  /** Cache key for this resource. */
  readonly key: string;
  /**
   * URL to bind to a plain `<video src>` on the SW pull path; the controlling
   * Service Worker intercepts and serves it. Usually the stream URL, but:
   * - with a custom `cacheKey`, the URL plus a `?__mck=<key>` tag so the SW
   *   routes by cache key rather than by URL;
   * - for a URL-less (signed) stream, a synthetic same-origin
   *   `/__mc-stream?__mck=<key>` - the real (volatile) signed URL never appears
   *   in the DOM.
   */
  readonly src: string;
  /**
   * True when a Service Worker controls the page (SW pull path). When false,
   * use {@link attach} to feed MSE.
   */
  readonly serviceWorker: boolean;
  /**
   * How this video's bytes are actually being laid out, after the requested
   * shape has been reconciled with what the adapter can do. May differ from
   * what was asked for: a `"whole"` video is stored in chunks on adapters
   * without random-access `writeAt()` (IndexedDB, Cache API, Memory), because
   * they cannot hold one growable file at all. Only OPFS keeps it whole.
   */
  readonly videoStorageMode: VideoShape;
  /** Total file size once discovered (`null` until probed). */
  readonly totalSize: number | null;
  /** The underlying RangeStore-backed warm/streaming session. */
  readonly session: import("./video/streaming-cache.js").StreamingSession;
  /**
   * Resolves once the stream is **registered and serveable**: the head has been
   * probed, so the range manifest exists and `totalSize`/`contentType` are
   * known. This is the point at which it is safe to bind `handle.src` to a
   * `<video src>` (SW pull) or call {@link attach} (MSE) - the SW will find a
   * manifest and serve-and-fill from byte 0.
   *
   * It does **not** wait for the prefetch window to finish downloading; that
   * runs in the background. Await {@link prefetched} if you specifically need
   * the warmed bytes on disk.
   */
  readonly ready: Promise<void>;
  /**
   * Resolves when the optional head-warm prefetch (`prefetchSeconds` /
   * `prefetchBytes`) has finished filling ahead. Runs in the background after
   * {@link ready}; you don't need to await it before starting playback. When no
   * prefetch window was requested this settles together with {@link ready}.
   */
  readonly prefetched: Promise<void>;
  /** Cached byte ranges for this resource. */
  getBufferedRanges(): Promise<ByteRange[]>;
  /**
   * Subscribe to streaming + playback events. Returns an unsubscribe function.
   * This is the single event surface - a superset of the old `MsePlayer.on`.
   *
   * - `cacheProgress` fires during the head warm/prefetch and, after
   *   {@link attach}, throughout MSE playback.
   * - `complete` / `error` fire from the MSE session once attached.
   * - `timeupdate` / `playing` / `pause` / `ended` mirror the bound element's
   *   DOM events (both the MSE and SW/native paths) - emitted only after
   *   {@link attach}.
   * - `seekStart` / `seekComplete` fire from the MSE feed during seeks.
   *
   * **SW pull path:** serve-and-fill happens inside the Service Worker, so the
   * page-side handle only pushes `cacheProgress` for the warm/prefetch (poll
   * {@link getBufferedRanges} to observe ongoing SW fills) - but the playback
   * events still fire because they come from the bound `<video>` element.
   */
  on<K extends keyof StreamEventMap>(
    type: K,
    listener: (event: StreamEventMap[K]) => void,
    opts?: StreamSubscribeOptions,
  ): () => void;
  /**
   * Feed an MSE MediaSource into `video` from the same cache (non-SW path).
   * Lazily loads the MSE video session so the core stays DOM-free, aborts the
   * head-warm session first so the two don't double-fetch, attaches to `video`
   * and starts caching. Returns the {@link import("./video/mse-session.js").VideoSession}.
   *
   * Requires `mimeType` in the stream options (MSE needs the codec). Without
   * it, falls back to native `video.src = url` and returns `null` - note the
   * cache is then bypassed unless a Service Worker is serving the URL.
   */
  attach(
    video: HTMLVideoElement,
  ): Promise<import("./video/mse-session.js").VideoSession | null>;
  /**
   * Start/resume playback of the bound element. Works on **both** paths: under
   * MSE it waits for `canplay` and resumes the feed; under SW/native it just
   * plays the element. No-op until {@link attach} has bound a `<video>`.
   */
  play(): Promise<void>;
  /** Pause the bound element (and the MSE download loop). */
  pause(): void;
  /** Seek the bound element to `timeMs` (drives MSE re-feed when applicable). */
  seek(timeMs: number): void;
  /** Whether the bound element is currently playing. */
  readonly playing: boolean;
  /** Current playhead position in seconds. */
  readonly currentTime: number;
  /** Media duration in seconds (0 until known). */
  readonly duration: number;
  /**
   * Tear down the handle: abort in-flight fetches/head-warm, destroy the
   * attached MSE {@link VideoSession} (if any), and detach/reset the bound
   * `<video>` element. Safe to call whether or not {@link attach} ran.
   * Alias: {@link abort}.
   */
  cancel(): void;
  /** Tear down the handle. Alias of {@link cancel}. */
  abort(): void;
}

/**
 * Byte range descriptor for range caching - the coverage form, as reported by
 * the RangeStore, `getBufferedRanges()` and progress events.
 *
 * Same field names as {@link ByteRangeRequest} deliberately: a window you ask
 * for and a window you are told you have are the same two numbers, and naming
 * them differently only ever created conversions to get wrong. `toBytes` is
 * exclusive here too.
 */
export interface ByteRange {
  fromBytes: number;
  toBytes: number;
}

/**
 * Options for {@link StreamHandle.on}. Currently only `cacheProgress` honours
 * these - mirrors the native `includeRanges` opt-in.
 */
export interface StreamSubscribeOptions {
  /**
   * For `cacheProgress`: include the full merged `ranges` array in each event
   * payload (used to draw a buffer bar). Default `true` on web (ranges are an
   * in-memory walk); pass `false` for stats-only consumers that read
   * `cachedBytes` / `percent` and don't want the per-event array. On the native
   * bindings the default is `false` because ranges cross a bridge - pass `true`
   * there to receive them.
   */
  includeRanges?: boolean;
  /**
   * Subscription-driven producer cadence for `cacheProgress` (design §10).
   * Minimum milliseconds between deliveries to *this* listener; also retunes the
   * source producer (warm head-fill + attached MSE cache loop) down to the
   * finest `everyMs` across all live `cacheProgress` observers of this handle,
   * so a coarse subscriber (e.g. a 500 ms buffer bar) stops the producer from
   * walking buffered ranges 10× a second. `0` / omitted = unthrottled (the
   * historical default: emit on every head-fill write / cache-loop tick). Finer
   * than the cache-loop tick is bounded by the tick - the producer cannot emit
   * faster than it fetches. Mirrors `everyMs` on `DownloadHandle.on` for
   * `downloadProgress`.
   */
  everyMs?: number;
}

/** `cacheProgress` event from {@link StreamHandle.on}. */
export interface StreamCacheProgressEvent {
  type: "cacheProgress";
  /** Bytes cached so far across all ranges. */
  cachedBytes: number;
  /** Total file size (0 until probed). */
  totalSize: number;
  /** Cached percentage (0–100). */
  percent: number;
  /** Current cached byte ranges. */
  ranges: ByteRange[];
}

/** `complete` event from {@link StreamHandle.on} - whole file cached. */
export interface StreamCompleteEvent {
  type: "complete";
  totalSize: number;
}

/** `error` event from {@link StreamHandle.on}. */
export interface StreamErrorEvent {
  type: "error";
  error: Error;
  /** Where the failure occurred. */
  phase: "cache" | "mse" | "feed";
}

/**
 * Playback (transport) event from {@link StreamHandle.on}. These mirror the
 * bound `<video>` element's own `timeupdate` / `playing` / `pause` / `ended`
 * events, surfaced through the handle so callers don't have to wire the DOM
 * element themselves. Emitted only after {@link StreamHandle.attach}.
 */
export interface StreamPlaybackEvent {
  type: "timeupdate" | "playing" | "pause" | "ended";
  /** Current playhead position in seconds. */
  currentTime: number;
  /** Media duration in seconds (0 until known). */
  duration: number;
  /** Whether the element is currently playing. */
  isPlaying: boolean;
}

/**
 * Seek lifecycle event from {@link StreamHandle.on}. Emitted on the MSE path
 * as the feed re-seeks; `timeMs` is the seek target in milliseconds.
 */
export interface StreamSeekEvent {
  type: "seekStart" | "seekComplete";
  timeMs: number;
}

/**
 * MSE-feed lifecycle phase transition from {@link StreamHandle.on}. Emitted
 * only after {@link StreamHandle.attach} (the MSE feed path); the SW pull path
 * has no feed phases. Mirrors the underlying `VideoSession` phase machine.
 */
export interface StreamPhaseChangeEvent {
  type: "phaseChange";
  from: import("./video/mse-session.js").VideoSessionPhase;
  to: import("./video/mse-session.js").VideoSessionPhase;
}

/**
 * Fires once the fast-start head warm (`prefetchBytes`/`prefetchSeconds`) has
 * enough buffered to begin playback, from {@link StreamHandle.on}. MSE feed
 * path only (post-`attach`).
 */
export interface StreamPrefetchReadyEvent {
  type: "prefetchReady";
  cachedBytes: number;
  totalSize: number;
}

/** Event payloads observable via {@link StreamHandle.on}. */
export interface StreamEventMap {
  cacheProgress: StreamCacheProgressEvent;
  complete: StreamCompleteEvent;
  error: StreamErrorEvent;
  /** Fires on every `timeupdate` of the bound element (post-`attach`). */
  timeupdate: StreamPlaybackEvent;
  /** Fires when the bound element starts/resumes playing. */
  playing: StreamPlaybackEvent;
  /** Fires when the bound element pauses. */
  pause: StreamPlaybackEvent;
  /** Fires when the bound element reaches the end. */
  ended: StreamPlaybackEvent;
  /** Fires when an MSE seek begins. */
  seekStart: StreamSeekEvent;
  /** Fires when an MSE seek settles. */
  seekComplete: StreamSeekEvent;
  /** Fires on each MSE-feed phase transition (post-`attach`). */
  phaseChange: StreamPhaseChangeEvent;
  /** Fires when the fast-start prefetch is playable (post-`attach`). */
  prefetchReady: StreamPrefetchReadyEvent;
}

/**
 * Plugin lifecycle hooks - the **blocking / transforming / deciding** surface.
 *
 * All hooks are awaited; the cache waits for the plugin before continuing.
 * Use this surface to **transform** bytes (encrypt/decrypt/compress/sign),
 * **transform** keys (namespace/version), **decide** (block eviction), or
 * **recover** (fallback on handler error). The hook set is deliberately
 * small - 6 hooks - because each hook costs a promise tick on every
 * matching request.
 *
 * Observational signals (progress, completion, eviction notice, cache-hit,
 * error occurred, …) are NOT plugin hooks - they're delivered via the async
 * event system: `cache.events.on("downloadProgress", handler)`. Use events
 * for analytics / logging / metrics - they don't block the cache.
 *
 * Hook set (in request lifecycle order):
 *
 * 1. `requestWillStart` - fires once per `cache.get()` before lookup.
 * 2. `cacheKeyWillResolve` - transforms the cache key.
 * 3. `cacheWillRead` - transforms bytes on cache-hit read (decrypt / verify).
 * 4. `cacheWillWrite` - transforms bytes before caching (encrypt / sign).
 * 5. `cacheWillEvict` - veto an eviction candidate.
 * 6. `handlerDidError` - recover from a thrown error by returning a result.
 */
export interface MediaCachePlugin {
  name: string;
  requestWillStart?(context: PluginContext): Promise<void> | void;
  cacheKeyWillResolve?(
    context: PluginContext,
    key: string
  ): Promise<string> | string;
  cacheWillRead?(
    context: PluginContext,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> | ArrayBuffer;
  cacheWillWrite?(
    context: PluginContext,
    data: ArrayBuffer
  ): Promise<ArrayBuffer> | ArrayBuffer;
  cacheWillEvict?(
    context: PluginContext,
    key: string
  ): Promise<boolean> | boolean;
  handlerDidError?(
    context: PluginContext,
    error: Error
  ): Promise<CachedMedia | null> | CachedMedia | null;
}

/** Context object provided to plugin hooks. */
export interface PluginContext {
  url: string;
  key: string;
  options: CacheRequestOptions;
  metadata: CacheEntry | null;
}

/** Cache event types - the signals emitted by the cache. */
export type CacheEventType =
  | "mediaRequested"
  | "downloadStarted"
  | "downloadProgress"
  | "downloadCompleted"
  | "downloadFailed"
  | "downloadCancelled"
  | "cacheHit"
  | "cacheMiss"
  | "cacheStored"
  | "cacheEvicted"
  | "cacheExpired"
  | "cacheInvalidated"
  | "cacheCleared"
  | "cacheSyncOrphaned"
  | "cacheSyncCompleted"
  | "entryRevalidated"
  // Negative cache (off by default, so these are silent unless it is enabled).
  // `fetchSuppressed` is the chatty one - it fires once per request answered
  // from a failure record, which in the pathology it exists for is as often as
  // the render loop.
  | "fetchSuppressed"
  | "failureRemembered"
  | "failureCleared"
  | "error";
// Deliberately absent: `cacheProgress`. Streamed progress is a StreamHandle
// event (`StreamEventMap`), reached via `cache.stream(...).on("cacheProgress")`
// - not a bus event on web. The bus carries the coarse per-item lifecycle, and
// a per-write progress tick on it floods every consumer.
//
// It was briefly added here for symmetry with the native `EventType::
// CacheProgress` (17), which backfired: the cadence gate in `video/stream.ts`
// is fed by handle subscriptions, so a bus-only subscriber got no throttling at
// all - one buffered-range walk per range write. Native can afford the bus
// route because its gate and coalescing live in the C++ core; the web core
// throttles per handle subscription instead, so that is where it belongs.
//
// `cacheProgressIntervalMs` / `cacheProgressMinBytes` still apply - they tune
// the stream session's producer cadence, which is what they always meant.

/** Base event shape. */
export interface CacheEvent {
  type: CacheEventType;
  timestamp: number;
  key: string;
  url?: string;
}

/** Download progress event emitted by the cache. */
export interface CacheDownloadProgressEvent extends CacheEvent {
  type: "downloadProgress";
  bytesReceived: number;
  totalBytes: number | null;
  percent: number | null;
}

/** Cache hit event. */
export interface CacheHitEvent extends CacheEvent {
  type: "cacheHit";
  size: number;
  latencyMs: number;
}

/** Cache miss event. */
export interface CacheMissEvent extends CacheEvent {
  type: "cacheMiss";
  /**
   * Bytes already cached at request time, on a miss that still had *some* of
   * the resource - a streaming session opening on a partly-watched video.
   *
   * A miss because the network was needed, but these bytes will be served
   * locally, so metrics credits them to `totalBytesServedFromCache` without
   * counting a hit. Omitted (and treated as `0`) for an ordinary whole-file
   * miss, where nothing was there.
   */
  bytesFromCache?: number;
}

/** Download completed event - carries size + latency for metrics. */
export interface CacheDownloadCompletedEvent extends CacheEvent {
  type: "downloadCompleted";
  size: number;
  latencyMs: number;
}

/**
 * Download failed event.
 *
 * Emitted **per attempt** by design - a subscriber counting these is counting
 * attempts, which is what the retry lanes want to expose. `terminal` marks the
 * one emission per request that means "this has given up", and is what metrics
 * and the negative cache count instead.
 */
export interface CacheDownloadFailedEvent extends CacheEvent {
  type: "downloadFailed";
  /** Set only on the final emission for a request. Absent on retry attempts. */
  terminal?: boolean;
  /** HTTP status where there was one; `0`/absent for a transport failure. */
  status?: number;
}

/**
 * A request was answered from a {@link FailureRecord} instead of the network.
 *
 * Everything here describes the *remembered* failure rather than a new one -
 * no request was made. The record's `reason` is not repeated on the event on
 * web (read it from {@link MediaCache.getFailure}); the native SDKs carry it,
 * since their flat event struct already has the field.
 */
export interface CacheFetchSuppressedEvent extends CacheEvent {
  type: "fetchSuppressed";
  /**
   * The remembered failure's HTTP status, 0 for a transport failure.
   *
   * Named for the event vocabulary, not the record's: a `FailureRecord` calls
   * this `status` and `consecutive` on all six facades, but the native event is
   * one flat struct serving every event type, where a bare `status` would say
   * nothing about which. The split runs by type rather than by platform -
   * every event everywhere uses these names, every record everywhere uses the
   * short ones.
   */
  httpStatus: number;
  /** Wall-clock ms until which requests will be suppressed. */
  suppressUntil: number;
  consecutiveFailures: number;
}

/** A failure record was created, or its window extended after another failure. */
export interface CacheFailureRememberedEvent extends CacheEvent {
  type: "failureRemembered";
  httpStatus: number;
  /**
   * Wall-clock ms until which requests will be suppressed. 0 while the failure
   * is still only counting towards its status's `after` threshold.
   */
  suppressUntil: number;
  consecutiveFailures: number;
}

/** A probe succeeded and the failure record is gone. */
export interface CacheFailureClearedEvent extends CacheEvent {
  type: "failureCleared";
  /**
   * How many requests the record answered before the asset recovered. The one
   * field with no native counterpart: the C++ event struct has no slot for it,
   * so it is readable there only off the record, before it is cleared.
   */
  suppressedHits: number;
}

/** Cache eviction event. */
export interface CacheEvictedEvent extends CacheEvent {
  type: "cacheEvicted";
  /** Built-in reasons: "lru", "lfu", "decay", "ttl", "size", "manual". Custom policies use their `type` string. */
  reason: string;
  freedBytes: number;
}

/** Invalidation event. */
export interface CacheInvalidatedEvent extends CacheEvent {
  type: "cacheInvalidated";
  mode: InvalidationMode;
  pattern?: string | RegExp;
  tags?: string[];
}

/** Event listener callback. */
export type CacheEventListener<T extends CacheEvent = CacheEvent> = (
  event: T
) => void;

/** Queue state for inspection. */
export interface QueueState {
  active: number;
  queued: number;
  byPriority: Record<Priority, number>;
}

/** Cache statistics. */
export interface CacheStats {
  totalFiles: number;
  totalSizeBytes: number;
  maxSizeBytes: number | null;
}

/** Metrics snapshot. */
export interface CacheMetrics {
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  hitRate: number;
  totalBytesDownloaded: number;
  totalBytesServedFromCache: number;
  bandwidthSaved: number;
  bandwidthSavedPercent: number;
  avgCacheLatencyMs: number;
  avgNetworkLatencyMs: number;
  totalErrors: number;
  totalRetries: number;
  /**
   * Requests that gave up. Counts *terminal* failures only - a request that
   * failed twice and succeeded on the third retry counts zero, though it
   * emitted two `downloadFailed` events on the way.
   */
  failedDownloads: number;
  activeDownloads: number;
  queuedDownloads: number;
  completedDownloads: number;
  /**
   * Requests answered from a {@link FailureRecord} rather than the network -
   * i.e. origin requests the negative cache prevented. Always 0 while
   * `negativeCache` is disabled.
   */
  suppressedRequests: number;
  /** Failure records currently held. */
  activeFailures: number;
}

/**
 * The public interface of MediaCache - the contract the cache keeps with the world.
 */
export interface MediaCache {
  /**
   * Fetch a resource, returning it from cache or network based on strategy.
   *
   * Overload 1: URL + optional options (classic). The URL is fetched; the
   *   cache key is derived from it unless `options.cacheKey` overrides it.
   * Overload 2: Options-only, key-addressed - requires `cacheKey`. No URL is
   *   passed; the fetch URL is minted by `resolveSignedUrl` (per-call, or the
   *   cache-level `MediaCacheConfig.resolveSignedUrl`). Throws at call time if
   *   no resolver is available on either level.
   *
   * Note: when a resolver is active, passing BOTH a URL and `options.cacheKey`
   * is redundant - the URL is ignored (the resolver mints it from the key).
   * Prefer the options-only overload for key-addressed requests.
   */
  get(url: string, options?: CacheRequestOptions): DownloadHandle;
  get(options: CacheRequestOptions & { cacheKey: string }): DownloadHandle;

  /**
   * Store data directly into the cache with full metadata/eviction tracking.
   * Use for pre-fetched blobs (DASH/Shaka segments, etc.) that bypass `get()`.
   *
   * `data` accepts three shapes (see {@link PutData}):
   *   - `ArrayBuffer` / `Uint8Array` - raw bytes.
   *   - `string` - base64-encoded bytes (plain strings are NOT treated as
   *     filesystem paths to avoid the "is this base64 or a path?" ambiguity).
   *   - `{ path, move? }` - adopt an existing on-disk file; Node only.
   *     Throws on web / service-worker (no filesystem).
   *
   * `url` may be `null` for "URL-less" puts where the blob has no canonical
   * source. In that case `options.cacheKey` is REQUIRED - the call throws
   * synchronously otherwise. URL-less entries with no usable URL at refetch
   * time emit `cacheMiss` and never trigger a network request; pass
   * `options.strategy: "cache-only"` if you want strict "never even try"
   * semantics across all later get() shapes.
   *
   * `options` is the same `CacheRequestOptions` accepted by `get()`. The
   * persistable subset (`strategy`, `priority`, `headers`, `credentials`,
   * `retry`, `ignoreServerHeaders`, `cacheKey`, `includeQueryString`,
   * `naming`, `filename`, `tags`, `pinned`, `version`, `ttl`) is stored on
   * the entry as request defaults and replayed on every later refetch via
   * the 3-tier resolver (call > entry > cache config). Fetch-time-only
   * fields (`method`, `body`, `resolveSignedUrl`) are silently
   * ignored at put-time. Note: `resolveSignedUrl` is a function reference
   * and never persists - set it once on `MediaCacheConfig.resolveSignedUrl`
   * for refetches that need fresh signed URLs to survive app restarts.
   *
   * Returns the resolved cache key.
   */
  put(
    url: string | null,
    data: PutData,
    options?: CacheRequestOptions
  ): Promise<string>;
  /**
   * Warm the cache with one or more URLs, low priority, fire-and-forget.
   *
   * Each URL is fetched exactly like {@link MediaCache.get} (cache-first by
   * default → **idempotent**: a no-op for already-fresh entries) at
   * `priority: "low"` unless overridden. Resolves when the batch has been
   * *enqueued*, never rejects per URL (internally `Promise.allSettled`), and
   * always returns `void`.
   *
   * Three call forms (all lower to one per-URL list):
   * - `prefetch(url, options?)` - a single URL; `options` are that URL's options
   *   (a per-URL `cacheKey` is allowed here).
   * - `prefetch(urls, sharedOptions?)` - a `string[]`; `sharedOptions` apply to
   *   every URL. **`cacheKey` on `sharedOptions` is ignored** (with a dev-mode
   *   warning) - it can't be shared across URLs without colliding.
   * - `prefetch(items, sharedOptions?)` - a {@link PrefetchItem}[]; each item's
   *   `options` override `sharedOptions` (item wins per field; `tags` are
   *   unioned). The only form that can set a per-URL `cacheKey`.
   *
   * Note: passing an HLS/DASH **manifest** URL here caches only the manifest
   * *text* (it's a plain `get()`), not the media - use `stream()` to warm video.
   */
  prefetch(url: string, options?: CacheRequestOptions): Promise<void>;
  prefetch(urls: string[], sharedOptions?: CacheRequestOptions): Promise<void>;
  prefetch(
    items: PrefetchItem[],
    sharedOptions?: CacheRequestOptions
  ): Promise<void>;
  /**
   * Stream a video - the unified streaming verb. Registers a range manifest
   * for the key, warms the head (probe + moov/init + the requested
   * prefetch window) into the cache, and returns a {@link StreamHandle}.
   *
   * SW-vs-MSE is just what you do with the handle: bind `handle.src` to a
   * plain `<video src>` when a Service Worker controls the page (it serves
   * `Range` requests from the cache), or call `handle.attach(videoEl)` to feed
   * MSE without one. `handle.serviceWorker` reports which path is active.
   *
   * Unlike `get`/`prefetch` (blob caching - whole file → one entry), `stream`
   * is range-aware and **prefetch-only on its own**: it warms the head and
   * stops. The full fetch starts on `attach()`/play or the first `Range:`
   * request. Use it for feeds - warm many heads cheaply, `cancel()` the ones
   * the user scrolls past.
   *
   * Two call shapes, mirroring {@link MediaCache.get}:
   * - **Overload 1 - regular video:** `stream(url, options?)`. The cache key
   *   derives from the URL (or `options.cacheKey`).
   * - **Overload 2 - URL-less (signed) video:** `stream({ cacheKey,
   *   resolveSignedUrl })`. No stable URL is needed - the real (signed) fetch
   *   URL is resolved on demand and never enters the DOM; `handle.src` is a
   *   synthetic, key-bearing, same-origin URL the controlling Service Worker
   *   routes by cache key. `resolveSignedUrl` may instead come from
   *   `MediaCacheConfig.resolveSignedUrl`.
   */
  stream(url: string, options?: StreamOptions): StreamHandle;
  stream(
    options: StreamOptions & {
      cacheKey: string;
      resolveSignedUrl?: SignedUrlResolver;
    },
  ): StreamHandle;
  /**
   * Open a composite cache entry - one parent key whose bytes are addressed by
   * **offset** (Layer 1: `writeChunk`/`readChunk`/`ranges`/`evictChunk`) and,
   * via `.members()`, by **id** (Layer 2). The general "one entry, many parts"
   * primitive underpinning HLS/DASH (segments as members) and byte-range `get`.
   * Built on the existing RangeStore, so any `StorageAdapter` works (only the
   * physical mode availability differs).
   *
   * `options` is the flat {@link CompositeOptions} (base request options +
   * composite knobs) - in this context the streaming knobs are first-class, so
   * no nesting. `get(manifestUrl, { composite })` is sugar that forwards here.
   */
  composite(parentKey: string, options?: CompositeOptions): CompositeEntry;
  /**
   * Warm a video head into the cache and release the session - the canonical
   * everyday video-prefetch verb (the video counterpart of {@link prefetch},
   * and the same verb name on every native/hybrid SDK). Registers a first-class
   * cache entry, warms `[0 … prefetchBytes/prefetchSeconds]` (or a cheap head
   * probe when neither is set), then tears the session down. A later
   * {@link stream} for the same key resumes from the warmed head instantly.
   *
   * On web this is `stream(url, options)` **without** `attach()`. Fire-and-forget:
   * resolves once the head is warmed (or immediately on failure) and **never
   * rejects** per URL - same contract as {@link prefetch}. Routes adaptive
   * (`.m3u8` / `.mpd`) URLs through the adaptive warm (`bitrate` picks the
   * rendition, `prefetchSeconds` the window); progressive URLs warm bytes.
   */
  prefetchStream(url: string, options?: StreamOptions): Promise<void>;
  /**
   * Warm an explicit `[fromSeconds, toSeconds)` window of an adaptive (HLS/DASH) video
   * into one composite entry - the advanced sibling of {@link prefetchStream}.
   * Parses the manifest, selects the `bitrate` rendition, and warms init/map +
   * the covering segments (+ HLS AES keys). Omit `fromSeconds`/`toSeconds` to warm the
   * whole video. The member store is implicit (the composite entry owns it).
   *
   * Canonical sugar over `get(url, { composite: { bitrate }, range: { fromSeconds,
   * toSeconds } })`, which stays valid as the low-level primitive. Tolerant: a
   * single unreachable segment is tallied in `membersFailed`, not thrown.
   */
  warmVideoSection(
    url: string,
    options?: WarmVideoSectionOptions,
  ): Promise<WarmVideoSectionResult>;
  invalidate(url: string, options?: { mode?: InvalidationMode }): Promise<void>;
  invalidateByPattern(pattern: string | RegExp): Promise<void>;
  /** Invalidate all entries matching a tag. Returns the number of entries invalidated. */
  invalidateByTag(tag: string): Promise<number>;
  delete(key: string): Promise<void>;
  deleteMany(keys: string[]): Promise<void>;
  pin(key: string): Promise<void>;
  unpin(key: string): Promise<void>;
  /**
   * Change what eviction reclaims for an existing video entry.
   *
   * Returns false when the entry is missing, or when `"chunk"` is asked for on
   * an entry whose bytes are stored whole - the storage shape is settled at
   * the first write, so accepting that would leave an entry that advertises
   * chunk-level reclaim while every chunk eviction frees nothing.
   */
  setVideoEvictionMode(key: string, mode: VideoShape): Promise<boolean>;
  /**
   * Flush coalesced index changes to the backing store now - the explicit
   * lifecycle durability point. Web also flushes automatically on
   * pagehide/hidden when `indexPersistence.flushOnHidden` is on.
   */
  flushIndex(): Promise<void>;
  clear(): Promise<void>;
  list(): Promise<CacheEntry[]>;
  /** Returns chunk detail entries for a specific video. */
  listChunks(key: string): Promise<CacheEntry[]>;
  stats(): Promise<CacheStats>;
  getMetrics(): CacheMetrics;
  /**
   * Zero the accumulated counters, so a subsequent {@link getMetrics} describes
   * only what happened after this call.
   *
   * The live gauges (`activeDownloads`, `queuedDownloads`, `activeFailures`)
   * are unaffected: they are read from the queue and the index rather than
   * counted, and a reset that reported an in-flight download as absent would
   * be a lie rather than a fresh start.
   */
  resetMetrics(): void;
  getQueueState(): QueueState;
  /**
   * Is there an entry for this URL or cache key? Accepts either - the argument
   * is tried as a key first, then resolved as a URL.
   *
   * Existence only: an expired entry answers `true`, and so does a video with
   * a single byte range cached. For "can I play this offline?" inspect the
   * entry's coverage instead.
   */
  has(urlOrKey: string): Promise<boolean>;
  /**
   * The entry for a cache key, or `null`.
   *
   * Async purely so it can initialize the cache for you - the lookup itself is
   * an in-memory map read, and {@link MediaCache.getEntrySync} is the same
   * answer without the `await` if you already know initialization has
   * happened. This is the name the framework bindings expose, so prefer it
   * unless you are somewhere synchronous.
   *
   * Takes a key, not a URL - {@link MediaCache.getMetadataSync} is the
   * URL-shaped question, and {@link MediaCache.has} accepts either.
   */
  getEntry(key: string): Promise<CacheEntry | null>;
  /**
   * Which byte ranges of a streamed entry are cached, in order.
   *
   * A **one-shot** query, read from the entry's range manifest, so it answers
   * for an entry nobody is playing: after a `prefetchStream()`, before
   * playback starts, or on a later page load. The native SDKs expose the same
   * thing by key (`bufferedRanges(key)`), and their `StreamHandle` accessor is
   * built on it.
   *
   * **Not the way to drive a buffer bar.** Do not poll this. The
   * `cacheProgress` event already carries the merged `ranges` as bytes land -
   * per-key, coalesced (~100ms, tunable with `everyMs`), and gated so the
   * array is not even built unless a subscriber asked for it via
   * `includeRanges`. Subscribe instead:
   * `handle.on("cacheProgress", cb, { includeRanges: true })`, or
   * `<StreamingVideo onCacheProgress>`, and feed `e.ranges` to
   * `mapBytesToTimeline()`. That path costs nothing per frame and needs no
   * round-trip.
   *
   * `[]` for a key with no coverage, which covers both "never streamed" and
   * "stored whole" - a single-blob entry records no ranges. Pair it with
   * {@link MediaCache.getEntry} if you need to tell those apart.
   */
  getBufferedRanges(key: string): Promise<ByteRange[]>;
  /**
   * Subscribe to a cache-level event. Pass `opts` to throttle high-frequency
   * streams (`downloadProgress` / `cacheProgress`) at the cache level - same
   * {@link HandleSubscribeOptions} semantics as `handle.on(...)`.
   */
  on<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    listener: CacheEventListener<T>,
    opts?: HandleSubscribeOptions,
  ): () => void;
  /**
   * Promise-based companion to `on()` - resolves with the next matching event.
   * Supports optional `timeoutMs` and `AbortSignal` for cancellation.
   */
  once<T extends CacheEvent = CacheEvent>(
    type: CacheEventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T>;
  /**
   * Reset the idle-eviction budget back to full. Call this on app-level
   * activity events (foreground, user interaction, tab focus, etc.) when
   * no cache I/O happens yet, so the idle sweep doesn't evict entries that
   * are still in use. `get()` and `put()` already call this internally.
   */
  markActive(): void;
  /**
   * Reclaim on demand down to `ProactiveSweepConfig.targetPercent` of the
   * cache budget (default 50%), returning the number of entries evicted. Runs
   * regardless of `ProactiveSweepConfig.enabled` - that flag only gates the
   * automatic background sweep timer, not this manual call. Resources with an
   * in-flight download or an actively-streamed key are never evicted.
   */
  runProactiveSweep(): Promise<number>;
  /**
   * Tear down the cache: stop timers, drop listeners, and flush the index.
   *
   * Detachment is synchronous - nothing fires after this returns - but the
   * final writes are not. **Await the returned promise when the next thing you
   * do touches the same storage**, such as deleting the cache directory;
   * otherwise that deletion races the last flush. Fire-and-forget remains
   * valid, and the promise never rejects (a failed flush is logged).
   */
  destroy(): Promise<void>;

  /**
   * Synchronous cache-read-only methods.
   * These only inspect in-memory metadata - they never touch the network.
   * Call after at least one async operation (which triggers initialization).
   *
   * There is deliberately no sync `has`: either of these answers existence
   * with `!== null` and tells you the size and expiry too, which is what a
   * "have I got this?" question usually turns out to need.
   *
   * These exist for callers that cannot `await` - most of all
   * `useSyncExternalStore`, which requires a snapshot readable in the same
   * tick as the event that changed it, so `state-store.ts` reads
   * `getEntrySync` from inside a synchronous event handler. If you can
   * `await`, {@link MediaCache.getEntry} is the same lookup and initializes
   * the cache first.
   */
  getMetadataSync(url: string): CacheEntry | null;
  getEntrySync(key: string): CacheEntry | null;

  /**
   * What is known about this asset's failures, or `null` if nothing is.
   *
   * Suppression is invisible by construction - no request leaves, no server
   * answers - so this is how a UI explains itself. `suppressUntil` from the
   * record turns a dead icon into "unavailable, retrying in 2 min".
   */
  getFailure(url: string): FailureRecord | null;

  /**
   * Forget this asset's failures, so the next request goes to the network
   * whatever the window said. The escape hatch behind a "try again" button.
   *
   * Resolves `false` when there was no record. `invalidate()` and `clear()`
   * also drop records, since forgetting an entry means forgetting all of it.
   */
  clearFailure(url: string): Promise<boolean>;

  /** Forget every failure record. Resolves the number dropped. */
  clearFailures(): Promise<number>;

  /**
   * Reconcile the index against storage: repair entries whose byte accounting
   * has drifted, drop rows whose bytes are gone, and optionally reclaim files no
   * row claims.
   *
   * Calling it yourself is stricter than the automatic pass, which only ever
   * repairs unless `sync.removeOrphanedFiles` is on: here you have picked the
   * moment, so a row with no payload is taken at face value and dropped.
   *
   * `removeOrphans` is three-state, the same shape as a TTL. Omit it and the
   * cache's own `sync.removeOrphanedFiles` decides, which defaults to leaving
   * files alone; pass a value to override that for this one call. Omitting it is
   * not the same as passing `false` - an app that configured deletion still gets
   * deletion from a bare `sync()`.
   */
  sync(options?: { removeOrphans?: boolean }): Promise<SyncResult>;

  /** The default cache strategy. Video adapters inherit this unless overridden per-video. */
  readonly defaultStrategy: CacheStrategy;
  /** The storage adapter this cache was created with. Used by video streaming hooks. */
  readonly _storage: StorageAdapter;
  /**
   * The resolved metadata index-storage adapter (the explicit `indexStorage`,
   * or the main storage wrapped). Used to persist index-adjacent metadata such
   * as per-video signed-URL sidecars to the same place as the index.
   */
  readonly _indexStorage: import("./index-storage.js").IndexAdapter;
  /** The fetcher this cache uses for HTTP requests. Used by video streaming hooks. */
  readonly _fetcher: Fetcher;
  /** The cache configuration (headers, credentials, etc.). Used by video streaming hooks. */
  readonly _config: MediaCacheConfig;
  /**
   * This instance's log. Video sessions, the streaming adapter and the SW bridge
   * take a `child()` of it so their records carry the same `cacheId` and obey the
   * level the app configured, instead of each holding a module-level logger.
   * @internal
   */
  readonly _log: import("./logging/index.js").Log;
  /** True when a Service Worker is controlling fetches and can serve cached resources. */
  readonly isServiceWorkerControlled: boolean;

  /**
   * Register a video chunk in the metadata store for eviction tracking.
   * Called by video sessions after each range write. The chunk key is aligned
   * with the RangeStore storage key so eviction can delete the correct blob.
   * @internal
   */
  _registerVideoChunk(parentKey: string, url: string, start: number, end: number, chunkIndex: number, totalSize?: number | null): void;

  /**
   * Register (or refresh) a streamed video as a first-class parent cache
   * entry, applying the full per-request option set (strategy, ttl→expiresAt,
   * tags, version, pinned, headers, priority, video shape) so a streamed entry
   * obeys the same eviction/TTL rules as a `get()` entry. The two video shape
   * fields are required here because the caller has already resolved them -
   * this records the outcome rather than repeating the decision.
   * Called by `cache.stream()`. @internal
   */
  _registerStream(
    key: string,
    url: string,
    options: StreamOptions & {
      videoEvictionMode: VideoShape;
      videoStorageMode: VideoShape;
    }
  ): void;

  /**
   * Register a per-key (item-scoped) signed-URL resolver so the SW→page client
   * round-trip bridge can refresh it on demand. Called by `cache.stream()` when
   * a per-call `resolveSignedUrl` is supplied. @internal
   */
  _registerSignedUrlResolver(key: string, resolver: SignedUrlResolver): void;

  /**
   * Resolve a signed URL for `key` on behalf of a controlling Service Worker
   * (the client round-trip). `scope: "item"` uses only the per-key resolver
   * registered via `cache.stream()`; otherwise falls back to the cache-level
   * `resolveSignedUrl`. Returns `null` when no applicable resolver exists.
   * Wired to the SW by {@link connectSignedUrlBridge}. @internal
   */
  _resolveSignedUrlForKey(
    key: string,
    scope?: "item" | "cache"
  ): Promise<SignedUrlResult | null>;
}

/** Result of a cache synchronisation run. */
export interface SyncResult {
  /** Index entries whose files were missing from storage (removed from index). */
  orphanedEntries: string[];
  /** Files found in storage with no index entry (optionally removed). */
  orphanedFiles: string[];
  /** Number of orphaned files removed (if removeOrphanedFiles was enabled). */
  removedOrphanedFiles: number;
  /**
   * Entries whose `cachedBytes` disagreed with what storage actually holds and
   * were corrected. The quiet majority of a healthy sync's work: nothing is
   * deleted, the accounting just stops lying - which is what keeps eviction
   * budgeting honest.
   */
  repairedEntries: number;
}
