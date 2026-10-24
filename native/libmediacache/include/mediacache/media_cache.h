#pragma once
#include "strategy_engine.h"
#include <functional>
#include <cstdint>
#include "logging.h"
#include "composite_store.h"
#include "video_member_store.h"
#include "eviction_manager.h"
#include "cache_plugin.h"
#include "invalidation.h"
#include "event_emitter.h"
#include "progress_gate.h"
#include "streaming_session.h"
#include "blocking_reader.h"
#include "tee_buffer.h"
#include "metrics_collector.h"
#include "cache_sync.h"
#include "hls_manager.h"
#include "dash_manager.h"
#include "platform_http.h"
#include "retry_policy.h"
#include "connectivity_observer.h"
#include "storage_adapter.h"
#include "index_adapter.h"
#include "scalar_config.h"
#include <memory>
#include <chrono>
#include <mutex>
#include <condition_variable>
#include <optional>
#include <unordered_map>
#include <atomic>

namespace mediacache {

struct VideoPrefetchDefaults {
    int64_t prefetchBytes = 0;       // 0 = no initial prefetch; per-session overrides take precedence
    /**
     * Seconds of video to prefetch before playback starts. Resolved to bytes
     * via the first track's duration/timescale once the session has parsed
     * moov. Used only when `prefetchBytes == 0` - explicit bytes win.
     * Use `mediacache::resolvePrefetchSecondsToBytes()` to perform the
     * conversion inside a platform adapter.
     */
    int64_t prefetchSeconds = 0;
    int64_t bufferAheadMs = 10000;   // streaming buffer-ahead window
    DownloadMode downloadMode = DownloadMode::Progressive;
};

/**
 * Convert a seconds-of-video prefetch target into a byte offset, using the
 * first track's duration and the discovered total size. Returns 0 when
 * metadata is insufficient (no tracks, zero duration/timescale, zero total
 * size) - the caller should fall back to a probe-only prefetch in that case.
 *
 * Mirrors the JS `resolveSecondsToBytes()` helper in `mse-session.ts` so that
 * the per-platform adapters (Android MediaCacheDataSource, iOS AVAssetResourceLoader,
 * etc.) can apply identical seconds→bytes semantics.
 */
int64_t resolvePrefetchSecondsToBytes(int64_t prefetchSeconds,
                                      int64_t totalSize,
                                      const std::vector<Mp4TrackInfo>& tracks);

// `StorageLayout` is declared in `range_store.h` (transitively included via
// `strategy_engine.h` -> `download_manager.h`), so callers get it for free
// from `<mediacache/media_cache.h>`.

struct MediaCacheConfig {
    std::string basePath;
    int64_t maxSizeBytes = 500 * 1024 * 1024;  // 500MB
    /**
     * Cache-level strategy type - a built-in (`CacheStrategy::NetworkFirst`)
     * or a custom type registered with `registerCacheStrategyFactory`. An
     * unknown type falls back to cache-first with a warning.
     */
    std::string strategy = CacheStrategy::CacheFirst;
    /** Options for the cache-level strategy (`fallbackAfterMs`, …). */
    ScalarConfig strategyConfig;
    /**
     * Strategies configured once by type, so a bare type - on a request or
     * persisted on an entry - resolves with these options.
     */
    std::vector<StrategyDescriptor> strategies;
    /**
     * Default entry lifetime in seconds. `kTtlUnset` (-1, the default, and any
     * other negative) means "not specified": `Cache-Control` / `Expires`
     * decide, and an entry with no headers never expires. `0` means "expire
     * immediately" - written, readable, but stale from the first read. `> 0` is
     * an explicit lifetime and server headers are not consulted.
     */
    int64_t ttl = kTtlUnset;
    /**
     * On-disk layout for cached entries inside `basePath`. Defaults to
     * `Mirror` so the libmediacache C++ engine matches the JS Node
     * `FilesystemStorageAdapter` byte-for-byte. See {@link StorageLayout}.
     */
    StorageLayout layout = StorageLayout::Mirror;
    /**
     * Default {@link NamingStrategy} (as a string for ABI compatibility with
     * the JS surface): `"original"` (default - URL basename) or `"uuid"`.
     * Per-call `GetOptions::naming` always wins; this is the
     * fallback when the call-level value is empty. Mirrors
     * `MediaCacheConfig.naming` on every other binding.
     */
    std::string naming = "original";
    /**
     * Cap on concurrent in-flight downloads.
     *
     * `<= 0` (the default) means "unlimited" - internally clamped by the
     * `DownloadManager` to a generous safety ceiling so the worker pool stays
     * bounded on memory-constrained devices (see
     * `DownloadManager::kUnlimitedConcurrencyCap`). HTTP/2 multiplexes over
     * one connection per host anyway, so in practice the OS HTTP stack
     * throttles long before this cap is reached. Set a positive integer to
     * impose a strict app-level cap (e.g. `2` on metered connections).
     */
    int maxConcurrentDownloads = 0;
    int64_t cleanupIntervalMs = 3600000;
    /**
     * Where structured log records go, and how much of them. Nothing is emitted
     * until `logCallback` is set - a library that writes to a host app's
     * console uninvited is a nuisance. `logLevel` is an `mc_log_level_t`; 0
     * means unset, which inherits the process-wide level (default warn), so a
     * host can raise verbosity globally without touching each instance.
     */
    int logLevel = 0;
    mc_log_callback_t logCallback = nullptr;
    void* logCallbackUserData = nullptr;
    /**
     * Names this instance in the `cacheId` field of every record it emits. Only
     * matters when a process runs more than one cache - and when it does,
     * nothing else tells the two apart in a log. Defaults to `cache-<n>`.
     */
    std::string name;
    /// Strip query strings and userinfo from logged URLs (design §9). Off only
    /// for local debugging - we cache signed URLs.
    bool redactUrls = true;
    bool ignoreServerHeaders = false;
    /**
     * stale-if-error (RFC 5861): may an EXPIRED entry be served as a last
     * resort when the network attempt fails? Encoding matches the engine:
     * -1 (default) = unlimited, 0 = never, >0 = seconds past expiry.
     * JSON accepts `true`/`false` or a number of seconds.
     */
    int64_t staleIfError = -1;
    /**
     * Largest body held in memory, in bytes. Network-only results are held in
     * memory rather than written, so a larger response fails with
     * `BODY_TOO_LARGE`. Also the most a network-only streaming session holds
     * per video, as a window around the playback position, and the most a host
     * bridge copies out for a stored body that has no file (React Native's
     * `blob:` src, Capacitor's bridged body). `GetOptions::maxInMemoryBodyBytes`
     * overrides it per request. <= 0 = default (100 MB).
     */
    int64_t maxInMemoryBodyBytes = kDefaultMaxInMemoryBodyBytes;
    std::shared_ptr<PlatformHttp> http;
    RetryPolicy retryPolicy;
    /** Cache-level transport timeouts; requests override field by field. */
    TransportTimeouts timeouts{kDefaultConnectTimeoutMs, kDefaultStallTimeoutMs};
    /**
     * Negative caching - stop re-requesting an asset that keeps failing.
     * Off until `enabled` is set; see {@link NegativeCachePolicy}.
     */
    NegativeCachePolicy negativeCache;
    std::shared_ptr<ConnectivityObserver> connectivity;
    /** Pluggable eviction policy. If null, a DecayEvictionPolicy with default params is used. */
    std::shared_ptr<IEvictionPolicy> evictionPolicy;
    ProactiveSweepConfig proactiveSweep;
    IdleCacheDecayConfig idleCacheDecay;
    /**
     * Opt-in storage-pressure eviction (storage-pressure design): reacts to
     * low device free space by evicting the least important entries via the
     * configured eviction policy. Disabled by default. Platform layers push
     * free bytes via `checkStoragePressure()` (broadcast receiver, BGTask,
     * app-supplied signal); a default std::filesystem::space(basePath)
     * provider gives the background thread periodic coverage.
     */
    StoragePressureConfig storagePressure;
    /**
     * How a streamed video's bytes are laid out. `std::nullopt` (default) means
     * "not specified", which resolves to {@link VideoShape::Whole} - one
     * growable file - except where the storage adapter cannot honour it or
     * `videoEvictionMode` asks for `Chunk` (see `MediaCache::resolveVideoShapes`).
     *
     * Not applicable to HLS/DASH: adaptive segments are already separate member
     * objects at manifest sizes, so adaptive parents are always chunked and this
     * field is ignored for them.
     */
    std::optional<VideoShape> videoStorageMode;
    /**
     * What unit eviction reclaims from a video. `std::nullopt` (default) means
     * "not specified", resolving to {@link VideoShape::Whole} - the whole video
     * is one eviction candidate. `Chunk` makes individual chunks candidates and
     * is what turns on the per-write chunk-row bookkeeping, so it costs nothing
     * unless asked for.
     */
    std::optional<VideoShape> videoEvictionMode;
    /**
     * The chunk unit in bytes: segment-file size for chunked storage, and the
     * granularity at which chunk eviction reclaims. Exact on any random-access
     * store; on key/value web adapters that fall back to blob-per-range it is a
     * target rather than a grid. Progressive video only - adaptive segment sizes
     * come from the manifest.
     */
    int64_t chunkSizeBytes = 4 * 1024 * 1024;
    VideoPrefetchDefaults videoPrefetch;
    /**
     * Emit-side coalescing for the `CacheProgress` event on streamed writes.
     * The core rate-limits `CacheProgress` per key so bindings crossing the
     * JNI/FFI boundary don't pay one crossing per HTTP chunk. Mirrors the JS
     * MSE `cacheInterval` (shared **100 ms** default). `cacheProgressMinBytes`
     * (0 = off) additionally requires a minimum byte advance between emits.
     * The terminal state (complete / 100%) is always flushed regardless.
     * Only relevant while at least one `CacheProgress` listener is attached.
     */
    int cacheProgressIntervalMs = 100;
    int64_t cacheProgressMinBytes = 0;
    /**
     * Emit-side coalescing for the `DownloadProgress` event. Independent of the
     * `cacheProgress*` knobs above (download and streamed-cache progress have
     * different cadences). Same semantics: rate-limit per key by interval (ms)
     * **and** min byte advance, terminal (100%) always flushes. Default 100 ms /
     * 0 bytes. Only relevant while at least one `DownloadProgress` listener is
     * attached (the emit is listener-gated regardless).
     */
    int downloadProgressIntervalMs = 100;
    int64_t downloadProgressMinBytes = 0;
    /**
     * Index↔data reconciliation. Mirrors the web `sync` config. `onStartup`
     * runs one reconcile after construction; `periodic` runs every `intervalMs`.
     * Both were previously dead (the engine existed but nothing drove it).
     */
    SyncConfig sync;
    bool includeQueryString = true;
    SignedUrlResolver resolveSignedUrl;
    /**
     * Ordered list of cache plugins. Hooks fire in registration order
     * (see `CachePlugin` for the 6-hook surface). Keep data-heavy logic in
     * C++ plugins - hybrid SDK users should register plugins via
     * `registerCachePluginFactory()` from a .cpp dropped into their native
     * target and reference them by type name from their host language. No
     * byte buffers cross the bridge.
     */
    std::vector<std::shared_ptr<CachePlugin>> plugins;

