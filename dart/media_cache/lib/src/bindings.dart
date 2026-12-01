import 'dart:ffi';
import 'dart:io' show Platform;
import 'package:ffi/ffi.dart';

// ── mc_config_t ──────────────────────────────────────────────────────────
// Retry configuration is now a JSON string (`retry_config_json`); see the
// schema in `libmediacache/include/mediacache/mediacache.h`.
final class McConfig extends Struct {
  external Pointer<Utf8> basePath;
  @Int64()
  external int maxSizeBytes;

  /// Strategy type; null = cache-first.
  external Pointer<Utf8> strategy;

  /// JSON object of scalar options for [strategy]; null = none.
  external Pointer<Utf8> strategyConfigJson;

  /// `[{"type": …, …scalars}]`; null = none.
  external Pointer<Utf8> strategiesJson;
  @Int64()
  external int ttl;
  @Int32()
  external int maxConcurrentDownloads;
  @Int64()
  external int cleanupIntervalMs;

  // ── Logging ────────────────────────────────────────────────────────────
  // Order matches the C `mc_config_t` exactly. Desktop FFI leaves the sink
  // null here and installs an *owned* one after `mc_create` instead
  // (`mc_set_cache_log_callback_owned`), because a `NativeCallable.listener`
  // reads the record after the emitting call has returned - but the slots must
  // still be occupied or every field below this point lands on the wrong member.
  @Int32()
  external int logLevel;
  external Pointer<NativeFunction<McLogCallbackNative>> logCallback;
  external Pointer<Void> logUserData;

  /// Names this instance in every record's `cacheId`. NULL = unnamed.
  external Pointer<Utf8> name;

  /// 0 = redact logged URLs (default); 1 = log them raw.
  @Int32()
  external int logRawUrls;
  @Int32()
  external int ignoreServerHeaders;

  /// `mc_http_transport_t`; the cache keeps its own reference.
  external Pointer<Void> http;
  external Pointer<Utf8> retryConfigJson;
  external Pointer<Void> connectivity;
  @Int32()
  external int evictionPolicy;
  @Int64()
  external int decayHalfLifeMs;
  @Double()
  external double sizeWeight;
  @Double()
  external double ageWeight;
  @Int32()
  external int proactiveSweepEnabled;
  @Double()
  external double proactiveSweepTargetPct;
  @Double()
  external double proactiveSweepIntervalHours;
  @Int32()
  external int idleDecayEnabled;
  @Double()
  external double idleDecayHalfLifeDays;
  @Int64()
  external int idleDecayMinBudgetBytes;
  @Double()
  external double idleDecaySweepIntervalHours;

  // ── Storage pressure (opt-in; storage-pressure design §2.1) ────────────
  // Order matches the C `mc_config_t` exactly (fields sit between the idle
  // decay block and video chunking).
  @Int32()
  external int storagePressureEnabled;
  @Int64()
  external int storagePressureThresholdBytes;
  @Int64()
  external int storagePressureTargetFreeBytes;

  /// -1 = use the native default (10 MB).
  @Int64()
  external int storagePressureMinBudgetBytes;

  /// 0 gentle | 1 moderate | 2 aggressive.
  @Int32()
  external int storagePressureAggressiveness;
  @Int64()
  external int storagePressureCooldownMs;

  /// Cache-level video shape, both `mc_video_shape_t`: 0 = unset (what a
  /// calloc'd config carries), 1 = whole, 2 = chunk. Order matches the C
  /// `mc_config_t` exactly.
  @Int32()
  external int videoStorageMode;
  @Int32()
  external int videoEvictionMode;

  /// The chunk unit in bytes; `0` = the native default (4 MiB).
  @Int64()
  external int chunkSizeBytes;
  @Int64()
  external int prefetchBytes;
  @Int64()
  external int prefetchSeconds;

  /// Sliding fetch-ahead window in SECONDS. Order matches the C `mc_config_t`
  /// exactly (`fetch_ahead_seconds`). `0` = native default (10s).
  @Int64()
  external int fetchAheadSeconds;
  @Int32()
  external int downloadMode;
  @Int32()
  external int includeQueryString;

  /// stale-if-error (RFC 5861). Calloc-safe encoding mirroring the C
  /// `mc_config_t.stale_if_error`: 0 = default (unlimited window),
  /// -1 (`MC_STALE_IF_ERROR_NEVER`) = never serve expired content,
  /// -2 (`MC_STALE_IF_ERROR_UNLIMITED`) = unlimited (explicit),
  /// >0 = only within N seconds past the entry's expiry.
  @Int64()
  external int staleIfError;

  /// 0 = Mirror (default), 1 = Flat, 2 = Hashed. See StorageLayout in
  /// `range_store.h` for the per-mode on-disk semantics.
  @Int32()
  external int layout;

  /// `'original' | 'uuid'`. NULL / empty -> `'original'`.
  external Pointer<Utf8> naming;

  // The remaining fields mirror the tail of the C `mc_config_t` so the struct
  // layout matches exactly (Dart `calloc<McConfig>()` must allocate the full C
  // size before passing the pointer to `mc_create`). Desktop FFI doesn't wire a
  // config-level resolver or plugins, so those stay null/zero (calloc-zeroed),
  // but they must occupy their slots.
  external Pointer<NativeFunction<McSignUrlNative>> signUrl;
  external Pointer<Void> signUrlCtx;

  /// Handles from `mc_cache_plugin_create`; `mc_create` consumes them, even
  /// when it fails.
  external Pointer<Pointer<Void>> plugins;
  @Int32()
  external int pluginCount;

  // ── Host-swappable persistence backends (design §11.5) ────────────────
  /// Backend type name (e.g. `'sqlite'`); NULL/empty = filesystem default.
  external Pointer<Utf8> storageAdapterType;

  /// JSON object of scalar params for the storage factory; NULL = none.
  external Pointer<Utf8> storageAdapterConfigJson;
  external Pointer<Utf8> indexAdapterType;
  external Pointer<Utf8> indexAdapterConfigJson;

  /// Index write cadence + cross-realm coherence: one JSON doc
  /// `{"indexPersistence":{...},"indexCoherence":{...}}` parsed by the shared
  /// C++ config parser (index-persistence design §5). NULL = defaults.
  external Pointer<Utf8> indexTuningJson;

  // Progress event coalescing (emit-side). 0 = engine default.
  @Int32()
  external int downloadProgressIntervalMs;
  @Int64()
  external int downloadProgressMinBytes;
  @Int32()
  external int cacheProgressIntervalMs;
  @Int64()
  external int cacheProgressMinBytes;

  // ── Index sync ─────────────────────────────────────────────────────────
  // Desktop FFI doesn't expose these yet, but they must occupy their slots:
  // `mc_create` reads the full C struct, so a short mirror hands it whatever
  // follows the allocation. `sync_remove_orphaned_files` *deletes files*, and
  // reading it out of uninitialised memory is not a risk worth carrying.
  /// 0 = default (reconcile on startup), 1 = skip.
  @Int32()
  external int syncSkipOnStartup;
  @Int32()
  external int syncPeriodic;
  @Int64()
  external int syncIntervalMs;
  @Int32()
  external int syncRemoveOrphanedFiles;

  /// Negative cache policy as JSON; NULL = disabled, which is the default.
  /// Schema on `negative_cache_json.h`. Appended rather than filed next to
  /// [retryConfigJson] because a mid-struct insert here silently shifts every
  /// later field - see the note on the C `mc_config_t`'s last member.
  external Pointer<Utf8> negativeCacheJson;

  /// Transport timeouts in ms; 0 = engine default (15 s connect, 30 s stall).
  @Int64()
  external int connectTimeoutMs;
  @Int64()
  external int stallTimeoutMs;

  /// Largest body held in memory, in bytes; 0 = default (100 MB).
  @Int64()
  external int maxInMemoryBodyBytes;

  /// Eviction policy by registered name (`'lru'`, `'lfu'`, `'decay'` or an
  /// app-registered one); wins over [evictionPolicy]. NULL = use the enum.
  external Pointer<Utf8> evictionPolicyType;

  /// JSON object of scalar params for that policy's factory; NULL = none.
  external Pointer<Utf8> evictionPolicyConfigJson;

  /// Policy handle from `mc_eviction_policy_create`. Not used from Dart yet;
  /// stays NULL because `mc_create` takes ownership of whatever is here.
  external Pointer<Void> evictionPolicyInstance;
}

typedef McCreateNative = Pointer<Void> Function(Pointer<McConfig> config);
typedef McCreateDart = Pointer<Void> Function(Pointer<McConfig> config);

typedef McDestroyNative = Void Function(Pointer<Void> cache);
typedef McDestroyDart = void Function(Pointer<Void> cache);

typedef McCachePluginCreateNative =
    Pointer<Void> Function(Pointer<Utf8> typeName, Pointer<Utf8> configJson);