    // ── Host-swappable persistence backends (design §11.5) ─────────────────
    // Two ways to select a backend, mirroring the eviction-policy precedent:
    //   1. An explicit C++ object (in-process) - highest precedence.
    //   2. A type name + ScalarConfig resolved via the factory registry - used
    //      by the C ABI / hybrid bridges (the host forwards a string + a small
    //      scalar map; no bytes cross the bridge). The bundled SQLite backend
    //      self-registers as "sqlite". `basePath` is injected into the scalar
    //      config automatically so factory backends can root their files.
    // Resolution order per surface: explicit object > type-name factory >
    // filesystem default. An unknown type name is a hard error at construction
    // (no silent fallback - a host asking for an encrypted store must not get
    // plaintext filesystem).

    /** Raw-bytes backend. Null → inline filesystem I/O (mmap + rename). */
    std::shared_ptr<IStorageAdapter> storageAdapter;
    /** Factory type name for the bytes backend (e.g. "sqlite"). Empty → none. */
    std::string storageAdapterType;
    /** Scalar config forwarded to the storage-adapter factory. */
    ScalarConfig storageAdapterConfig;

    /** Metadata-index backend. Null → filesystem (entries/<h>.json + meta). */
    std::shared_ptr<IIndexAdapter> indexAdapter;
    /** Factory type name for the index backend (e.g. "sqlite"). Empty → none. */
    std::string indexAdapterType;
    /** Scalar config forwarded to the index-adapter factory. */
    ScalarConfig indexAdapterConfig;

    /**
     * Index write cadence (design §9.6 / index-persistence doc §5): mode
     * (auto ⇒ coalesced | coalesced | through) + coalesce tuning. Mirrors the
     * web `indexPersistence` config group.
     */
    IndexPersistConfig indexPersistence;
    /**
     * Cross-realm index coherence (persistence doc §5): `readThrough` /
     * `staleMs` re-read keys from the shared backend on reads; `shared` marks
     * this holder as a secondary realm - implies read-through and turns local
     * periodic sweeps OFF (the designated eviction owner uses
     * `readThrough=true` without `shared`). Mirrors web `indexCoherence`.
     */
    IndexCoherenceConfig indexCoherence;
};

/** Outcome of reconciling the cache-level and item-level video shape knobs. */
struct ResolvedVideoShape {
    VideoShape storage = VideoShape::Whole;
    VideoShape eviction = VideoShape::Whole;
    int64_t chunkSizeBytes = 0;
    /**
     * Set when `Chunk` eviction was asked for against an *explicit* `Whole`
     * storage mode. Chunk eviction can only reclaim disk if the bytes are
     * stored in chunks, so eviction falls back to `Whole` and the caller warns.
     * Every other reconciliation is silent, because nothing that was actually
     * asked for got refused.
     */
    bool evictionDowngraded = false;
};

/**
 * Apply the item-over-cache override chain to the three video knobs and
 * reconcile the one combination that cannot be honoured.
 *
 * Chunk eviction requires chunked storage. When eviction is `Chunk` and the
 * storage mode was merely *defaulted*, storage is promoted to `Chunk` - asking
 * for chunk eviction is taken as asking for what makes it work. When storage
 * was *explicitly* `Whole`, the caller stated two incompatible things, so the
 * explicit storage choice wins and eviction is downgraded (flagged for a warn).
 *
 * Pure and side-effect free so the rules can be tested without a cache.
 */
ResolvedVideoShape resolveVideoShape(const MediaCacheConfig& cache,
                                     std::optional<VideoShape> itemStorage,
                                     std::optional<VideoShape> itemEviction,
                                     int64_t itemChunkSizeBytes);

class MediaCache {
public:
    explicit MediaCache(const MediaCacheConfig& config);
    ~MediaCache();

    MediaCache(const MediaCache&) = delete;
    MediaCache& operator=(const MediaCache&) = delete;

    /**
     * This instance's logger. Subsystems take a copy so their records carry the
     * cache's `cacheId` and obey its level; hosts rarely need it directly.
     */
    const log::Logger& logger() const noexcept { return log_; }

    /** The sink and level backing `logger()`, for changing either at runtime. */
    const std::shared_ptr<log::LogTarget>& logTarget() const noexcept { return logTarget_; }

    // Main API
    GetResult get(const std::string& url, const GetOptions& opts = {});
    void getAsync(const std::string& url, const GetOptions& opts,
                  std::function<void(GetResult)> onComplete,
                  std::function<void(std::string)> onError = nullptr);

    /**
     * Resolve the cache key for a `(url, opts)` pair *without* dispatching
     * a fetch. Used by SDK Handle facades (Swift, Kotlin, Dart, RN) to:
     *
     *   1. Subscribe to per-key events via
     *      `cache.eventEmitter().onForCacheKey(type, cacheKey, fn)` *before* calling
     *      `get()` - avoids the race where a fast cache-hit fires events
     *      between `get()` returning and the listener attaching.
     *
     *   2. Build a stable identifier for the request that survives across
     *      retries / revalidations and matches the storage layout.
     *
     * Honours `opts.cacheKey` (explicit override wins) and
     * `opts.includeQueryString` (per-call > cache config).
     */
    std::string resolveCacheKey(const std::string& url, const GetOptions& opts = {}) const;