typedef McCachePluginCreateDart =
    Pointer<Void> Function(Pointer<Utf8> typeName, Pointer<Utf8> configJson);

// ── Connectivity observer ────────────────────────────────────────────────
typedef McCreateConnectivityObserverNative = Pointer<Void> Function();
typedef McCreateConnectivityObserverDart = Pointer<Void> Function();

typedef McDestroyConnectivityObserverNative =
    Void Function(Pointer<Void> observer);
typedef McDestroyConnectivityObserverDart =
    void Function(Pointer<Void> observer);

typedef McSetOnlineNative = Void Function(Pointer<Void> observer, Int32 online);
typedef McSetOnlineDart = void Function(Pointer<Void> observer, int online);

// ── mc_get_result_t ──────────────────────────────────────────────────────
final class McGetResult extends Struct {
  external Pointer<Utf8> uri;
  @Int32()
  external int fromCache;
  @Int64()
  external int sizeBytes;
  external Pointer<Utf8> cacheKey;
  external Pointer<Utf8> error;

  /// Stable failure code; NULL on success and for failures that only carry a
  /// message. `"REQUEST_SUPPRESSED"` means the negative cache answered from a
  /// remembered failure and no request was made.
  external Pointer<Utf8> errorCode;

  /// In-memory bytes of a result that was never stored (network-only); NULL
  /// otherwise. Owned by the caller - free it with `mc_body_release`.
  external Pointer<Void> body;

  /// 1 when a plugin's `handler_did_error` answered a failed get with another
  /// stored entry; `cacheKey` is that entry's and `error` is NULL.
  @Int32()
  external int fromFallback;
}

// ── mc_revalidate_result_t ───────────────────────────────────────────────
/// Strings are owned by the core and valid until the next `mc_revalidate` on
/// the same thread - copy them out before anything else runs.
final class McRevalidateResult extends Struct {
  /// `MC_REVALIDATE_*`: updated, not-modified, failed, unsupported.
  @Int32()
  external int status;
  @Int64()
  external int sizeBytes;
  external Pointer<Utf8> uri;
  external Pointer<Utf8> error;
  external Pointer<Utf8> errorCode;
  external Pointer<Utf8> reason;
}

// ── mc_get_options_t ─────────────────────────────────────────────────────
final class McGetOptions extends Struct {
  /// Strategy type; null = unset (entry's stored type, then cache level).
  external Pointer<Utf8> strategy;

  /// One-off options as a JSON object of scalars; null = none.
  external Pointer<Utf8> strategyConfigJson;
  @Int64()
  external int ttl;
  external Pointer<Utf8> cacheKey;
  @Int32()
  external int ignoreServerHeaders;
  external Pointer<Pointer<Utf8>> tags;
  @Int32()
  external int tagCount;
  external Pointer<Pointer<Utf8>> headerKeys;
  external Pointer<Pointer<Utf8>> headerValues;
  @Int32()
  external int headerCount;
  external Pointer<NativeFunction<McSignUrlNative>> signUrl;
  external Pointer<Void> signUrlCtx;
  @Int32()
  external int pinned;
  @Int32()
  external int includeQueryString;
  external Pointer<Utf8> retryConfigJson;

  /// DownloadPriority: 0=High, 1=Normal, 2=Low, 3=Background. Default
  /// `0` from `calloc` would be **High** - `_getNative` always overwrites
  /// this field explicitly with `opts.priority.value` (default `Normal`).
  /// Added in Bucket B5 (April 2026); must stay last to keep ABI-additive
  /// for older host code that hasn't been recompiled against the new
  /// struct layout.
  @Int32()
  external int priority;
  // ── Persisted request defaults (mirrors `mc_get_options_t` in
  //    libmediacache/include/mediacache/mediacache.h). All optional -
  //    NULL / -1 means "leave field unset, fall through to entry/cache
  //    config at resolve time". Order matters: matches the C struct
  //    layout exactly so reads of older host binaries that only see up
  //    to `priority` keep working (the trailing fields are zero-init via
  //    `calloc` and ignored by older cores).
  external Pointer<Utf8> credentials;
  external Pointer<Utf8> naming;
  external Pointer<Utf8> filename;
  external Pointer<Utf8> version;

  /// 1 if the caller explicitly set `priority`; 0 = leave at "unset".
  @Int32()
  external int prioritySet;

  /// Per-session streaming head-prefetch (mirrors web `cache.stream()`'s
  /// prefetchBytes/prefetchSeconds). Consumed only by `mc_create_session_opts`.
  /// `0` = no per-session prefetch → cache-level `VideoPrefetchDefaults`.
  /// Must stay last to keep the struct layout matching the C header exactly.
  @Int64()
  external int prefetchBytes;
  @Int64()
  external int prefetchSeconds;

  /// Per-video overrides of the cache-level video shape, same `mc_video_shape_t`
  /// encoding (0 = unset → inherit, 1 = whole, 2 = chunk) plus the chunk unit
  /// (0 = inherit). Consumed only by the streaming and composite entry points.
  @Int32()
  external int videoStorageMode;
  @Int32()
  external int videoEvictionMode;
  @Int64()
  external int chunkSizeBytes;

  /// Per-session sliding fetch-ahead window in SECONDS - video kept buffered
  /// AHEAD of the playhead (distinct from the one-shot head warm
  /// `prefetchBytes`/`prefetchSeconds`). `0` = unset → native default (10s).
  /// Consumed only by `mc_create_session_opts`. Must stay last to match the C
  /// `mc_get_options_t` layout exactly (trailing field).
  @Int64()
  external int fetchAheadSeconds;

  /// Optional byte-range slice for `mc_get` - half-open `[fromBytes, toBytes)`.
  /// Both `-1` (the `_getNative` default) = whole-resource get; `mc_get` routes
  /// into the composite offset path when `toBytes > fromBytes >= 0`. Mirrors
  /// the C `mc_get_options_t.from_bytes`/`to_bytes` trailing fields - keep
  /// these last so the layout matches the header exactly.
  @Int64()
  external int fromBytes;
  @Int64()
  external int toBytes;

  /// Optional SECONDS window for a slice `mc_get` of a progressive (single-file)
  /// MP4 - half-open `[fromSeconds, toSeconds)`. Both `-1` (the `_getNative`
  /// default) = unset; honoured only when no byte range is given. Mirrors the C
  /// `mc_get_options_t.from_seconds`/`to_seconds` trailing fields - keep
  /// these last so the layout matches the header exactly.
  @Double()
  external double fromSeconds;
  @Double()
  external double toSeconds;

  /// Per-request stale-if-error override. 0 (calloc default) = inherit the
  /// cache-level setting; -1 = never, -2 = unlimited, >0 = seconds past
  /// expiry. Mirrors the C `mc_get_options_t.stale_if_error` trailing field.
  @Int64()
  external int staleIfError;

  /// Opaque per-call identity for subscriber-aware cancellation. `0` (the
  /// `calloc` default) = none. Several `mc_get`s for one key share a single
  /// transfer, so a handle's `cancel()` passes this to
  /// `mc_cancel_download_request` to withdraw just its own caller instead of
  /// stopping the download for everyone waiting on it. Mirrors the C
  /// `mc_get_options_t.request_id` trailing field.
  @Uint64()
  external int requestId;

  /// Per-request negative cache override (JSON), sparse-merged over the cache
  /// policy. `{"consult":false}` bypasses an active suppression window for this
  /// one request without erasing the history behind it - the shape a
  /// user-facing "try again" wants. NULL = use the cache policy.
  external Pointer<Utf8> negativeCacheJson;

  /// Per-request transport timeouts in ms; 0 = inherit the cache-level value.
  @Int64()
  external int connectTimeoutMs;
  @Int64()
  external int stallTimeoutMs;

  /// Per-request cap on a body held in memory, in bytes; 0 = inherit the
  /// cache-level value.
  @Int64()
  external int maxInMemoryBodyBytes;
}

// ── mc_put ────────────────────────────────────────────────────────────────
typedef McPutNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> url,
      Pointer<Uint8> data,
      Int64 size,
      Pointer<McGetOptions> opts,
      Pointer<Utf8> cacheKeyOut,
      Int32 cacheKeyOutSize,
    );
typedef McPutDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> url,
      Pointer<Uint8> data,
      int size,
      Pointer<McGetOptions> opts,
      Pointer<Utf8> cacheKeyOut,
      int cacheKeyOutSize,
    );

// ── mc_put_from_path ──────────────────────────────────────────────────────
typedef McPutFromPathNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> url,
      Pointer<Utf8> srcPath,
      Int32 move,
      Pointer<McGetOptions> opts,
      Pointer<Utf8> cacheKeyOut,
      Int32 cacheKeyOutSize,
    );
typedef McPutFromPathDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> url,
      Pointer<Utf8> srcPath,
      int move,
      Pointer<McGetOptions> opts,
      Pointer<Utf8> cacheKeyOut,
      int cacheKeyOutSize,
    );

/// `mc_str_t`: UTF-8 bytes, not NUL-terminated.
final class McStr extends Struct {
  external Pointer<Utf8> ptr;
  @Size()
  external int len;
}

/// `mc_sign_url_fn`. The call is answered with the `mc_call_*` functions.
typedef McSignUrlNative =
    Void Function(Pointer<Void> ctx, McStr cacheKey, Pointer<Void> call);

typedef McGetNative =
    McGetResult Function(
      Pointer<Void> cache,
      Pointer<Utf8> url,
      Pointer<McGetOptions> opts,
    );
typedef McGetDart =
    McGetResult Function(
      Pointer<Void> cache,
      Pointer<Utf8> url,
      Pointer<McGetOptions> opts,
    );

typedef McBodyDataNative = Pointer<Uint8> Function(Pointer<Void> body);
typedef McBodyDataDart = Pointer<Uint8> Function(Pointer<Void> body);
typedef McBodySizeNative = Int64 Function(Pointer<Void> body);
typedef McBodySizeDart = int Function(Pointer<Void> body);
typedef McBodyReleaseNative = Void Function(Pointer<Void> body);
typedef McBodyReleaseDart = void Function(Pointer<Void> body);

typedef McHasNative =
    Int32 Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);
typedef McHasDart = int Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);

// The `_mode` variants: `mode` is MC_INVALIDATE_HARD (0) or MC_INVALIDATE_SOFT (1).
typedef McInvalidateNative =
    Void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey, Int32 mode);
typedef McInvalidateDart =
    void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey, int mode);

typedef McInvalidateManyNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Pointer<Utf8>> cacheKeys,
      Int32 count,
      Int32 mode,
    );
typedef McInvalidateManyDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Pointer<Utf8>> cacheKeys,
      int count,
      int mode,
    );

typedef McInvalidateByTagNative =
    Int32 Function(Pointer<Void> cache, Pointer<Utf8> tag, Int32 mode);
typedef McInvalidateByTagDart =
    int Function(Pointer<Void> cache, Pointer<Utf8> tag, int mode);

typedef McRevalidateNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Int32 force,
      Pointer<McRevalidateResult> out,
    );
typedef McRevalidateDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      int force,
      Pointer<McRevalidateResult> out,
    );

typedef McClearNative = Void Function(Pointer<Void> cache);
typedef McClearDart = void Function(Pointer<Void> cache);

// ── mc_stats_t ───────────────────────────────────────────────────────────
final class McStats extends Struct {
  @Int64()
  external int totalSizeBytes;
  @Int64()
  external int maxSizeBytes;
  @Int32()
  external int entryCount;
  @Int32()
  external int activeDownloads;
  @Int32()
  external int queuedDownloads;
}

typedef McGetStatsNative = McStats Function(Pointer<Void> cache);
typedef McGetStatsDart = McStats Function(Pointer<Void> cache);

// ── mc_metrics_t ─────────────────────────────────────────────────────────
final class McMetrics extends Struct {
  @Int64()
  external int totalRequests;
  @Int64()
  external int cacheHits;
  @Int64()
  external int cacheMisses;
  @Double()
  external double hitRate;
  @Int64()
  external int totalBytesDownloaded;
  @Int64()
  external int totalBytesServedFromCache;
  @Int64()
  external int bandwidthSaved;
  @Double()
  external double bandwidthSavedPercent;
  @Double()
  external double avgCacheLatencyMs;
  @Double()
  external double avgNetworkLatencyMs;
  @Int64()
  external int totalErrors;
  @Int64()
  external int failedDownloads;
  @Int32()
  external int activeDownloads;
  @Int32()
  external int completedDownloads;
  // `mc_get_metrics` returns the struct BY VALUE, so this mirror also decides
  // how much room the callee is given to write into. It has to run to the end
  // of the C struct, not just as far as the fields Dart happens to read.
  @Int64()
  external int totalRetries;
  @Int32()
  external int queuedDownloads;
  @Int64()
  external int suppressedRequests;
  @Int64()
  external int activeFailures;
}

typedef McGetMetricsNative = McMetrics Function(Pointer<Void> cache);
typedef McGetMetricsDart = McMetrics Function(Pointer<Void> cache);

typedef McResetMetricsNative = Void Function(Pointer<Void> cache);
typedef McResetMetricsDart = void Function(Pointer<Void> cache);

// ── Negative cache ───────────────────────────────────────────────────────
// `mc_get_failure_json` returns a malloc'd string the caller owns; free it
// with `mcFreeString`. NULL = no record held for that key.
typedef McGetFailureJsonNative =
    Pointer<Utf8> Function(Pointer<Void> cache, Pointer<Utf8> urlOrCacheKey);
typedef McGetFailureJsonDart =
    Pointer<Utf8> Function(Pointer<Void> cache, Pointer<Utf8> urlOrCacheKey);

typedef McClearFailureNative =
    Int32 Function(Pointer<Void> cache, Pointer<Utf8> urlOrCacheKey);
typedef McClearFailureDart =
    int Function(Pointer<Void> cache, Pointer<Utf8> urlOrCacheKey);

typedef McClearFailuresNative = Int32 Function(Pointer<Void> cache);
typedef McClearFailuresDart = int Function(Pointer<Void> cache);

typedef McFreeStringNative = Void Function(Pointer<Utf8> s);
typedef McFreeStringDart = void Function(Pointer<Utf8> s);

// ── mc_entry_t ───────────────────────────────────────────────────────────
// NOTE: Field order/sizes MUST mirror `mc_entry_t` in
// libmediacache/include/mediacache/mediacache.h exactly. `mc_list_all`,
// `mc_get_entry`, and `mc_list_chunks` all write past the first 9 fields,
// so an undersized Dart struct would corrupt adjacent memory in the
// calloc<McEntry>(count) buffer.
final class McEntry extends Struct {
  external Pointer<Utf8> cacheKey;
  external Pointer<Utf8> url;
  @Int64()
  external int totalSize;
  @Int64()
  external int cachedBytes;
  @Int32()
  external int complete;
  @Int64()
  external int createdAt;
  @Int64()
  external int lastAccessedAt;
  @Int64()
  external int expiresAt;
  @Int32()
  external int pinned;
  @Int64()
  external int chunkIndex;
  @Int32()
  external int chunkCount;
  @Int32()
  external int cachedChunkCount;
  external Pointer<Utf8> videoEvictionMode;
  external Pointer<Utf8> filename;
  // ── Persisted request defaults (mirror of `mc_entry_t` in
  //    libmediacache/include/mediacache/mediacache.h). Populated last-
  //    write-wins by `mc_put` and `mc_get`; surfaced to Dart through
  //    `_entryFromStruct` → `RequestDefaults`.
  /// Strategy type; null = unset.
  external Pointer<Utf8> strategy;

  /// DownloadPriority int (-1 = unset).
  @Int32()
  external int priorityDefault;

  /// -1 = unset, 0 = false, 1 = true.
  @Int32()
  external int ignoreServerHeaders;

  /// -1 = unset, 0 = false, 1 = true.
  @Int32()
  external int includeQueryString;

  /// 1 if the entry has a stored refetch URL, 0 otherwise.
  @Int32()
  external int refetchable;
  external Pointer<Utf8> credentials;
  external Pointer<Utf8> naming;
  external Pointer<Utf8> version;
  external Pointer<Utf8> retryConfigJson;
  external Pointer<Utf8> requestHeadersJson;
  external Pointer<Utf8> tagsJson;
}

typedef McPinNative =
    Void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);
typedef McPinDart = void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);

typedef McEntryCountNative = Int32 Function(Pointer<Void> cache);
typedef McEntryCountDart = int Function(Pointer<Void> cache);

typedef McListAllNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<McEntry> entries,
      Int32 maxEntries,
    );
typedef McListAllDart =
    int Function(Pointer<Void> cache, Pointer<McEntry> entries, int maxEntries);

typedef McGetEntryNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<McEntry> entry,
    );
typedef McGetEntryDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<McEntry> entry,
    );

typedef McListChunksNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<McEntry> entries,
      Int32 maxEntries,
    );
typedef McListChunksDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<McEntry> entries,
      int maxEntries,
    );

// Returns 0 when the entry is missing, or when chunk eviction is asked for on
// an entry whose bytes are stored whole.
typedef McSetVideoEvictionModeNative =
    Int32 Function(Pointer<Void> cache, Pointer<Utf8> cacheKey, Int32 mode);
typedef McSetVideoEvictionModeDart =
    int Function(Pointer<Void> cache, Pointer<Utf8> cacheKey, int mode);