    /**
     * Insert a fully-formed blob into the cache without going through the
     * fetch path. Mirrors `MediaCache.put` on every other binding.
     *
     * `urlOrEmpty` may be empty for "URL-less" puts. In that case `opts.cacheKey`
     * is REQUIRED - the call returns an empty key with `result.error` set
     * otherwise.
     *
     * `opts` is the same `GetOptions` used by `get()`. The persistable subset
     * (strategy, priority, headers, credentials, retry, ignoreServerHeaders,
     * cacheKey, includeQueryString, naming, tags, pinned, ttl) is stored on
     * the entry as request defaults and replayed on every later refetch via
     * the 3-tier resolver (call > entry > cache config).
     *
     * Returns the resolved cache key on success, or an empty string on failure.
     */
    std::string put(const std::string& urlOrEmpty,
                    const uint8_t* data, size_t size,
                    const GetOptions& opts = {});

    /**
     * Variant of `put()` that adopts an existing on-disk file rather than
     * accepting bytes in memory. Hot-path optimisation for the
     * "I just downloaded a video to disk and want to register it" use case
     * - the bytes never enter user-space buffers (no read + re-write).
     *
     * `srcPath` MUST be an absolute path to a regular file outside of this
     * cache's storage tree (`getBaseDir()`).
     *
     * `move = true` uses `rename(2)` (atomic when the source and the cache
     * dir are on the same filesystem; falls back to copy + unlink across
     * filesystems). `move = false` (default) leaves the source in place
     * and copies the bytes.
     *
     * The default storage filename is the basename of `srcPath` unless
     * `opts.filename` is set, in which case it overrides.
     *
     * Same options + entry-defaults semantics as the in-memory `put()`.
     * Returns the resolved cache key on success, empty string on failure
     * (source missing / unreadable / source-inside-cache / write error).
     */
    std::string putFromPath(const std::string& urlOrEmpty,
                            const std::string& srcPath,
                            const GetOptions& opts = {},
                            bool move = false);

    /**
     * Is there an entry for this URL or cache key?
     *
     * Accepts either: the argument is tried as a key first, then resolved as a
     * URL. For a default-derived key those are the same string, so passing the
     * URL you called `get()` with is always correct.
     *
     * Existence only - it does not mean fresh (an expired entry answers true)
     * and it does not mean complete (a video with one range cached answers
     * true). For "can I play this offline?" ask about coverage instead.
     *
     * A cancelled or failed whole-asset download leaves nothing behind, so it
     * answers false - the partial bytes are discarded rather than kept as an
     * entry that looks cached (docs/partial-bytes-cancellation-and-coverage.md).
     */
    bool has(const std::string& urlOrCacheKey);
    /**
     * Warm the cache with N URLs, low priority, fire-and-forget. See
     * {@link StrategyEngine::prefetch}: each item runs the full `get()` path
     * (idempotent cache-first, real key resolution, honors merged options),
     * `shared` merges into each item (item wins; `tags` unioned; `cacheKey`
     * per-item only), and `priority` defaults to `Low`.
     */
    void prefetch(const std::vector<PrefetchItem>& items,
                  const GetOptions& shared = {});
    void prefetch(const std::vector<std::string>& urls,
                  const GetOptions& shared = {});

    // Invalidation
    void invalidate(const std::string& cacheKey,
                    InvalidationMode mode = InvalidationMode::Hard);
    /**
     * Invalidate a known set of keys in one call, returning how many of them
     * had an entry. A hard pass deletes the bytes first and then drops every
     * row under one index lock, so readers never observe a half-applied batch.
     */
    int invalidateMany(const std::vector<std::string>& cacheKeys,
                       InvalidationMode mode = InvalidationMode::Hard);
    int invalidateByPattern(const std::string& pattern,
                            InvalidationMode mode = InvalidationMode::Hard);
    int invalidateByTag(const std::string& tag,
                        InvalidationMode mode = InvalidationMode::Hard);
    void clear();

    /**
     * Fetch the most recent version of a cached entry now, whatever its
     * strategy or TTL - see {@link StrategyEngine::revalidate} and
     * docs/revalidate-design.md. Blocks until the fetch settles.
     */
    RevalidateResult revalidate(const std::string& cacheKey, const RevalidateOptions& opts = {});

    // Negative cache (docs/negative-caching-design.md)

    /**
     * What is known about this key's failures, or `nullopt` if nothing is.
     *
     * Suppression is invisible by construction - no request leaves, no server
     * answers - so this is how a UI explains itself: `suppressUntil` turns a
     * dead icon into "unavailable, retrying in 2 min".
     */
    std::optional<FailureRecord> getFailure(const std::string& urlOrCacheKey) const;

    /**
     * Forget this key's failures, so the next request goes to the network
     * whatever the window said - the "try again" button. Returns false when
     * there was nothing to forget.
     */
    bool clearFailure(const std::string& urlOrCacheKey);

    /** Forget every failure record. Returns how many were dropped. */
    int clearFailures();

    // Streaming
    std::shared_ptr<StreamingSession> createStreamingSession(
        const std::string& cacheKey, const std::string& url,
        StreamingConfig config = {});