// ── mc_sync_result_t ─────────────────────────────────────────────────────
final class McSyncResult extends Struct {
  @Int32()
  external int orphanedEntries;
  @Int32()
  external int orphanedFiles;
  @Int32()
  external int removedFiles;
  @Int32()
  external int repairedEntries;
}

typedef McSyncNative =
    McSyncResult Function(Pointer<Void> cache, Int32 removeOrphans);
typedef McSyncDart =
    McSyncResult Function(Pointer<Void> cache, int removeOrphans);

// ── Downloads ────────────────────────────────────────────────────────────
typedef McEnqueueDownloadNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      Int64 fromBytes,
      Int64 toBytes,
      Int32 priority,
    );
typedef McEnqueueDownloadDart =
    void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      int fromBytes,
      int toBytes,
      int priority,
    );

typedef McCancelDownloadNative =
    Void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);
typedef McCancelDownloadDart =
    void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);

// Withdraw one caller's interest (the `requestId` its `mc_get` carried) and stop
// the download only if nobody else is waiting on it.
typedef McCancelDownloadRequestNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Uint64 requestId,
    );
typedef McCancelDownloadRequestDart =
    void Function(Pointer<Void> cache, Pointer<Utf8> cacheKey, int requestId);

// Subscription-driven producer cadence (design §10). kind: 0=downloadProgress,
// 1=cacheProgress; key = cache key or "*" for a global floor; a negative
// interval/minBytes inherits the configured default.
typedef McSetProgressCadenceNative =
    Void Function(
      Pointer<Void> cache,
      Int32 kind,
      Pointer<Utf8> cacheKey,
      Int32 intervalMs,
      Int64 minBytes,
    );
typedef McSetProgressCadenceDart =
    void Function(
      Pointer<Void> cache,
      int kind,
      Pointer<Utf8> cacheKey,
      int intervalMs,
      int minBytes,
    );
typedef McClearProgressCadenceNative =
    Void Function(Pointer<Void> cache, Int32 kind, Pointer<Utf8> cacheKey);
typedef McClearProgressCadenceDart =
    void Function(Pointer<Void> cache, int kind, Pointer<Utf8> cacheKey);

typedef McGetStrategyNative =
    Int32 Function(Pointer<Void> cache, Pointer<Utf8> buffer, Size bufferSize);
typedef McGetStrategyDart =
    int Function(Pointer<Void> cache, Pointer<Utf8> buffer, int bufferSize);

// ── Streaming ────────────────────────────────────────────────────────────
typedef McCreateSessionNative =
    Pointer<Void> Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      Int32 downloadMode,
      Pointer<Utf8> cacheStrategy,
    );
typedef McCreateSessionDart =
    Pointer<Void> Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      int downloadMode,
      Pointer<Utf8> cacheStrategy,
    );

// Streaming with the full per-request option bundle (mc_get_options_t), which
// also carries the video shape - makes the streamed video a first-class cache
// entry honouring ttl/tags/headers/priority/retry/pinned/signed-URL/version.
typedef McCreateSessionOptsNative =
    Pointer<Void> Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      Int32 downloadMode,
      Pointer<Utf8> cacheStrategy,
      Pointer<McGetOptions> options,
    );
typedef McCreateSessionOptsDart =
    Pointer<Void> Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      int downloadMode,
      Pointer<Utf8> cacheStrategy,
      Pointer<McGetOptions> options,
    );

// Detached feed-warm: registers the entry + warms the head (bytes/seconds),
// then forgets it - no session handle returned.
typedef McPrefetchStreamNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      Int64 prefetchBytes,
      Int64 prefetchSeconds,
      Pointer<McGetOptions> options,
      Int32 variantPreference,
      Int64 maxBitrate,
    );
typedef McPrefetchStreamDart =
    void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Utf8> url,
      int prefetchBytes,
      int prefetchSeconds,
      Pointer<McGetOptions> options,
      int variantPreference,
      int maxBitrate,
    );

typedef McDestroySessionNative = Void Function(Pointer<Void> session);
typedef McDestroySessionDart = void Function(Pointer<Void> session);

typedef McReadBlockingNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Int64 fromBytes,
      Int64 toBytes,
      Pointer<Uint8> buffer,
      Size bufferSize,
    );
typedef McReadBlockingDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      int fromBytes,
      int toBytes,
      Pointer<Uint8> buffer,
      int bufferSize,
    );

typedef McRequestRangeNative =
    Void Function(Pointer<Void> session, Int64 fromBytes, Int64 toBytes);
typedef McRequestRangeDart =
    void Function(Pointer<Void> session, int fromBytes, int toBytes);

typedef McSessionPlayerIdleNative = Void Function(Pointer<Void> session);
typedef McSessionPlayerIdleDart = void Function(Pointer<Void> session);

typedef McSessionReadBlockingNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Void> session,
      Int64 fromBytes,
      Int64 toBytes,
      Pointer<Uint8> buffer,
      Size bufferSize,
    );
typedef McSessionReadBlockingDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Void> session,
      int fromBytes,
      int toBytes,
      Pointer<Uint8> buffer,
      int bufferSize,
    );

typedef McSessionTotalSizeNative = Int64 Function(Pointer<Void> session);
typedef McSessionTotalSizeDart = int Function(Pointer<Void> session);

// ── Total size ───────────────────────────────────────────────────────────
typedef McGetTotalSizeNative =
    Int64 Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);
typedef McGetTotalSizeDart =
    int Function(Pointer<Void> cache, Pointer<Utf8> cacheKey);

// ── Buffered ranges ──────────────────────────────────────────────────────
typedef McGetBufferedRangesNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Int64> outRanges,
      Int32 maxRanges,
    );
typedef McGetBufferedRangesDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Int64> outRanges,
      int maxRanges,
    );

// ── Events ───────────────────────────────────────────────────────────────
// Full event payload - mirrors the C `mc_event_t` struct (mediacache.h). One
// lossless path shared by every binding. For CacheProgress (eventType 17):
// bytesReceived = cachedBytes, totalBytes = totalSize, percent = 0..100, and
// [fromBytes, fromBytes+rangeLength) is the range that just changed.
final class McEvent extends Struct {
  @Int32()
  external int eventType;
  external Pointer<Utf8> cacheKey;
  @Int64()
  external int sizeBytes;
  @Double()
  external double percent;
  external Pointer<Utf8> reason;
  @Int64()
  external int freedBytes;
  @Int64()
  external int bytesReceived;
  @Int64()
  external int totalBytes;
  @Int64()
  external int fromBytes;
  @Int64()
  external int rangeLength;

  /// Negative cache (eventType 18 fetchSuppressed / 19 failureRemembered /
  /// 20 failureCleared). `reason` carries the failure's discriminant and
  /// [httpStatus] is 0 for a transport failure. [suppressUntil] is 0 on a
  /// failureRemembered that is still only counting toward its threshold.
  @Int32()
  external int httpStatus;
  @Int32()
  external int consecutiveFailures;
  @Int64()
  external int suppressUntil;
}

typedef McEventCallbackNative =
    Void Function(Pointer<McEvent> ev, Pointer<Void> userData);

typedef McOnEventNative =
    Int32 Function(
      Pointer<Void> cache,
      Int32 eventType,
      Pointer<NativeFunction<McEventCallbackNative>> callback,
      Pointer<Void> userData,
    );
typedef McOnEventDart =
    int Function(
      Pointer<Void> cache,
      int eventType,
      Pointer<NativeFunction<McEventCallbackNative>> callback,
      Pointer<Void> userData,
    );

typedef McRemoveEventNative =
    Void Function(Pointer<Void> cache, Int32 listenerId);
typedef McRemoveEventDart = void Function(Pointer<Void> cache, int listenerId);

// Owned-delivery registration: same signature as `mc_on_event`, but the core
// hands the callback a heap-allocated, deep-copied `mc_event_t` that the
// callback must release with `mc_event_free`. Required for the async
// `NativeCallable.listener` bridge - a borrowed struct would dangle by the time
// the listener runs on the isolate event loop.
typedef McOnEventOwnedNative =
    Int32 Function(
      Pointer<Void> cache,
      Int32 eventType,
      Pointer<NativeFunction<McEventCallbackNative>> callback,
      Pointer<Void> userData,
    );
typedef McOnEventOwnedDart =
    int Function(
      Pointer<Void> cache,
      int eventType,
      Pointer<NativeFunction<McEventCallbackNative>> callback,
      Pointer<Void> userData,
    );

typedef McEventFreeNative = Void Function(Pointer<McEvent> ev);
typedef McEventFreeDart = void Function(Pointer<McEvent> ev);

// ── Logging ──────────────────────────────────────────────────────────────
// One structured record: an event name plus a flat array of typed fields.
// Mirrors `mc_log_field_t` / `mc_log_record_t` (mediacache.h). Fields travel
// as an array rather than JSON so neither side has to build or parse one.

/// `mc_field_type_t`.
abstract final class McFieldType {
  static const int str = 0;
  static const int i64 = 1;
  static const int f64 = 2;
  static const int boolean = 3;
}

final class McLogField extends Struct {
  external Pointer<Utf8> key;
  @Int32()
  external int type;

  /// Set when [type] is [McFieldType.str], else null.
  external Pointer<Utf8> s;

  /// `i64`, and 0/1 for `bool`.
  @Int64()
  external int i;
  @Double()
  external double d;
}

final class McLogRecord extends Struct {
  @Int32()
  external int level;
  external Pointer<Utf8> event;
  external Pointer<McLogField> fields;
  @Int32()
  external int fieldCount;
}

/// The in-config sink: borrowed pointers, valid for the call only. Declared so
/// `McConfig` matches the C layout; the FFI path uses the owned variant below.
typedef McLogCallbackNative =
    Void Function(
      Int32 level,
      Pointer<Utf8> event,
      Pointer<McLogField> fields,
      Int32 fieldCount,
      Pointer<Void> userData,
    );

/// Owned delivery, for the same reason `mc_on_event_owned` exists: a
/// `NativeCallable.listener` runs after the emitting call has returned, so a
/// borrowed record would have been freed by then. Release each record with
/// [McLogRecordFreeDart].
typedef McLogRecordCallbackNative =
    Void Function(Pointer<McLogRecord> record, Pointer<Void> userData);

typedef McSetCacheLogCallbackOwnedNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<NativeFunction<McLogRecordCallbackNative>> callback,
      Pointer<Void> userData,
    );
typedef McSetCacheLogCallbackOwnedDart =
    void Function(
      Pointer<Void> cache,
      Pointer<NativeFunction<McLogRecordCallbackNative>> callback,
      Pointer<Void> userData,
    );

typedef McLogRecordFreeNative = Void Function(Pointer<McLogRecord> record);
typedef McLogRecordFreeDart = void Function(Pointer<McLogRecord> record);

// ── Sweeps / Activity / Cancellation ─────────────────────────────────────
typedef McMarkActiveNative = Void Function(Pointer<Void> cache);
typedef McMarkActiveDart = void Function(Pointer<Void> cache);

typedef McFlushIndexNative = Void Function(Pointer<Void> cache);
typedef McFlushIndexDart = void Function(Pointer<Void> cache);

typedef McCheckStoragePressureNative =
    Int64 Function(Pointer<Void> cache, Int64 deviceFreeBytes, Int32 signalled);
typedef McCheckStoragePressureDart =
    int Function(Pointer<Void> cache, int deviceFreeBytes, int signalled);

typedef McRunSweepNative = Int32 Function(Pointer<Void> cache);
typedef McRunSweepDart = int Function(Pointer<Void> cache);

typedef McCancelAllDownloadsNative = Void Function(Pointer<Void> cache);
typedef McCancelAllDownloadsDart = void Function(Pointer<Void> cache);

// ── Composite / members (Layer 2) ────────────────────────────────────────
// Mirrors `mc_member_t` in mediacache.h. `id` points into a thread-local
// buffer valid only until the next `mc_composite_list_members` call.
final class McMember extends Struct {
  external Pointer<Utf8> id;
  @Int64()
  external int offset;
  @Int64()
  external int len;
  @Int32()
  external int present;
}

typedef McCompositeWriteMemberNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
      Pointer<Uint8> data,
      Int64 size,
      Int64 ttlSec,
    );
typedef McCompositeWriteMemberDart =
    void Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
      Pointer<Uint8> data,
      int size,
      int ttlSec,
    );

typedef McCompositeReadMemberNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
      Pointer<Uint8> buffer,
      Size bufferSize,
    );
typedef McCompositeReadMemberDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
      Pointer<Uint8> buffer,
      int bufferSize,
    );

typedef McCompositeHasMemberNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
    );
typedef McCompositeHasMemberDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
    );

typedef McCompositeListMembersNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<McMember> out,
      Int32 max,
    );
typedef McCompositeListMembersDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<McMember> out,
      int max,
    );

typedef McCompositeEvictMemberNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
    );
typedef McCompositeEvictMemberDart =
    void Function(
      Pointer<Void> cache,
      Pointer<Utf8> parentCacheKey,
      Pointer<Utf8> memberId,
    );

typedef McCompositeByteRangeMemberIdNative =
    Int32 Function(
      Pointer<Utf8> url,
      Int64 fromBytes,
      Int64 toBytes,
      Pointer<Utf8> buffer,
      Size bufferSize,
    );
typedef McCompositeByteRangeMemberIdDart =
    int Function(
      Pointer<Utf8> url,
      int fromBytes,
      int toBytes,
      Pointer<Utf8> buffer,
      int bufferSize,
    );

// ── Composite Layer-1 offset chunks ──────────────────────────────────────
typedef McCompositeWriteChunkNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Int64 offset,
      Pointer<Uint8> data,
      Int64 size,
    );
typedef McCompositeWriteChunkDart =
    void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      int offset,
      Pointer<Uint8> data,
      int size,
    );

typedef McCompositeReadChunkNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Int64 offset,
      Int64 length,
      Pointer<Uint8> buffer,
      Size bufferSize,
    );
typedef McCompositeReadChunkDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      int offset,
      int length,
      Pointer<Uint8> buffer,
      int bufferSize,
    );

typedef McCompositeGetRangesNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Int64> outRanges,
      Int32 maxRanges,
    );
typedef McCompositeGetRangesDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Pointer<Int64> outRanges,
      int maxRanges,
    );

typedef McCompositeEvictChunkNative =
    Void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      Int64 offset,
      Int64 length,
    );
typedef McCompositeEvictChunkDart =
    void Function(
      Pointer<Void> cache,
      Pointer<Utf8> cacheKey,
      int offset,
      int length,
    );

// ── VideoMemberStore (per-video Layer 2) ─────────────────────────────────
// Mirrors `mc_video_member_config_t`. The signed-URL resolver callback +
// header arrays are left null/zero on the Dart FFI path for now: a store
// inherits the cache-level signer (`mc_config_t.sign_url`). A
// per-store Dart resolver is a documented follow-up. Field order MUST match
// the C struct exactly.
final class McVideoMemberConfig extends Struct {
  /// Strategy type; null = cache level.
  external Pointer<Utf8> strategy;
  @Int64()
  external int manifestTtlSec;
  @Int64()
  external int segmentTtlSec;
  @Int64()
  external int keyTtlSec;
  external Pointer<Pointer<Utf8>> headerKeys;
  external Pointer<Pointer<Utf8>> headerValues;
  @Int32()
  external int headerCount;
  @Int32()
  external int includeQueryString;
  @Int32()
  external int videoEvictionMode;
  @Int64()
  external int chunkSizeBytes;
  external Pointer<Utf8> format;
  external Pointer<NativeFunction<McSignUrlNative>> signUrl;
  external Pointer<Void> signUrlCtx;
  // Parent-entry request defaults (must mirror mc_video_member_config_t order).
  @Int64()
  external int ttlSec;
  external Pointer<Pointer<Utf8>> tags;
  @Int32()
  external int tagCount;
  @Int32()
  external int pinned;
  @Int32()
  external int priority;
  @Int32()
  external int prioritySet;
  external Pointer<Utf8> credentials;
  @Int32()
  external int ignoreServerHeaders;
  external Pointer<Utf8> retryConfigJson;
  external Pointer<Utf8> version;
  // Explicit composite parent identity; NULL/empty → derive from the first URL.
  external Pointer<Utf8> cacheKey;
  // Member-fetch transport timeouts in ms; 0 = inherit the cache-level value.
  @Int64()
  external int connectTimeoutMs;
  @Int64()
  external int stallTimeoutMs;
}

typedef McVideoMemberCreateNative =
    Pointer<Void> Function(
      Pointer<Void> cache,
      Pointer<McVideoMemberConfig> config,
    );
typedef McVideoMemberCreateDart =
    Pointer<Void> Function(
      Pointer<Void> cache,
      Pointer<McVideoMemberConfig> config,
    );

typedef McVideoMemberDestroyNative = Void Function(Pointer<Void> vms);
typedef McVideoMemberDestroyDart = void Function(Pointer<Void> vms);

typedef McVideoMemberNoteNative =
    Void Function(Pointer<Void> vms, Pointer<Utf8> url, Int32 isManifest);
typedef McVideoMemberNoteDart =
    void Function(Pointer<Void> vms, Pointer<Utf8> url, int isManifest);

typedef McVideoMemberParentCacheKeyNative =
    Int32 Function(Pointer<Void> vms, Pointer<Utf8> buffer, Size bufferSize);