    /**
     * Feed-style prefetch: register `cacheKey` as a first-class cache entry (same
     * entry policy/storage shape as `createStreamingSession`) and warm just its
     * head - `bytes` (preferred) or `seconds` of the fromBytes - then forget it. No
     * live session is returned; the warm continues in the DownloadManager and a
     * later `createStreamingSession`/player for the same key resumes from the
     * cached head instantly.
     *
     * This is the native analogue of web `cache.stream()` called *without*
     * `attach()`: it always creates the cache entry (so the bytes are tracked
     * by eviction/TTL and the manifest/totalSize are written) - it never leaves
     * orphaned bytes. The difference from `createStreamingSession` is purely the
     * session lifecycle: this auto-releases its session once the head-warm is in
     * flight, rather than handing back a handle to keep open for playback.
     *
     * `bytes`/`seconds` override `config.prefetchBytes`/`prefetchSeconds`; if
     * all are 0 the entry is registered and only the cheap head probe runs.
     *
     * `variantPreference`/`maxBitrate` mirror {@link VariantSelector} as the
     * boundary-safe int pair (0 = highest, 1 = lowest, 2 = cap at `maxBitrate`
     * bits/sec). For an **adaptive** (`.m3u8`/`.mpd`) `url` the prefetch routes
     * to {@link warmVideoSection} on a detached background thread - warming the
     * selected rendition's segment window (`seconds`, or the whole video when
     * `0`) so the pre-warmed rendition matches the one the player's ABR cap
     * selects (warm⇄playback coherence, design §5). Ignored for progressive URLs.
     *
     * A progressive URL under a network-only strategy is not warmed at all:
     * nothing fetched may be kept, so there is nothing for playback to find.
     */
    void prefetchStream(const std::string& cacheKey, const std::string& url,
                        int64_t bytes = 0, int64_t seconds = 0,
                        StreamingConfig config = {},
                        int variantPreference = 0, int64_t maxBitrate = -1);

    /**
     * Block until the cache holds `[fromBytes, toBytes)` of `cacheKey`, then read
     * it. Only the cache: a network-only session's bytes are its own, read
     * with `readSessionBlocking`.
     */
    std::optional<std::vector<uint8_t>> readBlocking(
        const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000));