typedef McVideoMemberParentCacheKeyDart =
    int Function(Pointer<Void> vms, Pointer<Utf8> buffer, int bufferSize);

typedef McVideoMemberIdNative =
    Int32 Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Int64 fromBytes,
      Int64 toBytes,
      Pointer<Utf8> buffer,
      Size bufferSize,
    );
typedef McVideoMemberIdDart =
    int Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      int fromBytes,
      int toBytes,
      Pointer<Utf8> buffer,
      int bufferSize,
    );

typedef McVideoMemberReadNative =
    Int32 Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Int64 fromBytes,
      Int64 toBytes,
      Pointer<Uint8> buffer,
      Size bufferSize,
    );
typedef McVideoMemberReadDart =
    int Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      int fromBytes,
      int toBytes,
      Pointer<Uint8> buffer,
      int bufferSize,
    );

typedef McVideoMemberWriteNative =
    Void Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Pointer<Uint8> data,
      Int64 size,
      Int32 kind,
      Int64 fromBytes,
      Int64 toBytes,
    );
typedef McVideoMemberWriteDart =
    void Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Pointer<Uint8> data,
      int size,
      int kind,
      int fromBytes,
      int toBytes,
    );

typedef McVideoMemberFetchThroughNative =
    Int32 Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Int32 kind,
      Int64 fromBytes,
      Int64 toBytes,
      Pointer<Uint8> buffer,
      Size bufferSize,
    );
typedef McVideoMemberFetchThroughDart =
    int Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      int kind,
      int fromBytes,
      int toBytes,
      Pointer<Uint8> buffer,
      int bufferSize,
    );

typedef McVideoMemberSignUrlNative =
    Int32 Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Int32 forceRefresh,
      Pointer<Utf8> buffer,
      Size bufferSize,
    );
typedef McVideoMemberSignUrlDart =
    int Function(
      Pointer<Void> vms,
      Pointer<Utf8> url,
      int forceRefresh,
      Pointer<Utf8> buffer,
      int bufferSize,
    );

typedef McVideoMemberInvalidateSignedUrlNative =
    Void Function(Pointer<Void> vms, Pointer<Utf8> url);
typedef McVideoMemberInvalidateSignedUrlDart =
    void Function(Pointer<Void> vms, Pointer<Utf8> url);

typedef McWarmVideoSectionNative =
    Int32 Function(
      Pointer<Void> cache,
      Pointer<Void> vms,
      Pointer<Utf8> url,
      Double fromSeconds,
      Double toSeconds,
      Int32 variantPreference,
      Int64 maxBitrate,
      Pointer<Int32> outWarmed,
      Pointer<Int32> outFailed,
    );
typedef McWarmVideoSectionDart =
    int Function(
      Pointer<Void> cache,
      Pointer<Void> vms,
      Pointer<Utf8> url,
      double fromSeconds,
      double toSeconds,
      int variantPreference,
      int maxBitrate,
      Pointer<Int32> outWarmed,
      Pointer<Int32> outFailed,
    );

// ── HTTP transports ──────────────────────────────────────────────────────
typedef McHttpTransportUrlsessionNative = Pointer<Void> Function(Int32 cookies);
typedef McHttpTransportUrlsessionDart = Pointer<Void> Function(int cookies);
typedef McHttpTransportReleaseNative = Void Function(Pointer<Void> transport);
typedef McHttpTransportReleaseDart = void Function(Pointer<Void> transport);

/// Loads the native library and provides access to all C API functions.
/// This isolate's bindings. Each isolate opens its own - a [DynamicLibrary]
/// cannot be sent between isolates - and they all find the same loaded core.
MediaCacheBindings get mediaCacheBindings =>
    _isolateBindings ??= MediaCacheBindings();
MediaCacheBindings? _isolateBindings;

class MediaCacheBindings {
  late final DynamicLibrary _lib;

  late final McCreateDart create;
  late final McCachePluginCreateDart cachePluginCreate;

  /// `mc_http_transport_urlsession`, iOS and macOS only.
  McHttpTransportUrlsessionDart? httpTransportUrlsession;
  late final McHttpTransportReleaseDart httpTransportRelease;
  late final McDestroyDart destroy;
  late final McGetDart get;
  late final McBodyDataDart bodyData;
  late final McBodySizeDart bodySize;
  late final McBodyReleaseDart bodyRelease;

  /// `mc_body_release` as a finalizer, for views that own a body.
  late final Pointer<NativeFinalizerFunction> bodyReleasePtr;
  late final McHasDart has;

  /// Looked up lazily - older embedded `libmediacache` binaries shipped
  /// before the `.put()` cross-SDK contract may be missing this symbol.
  /// Surfaces a [StateError] from [MediaCache.put] when null on the FFI
  /// path (channel path on Android/iOS uses the platform plugin handler
  /// rather than this binding).
  McPutDart? put;

  /// Optional - only present in C-API builds (≥ April 2026); older
  /// prebuilt libraries don't expose `mc_put_from_path` and the file-
  /// install path falls through to the [MethodChannel] fallback.
  McPutFromPathDart? putFromPath;
  late final McInvalidateDart invalidate;
  late final McInvalidateManyDart invalidateMany;
  late final McInvalidateByTagDart invalidateByTag;
  late final McRevalidateDart revalidate;
  late final McClearDart clear;
  late final McGetStatsDart getStats;
  late final McGetMetricsDart getMetrics;
  late final McResetMetricsDart resetMetrics;
  late final McGetFailureJsonDart getFailureJson;
  late final McClearFailureDart clearFailure;
  late final McClearFailuresDart clearFailures;
  late final McFreeStringDart freeString;
  late final McPinDart pin;
  late final McPinDart unpin;
  late final McEntryCountDart entryCount;
  late final McListAllDart listAll;
  late final McGetEntryDart getEntry;
  late final McSyncDart sync;
  late final McEnqueueDownloadDart enqueueDownload;
  late final McCancelDownloadDart cancelDownload;

  /// Optional - absent from `libmediacache` binaries built before
  /// subscriber-aware cancellation. When null, a handle's `cancel()` falls back
  /// to [cancelDownload], which is the old behaviour (stops the download for
  /// every caller sharing it) rather than a failure.
  McCancelDownloadRequestDart? cancelDownloadRequest;
  late final McGetStrategyDart getStrategy;
  late final McCreateSessionDart createSession;
  late final McCreateSessionOptsDart createSessionOpts;
  late final McPrefetchStreamDart prefetchStream;
  late final McDestroySessionDart destroySession;
  late final McReadBlockingDart readBlocking;
  late final McRequestRangeDart requestRange;
  late final McSessionPlayerIdleDart sessionPlayerIdle;
  late final McSessionReadBlockingDart sessionReadBlocking;
  late final McSessionTotalSizeDart sessionTotalSize;
  late final McGetTotalSizeDart getTotalSize;
  late final McGetBufferedRangesDart getBufferedRanges;
  late final McOnEventDart onEvent;
  // Owned-delivery event bridge (desktop FFI push). Nullable: an older embedded
  // libmediacache without these symbols falls back to the metrics-delta poll.
  late final McOnEventOwnedDart? onEventOwned;
  late final McEventFreeDart? eventFree;
  // Owned-delivery log bridge. Nullable for the same reason: a library built
  // before Phase 7 has no log symbols, and the SDK then simply logs nothing
  // from the core rather than failing to load.
  late final McSetCacheLogCallbackOwnedDart? setCacheLogCallbackOwned;
  late final McLogRecordFreeDart? logRecordFree;
  late final McRemoveEventDart removeEvent;
  late final McCreateConnectivityObserverDart createConnectivityObserver;
  late final McDestroyConnectivityObserverDart destroyConnectivityObserver;
  late final McSetOnlineDart setOnline;
  late final McMarkActiveDart markActive;
  late final McFlushIndexDart flushIndex;
  late final McCheckStoragePressureDart checkStoragePressure;
  late final McRunSweepDart runProactiveSweep;
  late final McRunSweepDart runIdleSweep;
  late final McRunSweepDart runBackgroundSweep;
  // Not all native libs in the field will have mc_cancel_all_downloads yet; we
  // look it up lazily and surface a StateError if missing.
  McCancelAllDownloadsDart? cancelAllDownloads;
  // Likewise for mc_list_chunks / mc_set_video_eviction_mode - both were added
  // late and may be absent from older embedded libmediacache binaries. We look
  // them up lazily and surface a StateError if missing.
  McListChunksDart? listChunks;
  McSetVideoEvictionModeDart? setVideoEvictionMode;
  // Subscription-driven producer cadence (design §10) - added late; absent in
  // older embedded libmediacache binaries, so looked up lazily and null-guarded
  // by the caller (desktop FFI cadence silently no-ops when missing).
  McSetProgressCadenceDart? setProgressCadence;
  McClearProgressCadenceDart? clearProgressCadence;

  // Composite / VideoMemberStore - added April 2026; absent in older embedded
  // libmediacache binaries, so looked up lazily and null-guarded by the caller
  // (`MediaCache.composite` / `.createVideoMemberStore` surface a StateError).
  McCompositeWriteMemberDart? compositeWriteMember;
  McCompositeReadMemberDart? compositeReadMember;
  McCompositeHasMemberDart? compositeHasMember;
  McCompositeListMembersDart? compositeListMembers;
  McCompositeEvictMemberDart? compositeEvictMember;
  McCompositeByteRangeMemberIdDart? compositeByteRangeMemberId;
  McCompositeWriteChunkDart? compositeWriteChunk;
  McCompositeReadChunkDart? compositeReadChunk;
  McCompositeGetRangesDart? compositeGetRanges;
  McCompositeEvictChunkDart? compositeEvictChunk;
  McVideoMemberCreateDart? videoMemberCreate;
  McVideoMemberDestroyDart? videoMemberDestroy;
  McVideoMemberNoteDart? videoMemberNote;
  McVideoMemberParentCacheKeyDart? videoMemberParentCacheKey;
  McVideoMemberIdDart? videoMemberId;
  McVideoMemberReadDart? videoMemberRead;
  McVideoMemberWriteDart? videoMemberWrite;
  McVideoMemberFetchThroughDart? videoMemberFetchThrough;
  McVideoMemberSignUrlDart? videoMemberSignUrl;
  McVideoMemberInvalidateSignedUrlDart? videoMemberInvalidateSignedUrl;
  McWarmVideoSectionDart? warmVideoSection;

  /// Why the last call on this thread failed; empty when it did not.
  late final Pointer<Utf8> Function() lastError;

  /// The MC_ERROR_* code of that failure; empty when it had none.
  late final Pointer<Utf8> Function() lastErrorCode;