    // Zero-copy: blocks until range available, then copies via mmap into dest.
    int readBlockingInto(
        const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
        uint8_t* dest, size_t destSize,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000));

    /**
     * A player's read of what its own `session` streams. A network-only
     * session's bytes come from its memory buffer, any other session's from
     * the cache, exactly as `readBlocking(session.key(), ...)`. Players read
     * here so that another reader of the same key, on another strategy, keeps
     * reading the cache.
     */
    std::optional<std::vector<uint8_t>> readSessionBlocking(
        const StreamingSession& session, int64_t fromBytes, int64_t toBytes,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000));
    int readSessionBlockingInto(
        const StreamingSession& session, int64_t fromBytes, int64_t toBytes,
        uint8_t* dest, size_t destSize,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000));

    // Returns a long-lived mmap of the complete cached file for the given key.
    // The caller owns the MappedFile; the mapping stays valid until it is destroyed.
    // Returns nullopt if the key is unknown, incomplete, or the file cannot be mapped -
    // and when there is no file to map: segmented storage, or a storage adapter
    // that keeps no files (read those with readBlocking).
    std::optional<MappedFile> mapFile(const std::string& cacheKey);

    // Query & Audit
    struct CacheStats {
        int64_t totalSizeBytes = 0;
        int64_t maxSizeBytes = 0;
        int entryCount = 0;
        double usagePercent = 0;
        int activeDownloads = 0;
        int queuedDownloads = 0;
    };
    CacheStats stats() const;

    std::optional<CacheEntry> getMetadata(const std::string& cacheKey) const;
    /**
     * The cached asset's full size in bytes, -1 when unknown. A network-only
     * session's size is its own (`StreamingSession::totalSize`): the cached
     * copy may be another version of the asset.
     */
    int64_t getTotalSize(const std::string& cacheKey) const;
    std::vector<CacheEntry> listAll() const;
    std::vector<CacheEntry> listChunks(const std::string& cacheKey) const;
    std::vector<CacheEntry> listByTag(const std::string& tag) const;
    std::vector<ByteRange> getBufferedRanges(const std::string& cacheKey) const;

    CacheMetrics getMetrics() const;
    /** The cache-level strategy's type, as the strategy engine resolved it. */
    std::string strategy() const;
    void resetMetrics();

    /**
     * Reconcile the index against the disk. Runs on the calling thread, unlike the
     * automatic pass (`SyncConfig::onStartup`).
     *
     * `removeOrphans` is three-state, the same shape as a TTL: absent means
     * "whatever `SyncConfig::removeOrphanedFiles` says", which defaults to not
     * deleting. Pass a value to override the configuration for this one call.
     * The nullable default is what keeps a bare `sync()` honest for a host who
     * *did* configure deletion - a plain `false` default would quietly ignore them.
     */
    SyncResult sync(std::optional<bool> removeOrphans = std::nullopt);

    /**
     * Block until the automatic startup pass has finished, up to `timeoutMs`.
     * Returns false if it did not complete, including when none was configured.
     * Tests and diagnostics need this because `SyncConfig::onStartup` deliberately
     * returns from the constructor before the work is done.
     */
    bool waitForStartupSync(int64_t timeoutMs);

    // Events
    std::function<void()> on(EventType type, EventListener listener);

    /**
     * Flush coalesced index changes to the backing store NOW - the explicit
     * lifecycle durability point (persistence doc §5.6). C++ has no
     * `visibilitychange`; apps call this from their own lifecycle callbacks
     * (onPause / applicationDidEnterBackground). Clean shutdown already
     * flushes via the destructor.
     */
    void flushIndex();

    // Sweep & Activity
    void markActive();
    void pin(const std::string& cacheKey);
    void unpin(const std::string& cacheKey);
    /**
     * Change what eviction reclaims for an existing video entry.
     *
     * Returns false when the entry is missing, or when `Chunk` is asked for on
     * an entry whose bytes are stored whole. The storage shape is frozen at
     * first write, so accepting that would leave an entry that advertises
     * chunk-level reclaim while every chunk eviction frees nothing.
     */
    bool setVideoEvictionMode(const std::string& cacheKey, VideoShape mode);
    int runProactiveSweep();
    int runIdleSweep();
    int runBackgroundSweep();

    /**
     * Storage-pressure check (storage-pressure design §2.2). Pass the free
     * bytes of the volume holding the cache, or a NEGATIVE value to have the
     * cache measure it via the installed provider (std::filesystem::space on
     * basePath by default); `signalled = true` when the OS itself flagged low
     * storage (bypasses `thresholdBytes`). Returns bytes evicted. No-op
     * unless `storagePressure.enabled`.
     */
    int64_t checkStoragePressure(int64_t deviceFreeBytes, bool signalled = false);

    /**
     * Override the free-bytes probe used by the background poll (§2.3). The
     * default measures `std::filesystem::space(basePath)`; iOS installs
     * `volumeAvailableCapacityForImportantUsage` instead (includes
     * system-purgeable space). A negative answer means unknown and is never
     * pressure. An empty function restores the default. It is
     * called from the background poll, so it must answer quickly and must not
     * call back into the cache.
     */
    void setDeviceFreeBytesProvider(std::function<int64_t()> provider);

    // Downloads

    /**
     * Stop the download for `cacheKey`, unconditionally.
     *
     * This is the imperative form: it aborts the transfer and discards its
     * partial bytes even when other `get()` callers are still waiting on them,
     * and they receive a cancelled result. That is deliberate - a caller
     * reaching for `cache.cancelDownload(url)` is making a statement about the
     * download, not about their own interest in it. The form that expresses
     * waning interest is the two-argument overload below, which is what an
     * SDK's `handle.cancel()` uses.
     */
    void cancelDownload(const std::string& cacheKey);

    /**
     * Withdraw one caller's interest in `cacheKey`, identified by the `requestId`
     * that caller passed in its {@link GetOptions}, and stop the download only
     * if nobody else is waiting on it.
     *
     * K concurrent `get()` calls for one key share a single transfer. Without an
     * identity, "cancel" can only mean "cancel the key", so closing one screen
     * would abandon the same image in the nav bar and the menu - and, since a
     * cancelled whole-asset transfer discards its bytes, make them refetch from
     * zero. With one, the transfer survives until its last interested caller
     * lets go, at which point this behaves exactly like the single-argument form
     * above: abort, discard, and emit `DownloadCancelled`. A non-final cancel
     * emits nothing, because from the cache's point of view nothing happened.
     *
     * A `requestId` of 0, an unrecognised id with no other callers registered,
     * and a key with no registered callers at all (a `prefetch`-driven or
     * `enqueue`-driven download) all fall through to the unconditional
     * behaviour. An in-flight `prefetch()` counts as an interested caller, so it
     * holds a download up against handle cancels for as long as it runs.
     */
    void cancelDownload(const std::string& cacheKey, uint64_t requestId);

    void cancelAllDownloads();
    void setPriority(const std::string& cacheKey, DownloadPriority priority);

    // Subsystem access (for platform bindings)
    RangeStore& rangeStore();
    /**
     * Layer-2 composite/member store (HLS/DASH + byte-range `get`). Built on the
     * same {@link RangeStore}; see {@link CompositeStore}. One per cache.
     */
    CompositeStore& compositeStore();

    /**
     * Build a per-video {@link VideoMemberStore} bound to this cache's
     * composite/range storage, HTTP client and signed-URL policy. One instance
     * per video (per manifest parent key) - the HLS/DASH adapters and the iOS
     * `HlsProxyServer` create one to read/write/fetch segments as members.
     *
     * The returned store references cache-owned subsystems (`compositeStore()`,
     * `rangeStore()`, the platform HTTP client), so it MUST NOT outlive this
     * `MediaCache`.
     *
     * Signed-URL fallback: if `config.resolveSignedUrl` is unset, the cache-level
     * resolver (`MediaCacheConfig::resolveSignedUrl`) is inherited - same 3-tier
     * inheritance as `get()`/`stream()` (per-call > member-store > cache config).
     */
    std::unique_ptr<VideoMemberStore> createVideoMemberStore(
        VideoMemberStoreConfig config);

    /** Outcome of {@link warmVideoSection}. `error` is empty on success. */
    struct WarmSectionResult {
        std::string parentCacheKey;   // single composite entry the members live under
        std::string format;      // "hls" | "dash" | "" (unresolved)
        int membersWarmed = 0;   // segments/keys/init successfully materialised
        int membersFailed = 0;   // members that failed to fetch (best-effort)
        std::string error;       // non-empty only on a hard failure
    };

    /**
     * Which rendition {@link warmVideoSection} materialises - the boundary-safe
     * (no std::function) subset of the web `VariantSelector`. The JS predicate
     * form stays web-only; native exposes the declarative selectors that cross
     * the C / FFI / bridge boundary.
     */
    enum class VariantPreference {
        Highest = 0,  // highest bitrate (default; also the web "auto")
        Lowest = 1,   // lowest bitrate (smallest offline footprint)
        BitrateCap = 2,  // highest variant at or below `maxBitrate` (else lowest)
    };
    struct VariantSelector {
        VariantPreference preference = VariantPreference::Highest;
        // bits/sec ceiling; honoured only when `preference == BitrateCap`.
        int64_t maxBitrate = -1;
    };

    /**
     * Warm a **time section** of an HLS/DASH video into a single composite entry
     * via `store`. The native mirror of the web `get()/prefetch()` composite
     * path (`packages/media-cache/src/video/manifest-plan.ts`):
     *
     *   1. fetch+cache the master manifest as a member (`note()`s the parent key);
     *   2. detect HLS vs DASH (content-type → extension);
     *   3. pick a variant/representation per `variant` (default highest-bitrate;
     *      also `Lowest` or a `BitrateCap` ceiling) and fetch its media
     *      playlist (HLS) - the cache never plays, it only materialises members;
     *   4. window the variant's segments to `[fromSeconds, toSeconds)` (boundaries snap
     *      outward to whole segments; `fromSeconds < 0` / `toSeconds <= fromSeconds` warms
     *      the whole video), always including the init/map segment and each
     *      distinct AES key once;
     *   5. `fetchThrough` every planned member into `store` (honours strategy +
     *      signed-URL re-sign; best-effort - a single bad member is counted in
     *      `membersFailed`, not fatal).
     *
     * The bytes never leave native: a later player or `get({ range })` for the
     * same video reuses these members. Returns a soft result (no `error`, zero
     * members) when `manifestUrl` is not a reachable HLS/DASH manifest.
     */
    WarmSectionResult warmVideoSection(VideoMemberStore& store,
                                       const std::string& manifestUrl,
                                       double fromSeconds, double toSeconds,
                                       VariantSelector variant);
    // Convenience overload - defaults to the highest-bitrate variant (the JS
    // "auto"). Split from the selector form because a `= {}` default argument
    // can't reference VariantSelector's in-class member initializers here.
    WarmSectionResult warmVideoSection(VideoMemberStore& store,
                                       const std::string& manifestUrl,
                                       double fromSeconds = -1.0,
                                       double toSeconds = -1.0);
    CacheIndex& index();
    DownloadManager& downloadManager();
    BlockingReader& blockingReader();
    EventEmitter& eventEmitter();
    TeeBuffer& teeBuffer();
    const VideoPrefetchDefaults& videoPrefetchDefaults() const { return config_.videoPrefetch; }
    const RetryPolicy& retryPolicy() const { return config_.retryPolicy; }
    const NegativeCachePolicy& negativeCachePolicy() const { return config_.negativeCache; }
    /** The request's `maxInMemoryBodyBytes` when it sets one, else this cache's. */
    int64_t maxInMemoryBodyBytes(const GetOptions& opts) const;

    /**
     * Subscription-driven producer-cadence override (design §10). `kind`
     * selects the stream: 0 = DownloadProgress (routes to the DownloadManager),
     * 1 = CacheProgress (streamed writes). `key == "*"` sets a global floor for
     * that kind; a negative interval/minBytes inherits the configured default.
     * The JS layer computes the min across live subscribers and pushes the
     * resolved value; `clearProgressCadence` removes it. See the C ABI
     * `mc_set_progress_cadence` / `mc_clear_progress_cadence`.
     */
    enum class ProgressKind { Download = 0, Cache = 1 };
    void setProgressCadence(ProgressKind kind, const std::string& cacheKey,
                            int intervalMs, int64_t minBytes);
    void clearProgressCadence(ProgressKind kind, const std::string& cacheKey);