  MediaCacheBindings() {
    _lib = _loadLibrary();
    create = _lib.lookupFunction<McCreateNative, McCreateDart>('mc_create');
    if (Platform.isIOS || Platform.isMacOS) {
      // Absent from a plain core build loaded through MEDIACACHE_LIBRARY_PATH.
      try {
        httpTransportUrlsession = _lib
            .lookupFunction<
              McHttpTransportUrlsessionNative,
              McHttpTransportUrlsessionDart
            >('mc_http_transport_urlsession');
      } on ArgumentError {
        httpTransportUrlsession = null;
      }
    }
    httpTransportRelease = _lib
        .lookupFunction<
          McHttpTransportReleaseNative,
          McHttpTransportReleaseDart
        >('mc_http_transport_release');
    destroy = _lib.lookupFunction<McDestroyNative, McDestroyDart>('mc_destroy');
    lastError = _lib
        .lookupFunction<Pointer<Utf8> Function(), Pointer<Utf8> Function()>(
          'mc_last_error',
        );
    lastErrorCode = _lib
        .lookupFunction<Pointer<Utf8> Function(), Pointer<Utf8> Function()>(
          'mc_last_error_code',
        );
    cachePluginCreate = _lib
        .lookupFunction<McCachePluginCreateNative, McCachePluginCreateDart>(
          'mc_cache_plugin_create',
        );
    get = _lib.lookupFunction<McGetNative, McGetDart>('mc_get');
    bodyData = _lib.lookupFunction<McBodyDataNative, McBodyDataDart>(
      'mc_body_data',
    );
    bodySize = _lib.lookupFunction<McBodySizeNative, McBodySizeDart>(
      'mc_body_size',
    );
    bodyRelease = _lib.lookupFunction<McBodyReleaseNative, McBodyReleaseDart>(
      'mc_body_release',
    );
    bodyReleasePtr = _lib.lookup<NativeFinalizerFunction>('mc_body_release');
    has = _lib.lookupFunction<McHasNative, McHasDart>('mc_has');
    try {
      put = _lib.lookupFunction<McPutNative, McPutDart>('mc_put');
    } catch (_) {
      put = null;
    }
    try {
      putFromPath = _lib.lookupFunction<McPutFromPathNative, McPutFromPathDart>(
        'mc_put_from_path',
      );
    } catch (_) {
      putFromPath = null;
    }
    invalidate = _lib.lookupFunction<McInvalidateNative, McInvalidateDart>(
      'mc_invalidate_mode',
    );
    invalidateMany = _lib
        .lookupFunction<McInvalidateManyNative, McInvalidateManyDart>(
          'mc_invalidate_many_mode',
        );
    invalidateByTag = _lib
        .lookupFunction<McInvalidateByTagNative, McInvalidateByTagDart>(
          'mc_invalidate_by_tag_mode',
        );
    revalidate = _lib.lookupFunction<McRevalidateNative, McRevalidateDart>(
      'mc_revalidate',
    );
    clear = _lib.lookupFunction<McClearNative, McClearDart>('mc_clear');
    getStats = _lib.lookupFunction<McGetStatsNative, McGetStatsDart>(
      'mc_get_stats',
    );
    getMetrics = _lib.lookupFunction<McGetMetricsNative, McGetMetricsDart>(
      'mc_get_metrics',
    );
    resetMetrics = _lib
        .lookupFunction<McResetMetricsNative, McResetMetricsDart>(
          'mc_reset_metrics',
        );
    getFailureJson = _lib
        .lookupFunction<McGetFailureJsonNative, McGetFailureJsonDart>(
          'mc_get_failure_json',
        );
    clearFailure = _lib
        .lookupFunction<McClearFailureNative, McClearFailureDart>(
          'mc_clear_failure',
        );
    clearFailures = _lib
        .lookupFunction<McClearFailuresNative, McClearFailuresDart>(
          'mc_clear_failures',
        );
    freeString = _lib.lookupFunction<McFreeStringNative, McFreeStringDart>(
      'mc_free_string',
    );
    pin = _lib.lookupFunction<McPinNative, McPinDart>('mc_pin');
    unpin = _lib.lookupFunction<McPinNative, McPinDart>('mc_unpin');
    entryCount = _lib.lookupFunction<McEntryCountNative, McEntryCountDart>(
      'mc_entry_count',
    );
    listAll = _lib.lookupFunction<McListAllNative, McListAllDart>(
      'mc_list_all',
    );
    getEntry = _lib.lookupFunction<McGetEntryNative, McGetEntryDart>(
      'mc_get_entry',
    );
    sync = _lib.lookupFunction<McSyncNative, McSyncDart>('mc_sync');
    enqueueDownload = _lib
        .lookupFunction<McEnqueueDownloadNative, McEnqueueDownloadDart>(
          'mc_enqueue_download',
        );
    cancelDownload = _lib
        .lookupFunction<McCancelDownloadNative, McCancelDownloadDart>(
          'mc_cancel_download',
        );
    try {
      cancelDownloadRequest = _lib
          .lookupFunction<
            McCancelDownloadRequestNative,
            McCancelDownloadRequestDart
          >('mc_cancel_download_request');
    } on ArgumentError {
      cancelDownloadRequest = null;
    }
    getStrategy = _lib.lookupFunction<McGetStrategyNative, McGetStrategyDart>(
      'mc_get_strategy',
    );
    createSession = _lib
        .lookupFunction<McCreateSessionNative, McCreateSessionDart>(
          'mc_create_session',
        );
    createSessionOpts = _lib
        .lookupFunction<McCreateSessionOptsNative, McCreateSessionOptsDart>(
          'mc_create_session_opts',
        );
    prefetchStream = _lib
        .lookupFunction<McPrefetchStreamNative, McPrefetchStreamDart>(
          'mc_prefetch_stream',
        );
    destroySession = _lib
        .lookupFunction<McDestroySessionNative, McDestroySessionDart>(
          'mc_destroy_session',
        );
    readBlocking = _lib
        .lookupFunction<McReadBlockingNative, McReadBlockingDart>(
          'mc_read_blocking',
        );
    requestRange = _lib
        .lookupFunction<McRequestRangeNative, McRequestRangeDart>(
          'mc_request_range',
        );
    sessionPlayerIdle = _lib
        .lookupFunction<McSessionPlayerIdleNative, McSessionPlayerIdleDart>(
          'mc_session_player_idle',
        );
    sessionReadBlocking = _lib
        .lookupFunction<McSessionReadBlockingNative, McSessionReadBlockingDart>(
          'mc_session_read_blocking',
        );
    sessionTotalSize = _lib
        .lookupFunction<McSessionTotalSizeNative, McSessionTotalSizeDart>(
          'mc_session_total_size',
        );
    getTotalSize = _lib
        .lookupFunction<McGetTotalSizeNative, McGetTotalSizeDart>(
          'mc_get_total_size',
        );
    getBufferedRanges = _lib
        .lookupFunction<McGetBufferedRangesNative, McGetBufferedRangesDart>(
          'mc_get_buffered_ranges',
        );
    onEvent = _lib.lookupFunction<McOnEventNative, McOnEventDart>(
      'mc_on_event',
    );
    removeEvent = _lib.lookupFunction<McRemoveEventNative, McRemoveEventDart>(
      'mc_remove_event',
    );
    // Owned-delivery variants (async NativeCallable bridge). Added together, so
    // a single try/catch: an older binary missing them leaves both null and the
    // desktop event path falls back to the metrics poll.
    try {
      onEventOwned = _lib
          .lookupFunction<McOnEventOwnedNative, McOnEventOwnedDart>(
            'mc_on_event_owned',
          );
      eventFree = _lib.lookupFunction<McEventFreeNative, McEventFreeDart>(
        'mc_event_free',
      );
    } catch (_) {
      onEventOwned = null;
      eventFree = null;
    }
    try {
      setCacheLogCallbackOwned = _lib
          .lookupFunction<
            McSetCacheLogCallbackOwnedNative,
            McSetCacheLogCallbackOwnedDart
          >('mc_set_cache_log_callback_owned');
      logRecordFree = _lib
          .lookupFunction<McLogRecordFreeNative, McLogRecordFreeDart>(
            'mc_log_record_free',
          );
    } catch (_) {
      setCacheLogCallbackOwned = null;
      logRecordFree = null;
    }
    createConnectivityObserver = _lib
        .lookupFunction<
          McCreateConnectivityObserverNative,
          McCreateConnectivityObserverDart
        >('mc_create_connectivity_observer');
    destroyConnectivityObserver = _lib
        .lookupFunction<
          McDestroyConnectivityObserverNative,
          McDestroyConnectivityObserverDart
        >('mc_destroy_connectivity_observer');
    setOnline = _lib.lookupFunction<McSetOnlineNative, McSetOnlineDart>(
      'mc_set_online',
    );
    markActive = _lib.lookupFunction<McMarkActiveNative, McMarkActiveDart>(
      'mc_mark_active',
    );
    flushIndex = _lib.lookupFunction<McFlushIndexNative, McFlushIndexDart>(
      'mc_flush_index',
    );
    checkStoragePressure = _lib
        .lookupFunction<
          McCheckStoragePressureNative,
          McCheckStoragePressureDart
        >('mc_check_storage_pressure');
    runProactiveSweep = _lib.lookupFunction<McRunSweepNative, McRunSweepDart>(
      'mc_run_proactive_sweep',
    );
    runIdleSweep = _lib.lookupFunction<McRunSweepNative, McRunSweepDart>(
      'mc_run_idle_sweep',
    );
    runBackgroundSweep = _lib.lookupFunction<McRunSweepNative, McRunSweepDart>(
      'mc_run_background_sweep',
    );
    try {
      cancelAllDownloads = _lib
          .lookupFunction<McCancelAllDownloadsNative, McCancelAllDownloadsDart>(
            'mc_cancel_all_downloads',
          );
    } catch (_) {
      cancelAllDownloads = null;
    }
    try {
      listChunks = _lib.lookupFunction<McListChunksNative, McListChunksDart>(
        'mc_list_chunks',
      );
    } catch (_) {
      listChunks = null;
    }
    try {
      setVideoEvictionMode = _lib
          .lookupFunction<
            McSetVideoEvictionModeNative,
            McSetVideoEvictionModeDart
          >('mc_set_video_eviction_mode');
    } catch (_) {
      setVideoEvictionMode = null;
    }
    try {
      setProgressCadence = _lib
          .lookupFunction<McSetProgressCadenceNative, McSetProgressCadenceDart>(
            'mc_set_progress_cadence',
          );
      clearProgressCadence = _lib
          .lookupFunction<
            McClearProgressCadenceNative,
            McClearProgressCadenceDart
          >('mc_clear_progress_cadence');
    } catch (_) {
      setProgressCadence = null;
      clearProgressCadence = null;
    }
    // Composite / VideoMemberStore - added together in the same C-API version,
    // so a single try/catch: an older embedded binary missing one symbol leaves
    // the whole group null and the caller surfaces a StateError.
    try {
      compositeWriteMember = _lib
          .lookupFunction<
            McCompositeWriteMemberNative,
            McCompositeWriteMemberDart
          >('mc_composite_write_member');
      compositeReadMember = _lib
          .lookupFunction<
            McCompositeReadMemberNative,
            McCompositeReadMemberDart
          >('mc_composite_read_member');
      compositeHasMember = _lib
          .lookupFunction<McCompositeHasMemberNative, McCompositeHasMemberDart>(
            'mc_composite_has_member',
          );
      compositeListMembers = _lib
          .lookupFunction<
            McCompositeListMembersNative,
            McCompositeListMembersDart
          >('mc_composite_list_members');
      compositeEvictMember = _lib
          .lookupFunction<
            McCompositeEvictMemberNative,
            McCompositeEvictMemberDart
          >('mc_composite_evict_member');
      compositeByteRangeMemberId = _lib
          .lookupFunction<
            McCompositeByteRangeMemberIdNative,
            McCompositeByteRangeMemberIdDart
          >('mc_composite_byte_range_member_id');
      compositeWriteChunk = _lib
          .lookupFunction<
            McCompositeWriteChunkNative,
            McCompositeWriteChunkDart
          >('mc_composite_write_chunk');
      compositeReadChunk = _lib
          .lookupFunction<McCompositeReadChunkNative, McCompositeReadChunkDart>(
            'mc_composite_read_chunk',
          );
      compositeGetRanges = _lib
          .lookupFunction<McCompositeGetRangesNative, McCompositeGetRangesDart>(
            'mc_composite_get_ranges',
          );
      compositeEvictChunk = _lib
          .lookupFunction<
            McCompositeEvictChunkNative,
            McCompositeEvictChunkDart
          >('mc_composite_evict_chunk');
      videoMemberCreate = _lib
          .lookupFunction<McVideoMemberCreateNative, McVideoMemberCreateDart>(
            'mc_video_member_create',
          );
      videoMemberDestroy = _lib
          .lookupFunction<McVideoMemberDestroyNative, McVideoMemberDestroyDart>(
            'mc_video_member_destroy',
          );
      videoMemberNote = _lib
          .lookupFunction<McVideoMemberNoteNative, McVideoMemberNoteDart>(
            'mc_video_member_note',
          );
      videoMemberParentCacheKey = _lib
          .lookupFunction<
            McVideoMemberParentCacheKeyNative,
            McVideoMemberParentCacheKeyDart
          >('mc_video_member_parent_cache_key');
      videoMemberId = _lib
          .lookupFunction<McVideoMemberIdNative, McVideoMemberIdDart>(
            'mc_video_member_id',
          );
      videoMemberRead = _lib
          .lookupFunction<McVideoMemberReadNative, McVideoMemberReadDart>(
            'mc_video_member_read',
          );
      videoMemberWrite = _lib
          .lookupFunction<McVideoMemberWriteNative, McVideoMemberWriteDart>(
            'mc_video_member_write',
          );
      videoMemberFetchThrough = _lib
          .lookupFunction<
            McVideoMemberFetchThroughNative,
            McVideoMemberFetchThroughDart
          >('mc_video_member_fetch_through');
      videoMemberSignUrl = _lib
          .lookupFunction<McVideoMemberSignUrlNative, McVideoMemberSignUrlDart>(
            'mc_video_member_sign_url',
          );
      videoMemberInvalidateSignedUrl = _lib
          .lookupFunction<
            McVideoMemberInvalidateSignedUrlNative,
            McVideoMemberInvalidateSignedUrlDart
          >('mc_video_member_invalidate_signed_url');
      warmVideoSection = _lib
          .lookupFunction<McWarmVideoSectionNative, McWarmVideoSectionDart>(
            'mc_warm_video_section',
          );
    } catch (_) {
      // Pre-composite binary - leave the whole group null.
    }
  }

  /// The loaded core, for bindings that live outside this class.
  DynamicLibrary get library => _lib;

  /// `MEDIACACHE_LIBRARY_PATH` loads a core built elsewhere - a debug build,
  /// or the shared library the FFI tests run against - instead of the one the
  /// plugin bundles.
  static DynamicLibrary _loadLibrary() {
    final override = Platform.environment['MEDIACACHE_LIBRARY_PATH'];
    if (override != null && override.isNotEmpty) {
      return DynamicLibrary.open(override);
    }
    if (Platform.isAndroid) return DynamicLibrary.open('libmediacache.so');
    if (Platform.isIOS || Platform.isMacOS) return DynamicLibrary.process();
    if (Platform.isLinux) return DynamicLibrary.open('libmediacache.so');
    if (Platform.isWindows) return DynamicLibrary.open('mediacache.dll');
    throw UnsupportedError('Unsupported platform: ${Platform.operatingSystem}');
  }
}