private:
    // Builds the streaming session for `cacheKey`/`url`: signed-URL resolve, entry
    // registration (TTL/tags/pinned/priority/granularity/storage-mode) and
    // construction - everything `createStreamingSession` does *except* kicking
    // the head-warm. Shared by `createStreamingSession` and `prefetchStream`,
    // which differ only in how they drive/own the prefetch afterwards.
    // Resolves the effective prefetch bytes/seconds (session override over the
    // cache-level `VideoPrefetchDefaults`) into the out-params.
    std::shared_ptr<StreamingSession> makeStreamingSession(
        const std::string& cacheKey, const std::string& url, StreamingConfig config,
        int64_t& outPrefetchBytes, int64_t& outPrefetchSeconds);

    // Upsert + stamp the parent CacheEntry for a VideoMemberStore when its
    // first member is materialised - the native mirror of the web composite
    // `onParent` hook. Applies the config's request defaults (TTL/tags/pin/
    // priority/retry/credentials/headers/strategy) through the same
    // `applyRequestDefaultsToEntry` path get()/stream() use, so the video obeys
    // the 3-tier (per-call > entry > cache config) inheritance model.
    void applyVideoParentEntry(const std::string& parentCacheKey,
                               const std::string& url,
                               const VideoMemberStoreConfig& config);

    // Coverage hook for composite parents: keeps cachedBytes in step with
    // Layer-1 coverage AND maintains the parent's packed chunk table (design §6 /
    // §8.1) incrementally - a write upserts one ChunkMeta, an evict drops it.
    // No-op until the parent entry is registered (first member write registers it
    // via applyVideoParentEntry, which seeds the table from current members).
    void onCompositeCoverageChanged(const std::string& parentCacheKey,
                                    const CoverageChange& change);

    // Emit the first-class CacheProgress event for `cacheKey` after a streamed write
    // grew coverage by `[fromBytes, fromBytes+rangeLength)`. Gated on a live
    // `CacheProgress` listener and coalesced per key by `cacheProgressIntervalMs`
    // / `cacheProgressMinBytes` (config), so it stays cheap under high chunk
    // rates. The terminal state (cachedBytes >= totalSize) always flushes. Cheap
    // no-op when nobody is subscribed. The full merged buffered range set is
    // attached to the payload only when a subscriber for `cacheKey` asked for ranges
    // (see EventEmitter::cacheKeyWantsRanges) - otherwise scalars + delta only.
    void maybeEmitCacheProgress(const std::string& cacheKey,
                                int64_t fromBytes, int64_t rangeLength);

    // Shared put helpers (used by both `put()` and `putFromPath()`).
    std::string resolvePutCacheKey(const std::string& urlOrEmpty,
                              const GetOptions& opts);
    void finaliseStoredEntry(const std::string& cacheKey,
                             const std::string& urlOrEmpty,
                             int64_t storedBytes,
                             const GetOptions& opts,
                             const std::string& resolvedFilename);

    MediaCacheConfig config_;

    // Constructed first, so that anything failing later in the constructor has
    // somewhere to say so.
    std::shared_ptr<log::LogTarget> logTarget_;
    log::Logger log_;
    std::chrono::steady_clock::time_point createdAt_;

    // Bytes streamed since the last inline size-limit enforcement. Streamed
    // writes fire per-chunk; we coalesce enforcement to once per ~chunk of new
    // data (see setDataWrittenCallback) instead of scanning the index on every
    // write. Loss-tolerant: a missed reset just enforces a little early/late.
    std::atomic<int64_t> streamBytesSinceEnforce_{0};

    // Per-key emit-side coalescer for the CacheProgress event. Throttles by
    // `cacheProgressIntervalMs` / `cacheProgressMinBytes`; terminal always
    // flushes. Shared implementation with the DownloadManager's download-progress
    // coalescer (progress_gate.h). A streaming app touches only its in-flight
    // keys; entries clear on terminal.
    ProgressGate cacheProgressGate_;
    // Subscription-driven per-key CacheProgress cadence overrides (design §10).
    ProgressCadence cacheProgressCadence_;

    // Detached `prefetchStream` sessions, kept alive only until their head-warm
    // chain finishes enqueuing (the session's `startPrefetch` onComplete erases
    // itself here). Keyed by raw pointer so the same key can warm concurrently.
    // Declared before `downloads_` so it outlives the DownloadManager during
    // teardown: a completion guard firing while pending callbacks are destroyed
    // still finds this map/mutex alive.
    std::mutex detachedPrefetchMutex_;
    std::unordered_map<StreamingSession*, std::shared_ptr<StreamingSession>>
        detachedPrefetches_;

    // Route an adaptive (HLS/DASH) `prefetchStream` to warmVideoSection on a
    // detached thread, honouring the requested rendition. Returns false for a
    // non-adaptive URL (caller falls through to the progressive head-warm).
    // The spawned warm holds a member store referencing cache-owned subsystems,
    // so the destructor waits (via warmCv_) for all in-flight warms to drain
    // before those subsystems are torn down.
    bool tryPrefetchAdaptiveSection(const std::string& cacheKey,
                                    const std::string& url,
                                    const StreamingConfig& config,
                                    VariantSelector variant);
    std::mutex warmMutex_;
    std::condition_variable warmCv_;
    int inflightPrefetchWarms_ = 0;
    bool shuttingDownWarms_ = false;

    /** Index lookup for `has()`: an entry exists and is not a coverage stub. */
    bool hasRealEntry(const std::string& cacheKey) const;

    // ── Synchronous-operation teardown barrier ─────────────────────────────
    // Binding layers (RN / Flutter / Capacitor on Android + iOS, and the C
    // ABI) routinely call get() / put() / has() / readBlocking() /
    // warmVideoSection() / prefetchStream() on their own worker threads or GCD
    // queues while holding only a raw pointer to this cache. If the host frees
    // the cache (delete / destroyCache / dictionary drop) while such a call is
    // still on the wire, the native call dereferences freed subsystems - a
    // use-after-free (the crash the Android Kotlin `backgroundJob` drain
    // fixed, here at the shared-core layer so every binding is covered).
    // `inflightOps_` counts in-flight synchronous public calls; `~MediaCache`
    // cancels downloads (to unblock any leader parked on a fetch) and waits
    // for the count to reach zero before tearing subsystems down.
    std::mutex opsMutex_;
    std::condition_variable opsCv_;
    int inflightOps_ = 0;
    // RAII counter for the barrier above - one instance per guarded method.
    class OpGuard {
    public:
        explicit OpGuard(MediaCache& cache);
        ~OpGuard();
        OpGuard(const OpGuard&) = delete;
        OpGuard& operator=(const OpGuard&) = delete;
    private:
        MediaCache& cache_;
    };

    std::unique_ptr<CachePluginRegistry> pluginRegistry_;
    std::unique_ptr<EventEmitter> events_;
    std::unique_ptr<CacheIndex> index_;
    // Folds RangeStore per-key coverage into the index record (design §6.5 / p8).
    // Declared after index_ and before store_ so it outlives store_ (which calls
    // it) and is destroyed before index_ (which it references).
    std::unique_ptr<IRangeIndexStore> coverageStore_;
    // Folds composite member-map + signed-URL sidecars into the index record
    // (design §6.5 / p8). Same lifetime ordering rationale as coverageStore_.
    std::unique_ptr<IMetadataStore> metadataStore_;
    std::unique_ptr<RangeStore> store_;
    std::unique_ptr<CompositeStore> composite_;
    std::unique_ptr<TeeBuffer> teeBuffer_;
    // The bytes of network-only streaming sessions, by key. Held weakly; the
    // sessions own them.
    std::unique_ptr<SessionBuffers> sessionBuffers_;
    std::unique_ptr<DownloadManager> downloads_;
    std::unique_ptr<EvictionManager> eviction_;
    std::unique_ptr<InvalidationEngine> invalidation_;
    std::unique_ptr<StrategyEngine> strategy_;
    std::unique_ptr<BlockingReader> reader_;
    std::unique_ptr<MetricsCollector> metrics_;
    std::unique_ptr<CacheSyncEngine> sync_;
    std::unique_ptr<HlsManager> hls_;
    std::unique_ptr<DashManager> dash_;
};

}  // namespace mediacache
