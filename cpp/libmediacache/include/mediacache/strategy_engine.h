#pragma once
#include "cache_index.h"
#include <cstdint>
#include "logging.h"
#include "download_manager.h"
#include "event_emitter.h"
#include "retry_policy.h"
#include "strategy_types.h"
#include "scalar_config.h"
#include <chrono>
#include <condition_variable>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <functional>
#include <unordered_map>
#include <utility>
#include <vector>

namespace mediacache {

class RangeStore;
class EvictionManager;
class CachePluginRegistry;
struct PluginContext;
class ICacheStrategy;
class StrategyHandler;
class StrategyRegistry;

struct SignedUrlResult {
    std::string url;
    int64_t expiresAt = 0;  // epoch ms, 0 = unknown
};

using SignedUrlResolver = std::function<SignedUrlResult(const std::string& cacheKey)>;

constexpr int64_t kTtlUnset = -1;

/**
 * Does this TTL name a lifetime? Only 0 ("expire immediately") and positives
 * do. Every negative means "not specified" - kTtlUnset is simply the canonical
 * spelling of it, since bindings with no way to express absent send -1. Ask
 * this rather than comparing against kTtlUnset, so that a stray -2 from a
 * caller's arithmetic inherits the default instead of quietly backdating an
 * entry's expiry.
 */
constexpr bool ttlIsSet(int64_t ttl) { return ttl >= 0; }

/**
 * stale-if-error (RFC 5861) encoding, shared by the per-request override and
 * the cache-level setting:
 *   kStaleIfErrorUnset (-2)     - per-request only: fall through to config,
 *   kStaleIfErrorUnlimited (-1) - serve expired fallbacks with no time bound,
 *   0                           - never serve expired content,
 *   >0                          - serve only within N seconds past expiresAt.
 */
constexpr int64_t kStaleIfErrorUnset = -2;
constexpr int64_t kStaleIfErrorUnlimited = -1;

struct TtlResult {
    int64_t ttl = kTtlUnset;
    int64_t swrSeconds = -1;  // stale-while-revalidate window (seconds); -1 = not present
    bool stale = false;
};

struct GetOptions {
    /**
     * Strategy type for this request (`CacheStrategy::NetworkFirst`, or a
     * custom type). Empty = unset: the type stored on the entry, then the
     * cache-level strategy. An explicit type nothing provides fails the
     * request with `UNKNOWN_STRATEGY`.
     */
    std::string strategy;
    /**
     * One-off options for `strategy` - a fresh instance is built for this
     * request only; the registered one is untouched. Never persisted.
     */
    ScalarConfig strategyConfig;
    int64_t ttl = kTtlUnset;  // -1 = use server headers, 0 = expire immediately, >0 = seconds
    std::vector<std::string> tags;
    DownloadPriority priority = DownloadPriority::Normal;
    /**
     * True when the caller explicitly set `priority`; false means "fall
     * through to the entry" - `Normal` doubles as the unset value otherwise.
     */
    bool prioritySet = false;
    std::string cacheKey;
    std::unordered_map<std::string, std::string> headers;
    bool ignoreServerHeaders = false;
    /** Tristate marker for `ignoreServerHeaders`: -1 unset, 0 false, 1 true. */
    int ignoreServerHeadersTri = -1;
    SignedUrlResolver resolveSignedUrl;
    bool pinned = false;
    int includeQueryString = -1;  // -1 = use config default, 0 = false, 1 = true
    /** Optional per-request retry override. When set, replaces the cache-level
     *  policy for this request. Host SDKs perform cache↔item shallow-merge
     *  before populating this field, so the engine sees a fully-resolved
     *  policy (all defaults filled in). */
    std::optional<RetryPolicy> retry;
    /** Per-request transport timeouts; unset fields inherit the cache config. */
    TransportTimeouts timeouts;
    /** Optional per-request negative-cache override. Resolved by host SDKs the
     *  same way `retry` is, so the engine sees a fully-populated policy.
     *
     *  `{ consult = false }` is the escape hatch behind a user-facing "try
     *  again" button: it bypasses an active suppression window for one request
     *  without erasing the history that justified it. That is also why the
     *  policy is never persisted on the entry - doing so would turn a one-shot
     *  bypass into a permanent per-asset opt-out. */
    std::optional<NegativeCachePolicy> negativeCache;
    /** Credentials mode ("include" | "omit" | "same-origin"). Empty = unset. */
    std::string credentials;
    /** Naming strategy ("original" | "uuid"). Empty = unset. */
    std::string naming;
    /** Optional filename override for the storage adapter. Empty = unset. */
    std::string filename;
    /** Optional version stamp persisted on the entry. Empty = unset. */
    std::string version;
    /**
     * Optional **byte** range for a slice `get()` (design §4j/§5c "easy half").
     * Both `-1` (default) = whole-resource get. When set
     * (`toBytes > fromBytes >= 0`), `get()` routes into the composite **offset
     * path** instead of the whole-file strategy methods: it serves the slice
     * from cached bytes, gap-fills only the missing sub-ranges over a ranged
     * HTTP request, persists them under the same parent key (so a warmed section
     * is replayable / offline), and resolves to just the requested bytes. End is
     * exclusive. Seconds→segments stays gated on native manifest parsing
     * (Phase 3-4), so only byte ranges are honoured here.
     */
    int64_t fromBytes = -1;
    int64_t toBytes = -1;
    /**
     * Optional **seconds** window for a slice `get()` of a progressive
     * (single-file) MP4. Both `-1` (default) = unset. When set
     * (`toSeconds > fromSeconds >= 0`) and no byte range is given, `get()`
     * probes the head, locates + parses the `moov`, converts the window to a
     * byte range via `resolvePrefetchSecondsToBytes` (keyframe-agnostic
     * proportional estimate, mirroring the JS core), and then runs the normal
     * byte `getRange`. Unresolvable (non-MP4 / no reachable moov / cache-only
     * miss) → soft miss (empty result, no error - the web `null`). HLS/DASH
     * seconds→segments is handled at the manifest layer, not here.
     */
    double fromSeconds = -1;
    double toSeconds = -1;
    /**
     * Per-request stale-if-error override - see {@link kStaleIfErrorUnset}
     * for the encoding. Default: unset (use the cache-level setting).
     */
    int64_t staleIfError = kStaleIfErrorUnset;
    /**
     * Per-request cap on a body held in memory, in bytes - see
     * `MediaCacheConfig::maxInMemoryBodyBytes`. <= 0 = unset (the cache-level
     * setting).
     */
    int64_t maxInMemoryBodyBytes = 0;
    /**
     * Opaque per-call identity, minted by the SDK that owns the handle, so that
     * cancelling can be refcounted: K concurrent callers share one download, and
     * `cancelDownload(key, requestId)` only aborts it once the last of them has
     * let go. Without an id, cancel can only be keyed on the cache key, which
     * means one caller's cancel stops the download for everyone sharing it.
     *
     * `0` (the default) means "no identity", and it is not a degraded case - it
     * is what a participant that has no handle to cancel with should use.
     * `prefetch()` fetches with `0` and therefore holds the download up for as
     * long as it runs, which is the intended behaviour: a prefetch is a
     * standing request for those bytes that no visible consumer's cancel should
     * be able to abandon. The engine still counts such a caller; it just has no
     * way to name it in a cancel.
     *
     * Ids need not be globally unique - the registry is a multiset, and a cancel
     * removes one occurrence - so two SDK layers minting from separate counters
     * (a JS bridge and the native SDK under it) cannot cancel each other's
     * callers by accident. Uniqueness only buys precision about *which* caller
     * left, and the refcount holds either way.
     */
    uint64_t requestId = 0;
};

/**
 * Default cap on a body held in memory: a network-only result (nothing may be
 * written, so an unbounded body would be an unbounded allocation), a
 * network-only video's buffered window, and the bytes a host bridge copies out
 * for a stored body that has no file. Video belongs on `stream()`, large files
 * on `network-first`.
 */
inline constexpr int64_t kDefaultMaxInMemoryBodyBytes = 100LL * 1024 * 1024;

struct GetResult {
    /**
     * Path of the stored bytes. Empty when there is no file: a network-only
     * result (see `body`), or stored bytes with no single file behind them -
     * segmented storage, or a storage adapter that keeps no files. Those are
     * read through the cache by key (`readBlocking`), never copied out.
     */
    std::string uri;
    bool fromCache = false;
    int64_t sizeBytes = 0;
    std::string cacheKey;
    /**
     * The bytes of a result that was never stored - a network-only get, whole
     * or ranged - held in memory instead of a file. Null otherwise. Shared, so
     * a copied result is cheap and the bytes live as long as any holder.
     */
    std::shared_ptr<const std::vector<uint8_t>> body;
    std::string error;
    /**
     * Stable code for a failure; empty on success and for failures that only
     * have a message. `"REQUEST_SUPPRESSED"` means the negative cache answered
     * from a remembered failure and **no request was made** - host SDKs map it
     * to their typed error so a caller can tell "this failed" from "we did not
     * even ask"; `getFailure(key)` has the detail, including when the asset
     * will next be probed. The strategy layer adds `UNKNOWN_STRATEGY`,
     * `STRATEGY_RESULT_INVALID` and `DEADLINE_EXCEEDED`.
     */
    std::string errorCode;
    /**
     * The get failed and a plugin answered it with another stored entry
     * (`PluginContext::cacheMatch` in `handlerDidError`): `cacheKey` is that
     * entry's, not the one requested, and `error` is empty. The failure it
     * stands in for is logged as `plugin.fallback_served`.
     */
    bool fromFallback = false;
};

/** What an explicit {@link StrategyEngine::revalidate} did (docs/revalidate-design.md). */
enum class RevalidateStatus {
    Updated,      // the origin sent a new body; it replaced the cached one
    NotModified,  // 304; the cached bytes stand and their freshness was renewed
    Failed,       // no entry, no URL, or the fetch failed - see `error`/`errorCode`
    Unsupported,  // partial, video or composite entry; nothing was fetched
};

struct RevalidateOptions {
    /** Skip the conditional request and download the whole body again. */
    bool force = false;
};

struct RevalidateResult {
    RevalidateStatus status = RevalidateStatus::Failed;
    std::string cacheKey;
    /** Bytes now cached for the entry (Updated / NotModified). */
    int64_t sizeBytes = 0;
    /** Path of the stored bytes when they live in one file (Updated / NotModified). */
    std::string uri;
    std::string error;
    /** `ENTRY_NOT_FOUND`, `NO_SOURCE_URL`, `REQUEST_SUPPRESSED`, ... (Failed). */
    std::string errorCode;
    /** `partial`, `video`, `composite` or `member` (Unsupported). */
    std::string reason;
};

/** Wire name of a status: `updated`, `not-modified`, `failed`, `unsupported`. */
const char* revalidateStatusName(RevalidateStatus status);

/**
 * One entry in a {@link StrategyEngine::prefetch} batch - a URL plus its own
 * per-URL {@link GetOptions}. This is the canonical prefetch shape and the only
 * form that can carry a per-URL `cacheKey` (a batch's shared options can't set a
 * `cacheKey` - every URL would collide onto the same key). Per-item options are
 * merged over the batch's `shared` options (item wins per field; `tags` are
 * unioned; `cacheKey` comes only from the item). `optionsSet == false` means
 * "inherit shared/cache defaults wholesale" (the `string[]` sugar sets this).
 */
struct PrefetchItem {
    std::string url;
    GetOptions options;
    bool optionsSet = false;
};

class StrategyEngine {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log);
    StrategyEngine(CacheIndex& index, RangeStore& store,
                   DownloadManager& downloads, EvictionManager& eviction,
                   EventEmitter* events = nullptr);

    /**
     * Public, side-effect-free key resolver. Mirrors the JS
     * `resolveCacheKey()` helper: explicit `opts.cacheKey` wins, otherwise
     * the URL is normalised honouring `opts.includeQueryString` (with the
     * cache-level default as fallback). Used by SDK Handle facades that
     * need to know the cache key *before* dispatching a fetch - e.g. to
     * register `onForCacheKey` listeners without a race.
     */
    std::string resolveCacheKey(const std::string& url, const GetOptions& opts) const {
        return resolveKey(url, opts);
    }

    GetResult get(const std::string& url, const GetOptions& opts = {});

    void getAsync(const std::string& url, const GetOptions& opts,
                  std::function<void(GetResult)> onComplete,
                  std::function<void(std::string error)> onError = nullptr);

    /**
     * Teardown barrier for the detached `getAsync`/`prefetch` worker threads.
     * Stops admitting new async work, then blocks until every already-spawned
     * detached thread has returned. Called by `~MediaCache` (before the
     * subsystems those threads reference are destroyed) so a `prefetch()`
     * still in flight when the cache is freed can't run `get()` against
     * half-destroyed state - the native analogue of the Kotlin binding's
     * `backgroundJob.cancelAndJoin()`. Idempotent.
     */
    void stopAsync();

    /**
     * Warm the cache with N URLs, low priority, fire-and-forget.
     *
     * Each item runs the full {@link get} path on a detached thread: it resolves
     * the real cache key (honoring per-item `cacheKey` / `includeQueryString` /
     * signed-URL resolver), runs **cache-first by default → idempotent** (fresh
     * entries are skipped), honors the merged {@link GetOptions}, and never
     * throws per item. `shared` is merged into each item (item wins per field;
     * `tags` unioned; `cacheKey` is taken only from the item - a `cacheKey` on
     * `shared` is ignored). `priority` defaults to `Low` when unset on both.
     */
    void prefetch(const std::vector<PrefetchItem>& items,
                  const GetOptions& shared = {});
    void prefetch(const std::vector<std::string>& urls,
                  const GetOptions& shared = {});

    /**
     * Fetch the most recent version of a cached whole-file entry, whatever its
     * strategy - cache-only included. Sends the entry's validators unless
     * `opts.force`, so a 304 renews the entry and a 200 replaces it. Joins an
     * in-flight download for the key rather than starting a second one, and is
     * subject to the negative cache like any fetch.
     *
     * The old bytes survive a 304 and any failure before the new body starts;
     * a failure mid-body drops the entry, exactly as a failed `get()` refetch
     * does. Partial, video and composite entries answer `Unsupported`.
     */
    RevalidateResult revalidate(const std::string& cacheKey, const RevalidateOptions& opts = {});

    /**
     * Withdraw one caller's interest in an in-flight shared fetch, and report
     * whether that leaves nobody who still wants it.
     *
     * K concurrent `get()` calls for one key share a single download
     * (`fetchAndStore`'s leader gate). Cancellation is therefore not simply
     * "stop this key": the caller who cancels is one of K, and the other K-1 are
     * still waiting for those bytes. This drops the entry matching `requestId`
     * and returns true only when the key has no interested callers left, which
     * is the point at which the transfer may actually be aborted.
     *
     * Returns true when `requestId` is 0 (no identity to withdraw - the caller
     * is asking for the unconditional behaviour), and true when the id is not
     * registered *and* nothing else is, which covers a double cancel, a handle
     * cancelled after its `get()` already returned, and a download that was
     * started by `enqueue`/prefetch rather than a `get()`. It returns false -
     * meaning "leave the download alone" - only when there is a live caller
     * other than the one withdrawing.
     */
    bool withdrawCaller(const std::string& cacheKey, uint64_t requestId);

    /**
     * Drop every registered caller for `cacheKey`, for the force-cancel path
     * (`cancelDownload(key)` with no id, teardown, `clear()`). Leaves the
     * registry in the state a fresh key would be in, so a subsequent `get()`
     * registers cleanly.
     */
    void withdrawAllCallers(const std::string& cacheKey);

    /**
     * The cache-level strategy plus the `strategies` list - descriptors
     * configured once, so a bare type resolves to the same options wherever it
     * is referenced. Resolution order is in {@link StrategyRegistry}.
     */
    void setStrategies(const StrategyDescriptor& cacheLevel,
                       const std::vector<StrategyDescriptor>& strategies = {});
    void setStrategy(const std::string& type) { setStrategies({type, {}}); }
    /** The cache-level strategy's type. */
    std::string strategy() const;
    /** The streaming behaviour of `type` on this cache (empty = cache-level). */
    StreamingBehaviour streamingBehaviourFor(const std::string& type) const;
    void setTtl(int64_t seconds);
    void setIgnoreServerHeaders(bool ignore);
    /**
     * Cache-level stale-if-error (RFC 5861) setting - may an EXPIRED entry be
     * served as a last resort after a failed network attempt? Applies to
     * cache-first, network-first, and the too-stale SWR branch; cache-only is
     * exempt (it never attempts the network). Encoding: see
     * {@link kStaleIfErrorUnlimited} (default) / 0 = never / >0 = seconds.
     */
    void setStaleIfError(int64_t value);
    /** Largest body held in memory; a network-only get over it fails. <= 0 = default. */
    void setMaxInMemoryBodyBytes(int64_t bytes);
    int64_t maxInMemoryBodyBytes() const { return maxInMemoryBodyBytes_.load(); }
    /** The request's own cap when it sets one, else the cache-level one. */
    int64_t maxInMemoryBodyBytes(const GetOptions& opts) const {
        return opts.maxInMemoryBodyBytes > 0 ? opts.maxInMemoryBodyBytes : maxInMemoryBodyBytes();
    }
    void setIncludeQueryString(bool include);
    void setResolveSignedUrl(SignedUrlResolver resolver);
    /**
     * Cache-level retry policy. Mirrors the policy handed to the
     * {@link DownloadManager} so the leader can reason about the *effective*
     * policy for a request - specifically, to fail a reused signed URL fast on
     * a 403 (so the single free re-resolve fires) without spending the retry
     * budget on the dead signature. Per-request / per-entry overrides still win.
     */
    void setRetryPolicy(const RetryPolicy& policy);
    void setNegativeCachePolicy(const NegativeCachePolicy& policy);

    /**
     * What is known about this key's failures, or `nullopt` if nothing is.
     *
     * Suppression is invisible by construction - no request leaves, no server
     * answers - so this is how a UI explains itself: `suppressUntil` turns a
     * dead icon into "unavailable, retrying in 2 min".
     */
    std::optional<FailureRecord> getFailure(const std::string& cacheKey) const;

    /**
     * Forget this key's failures, so the next request goes to the network
     * whatever the window said. Returns false when there was nothing to forget.
     */
    bool clearFailure(const std::string& cacheKey);

    /** Forget every failure record. Returns how many were dropped. */
    int clearFailures();
    /**
     * Cache-level default {@link NamingStrategy} as a string -
     * `"original"` (URL basename, default) or `"uuid"`.
     * Per-call `GetOptions::naming` always wins; this is the fallback.
     * Drives the filename written to disk on the download-completion path
     * so cached entries on `get()` follow the same naming as `put()`.
     */
    void setNaming(const std::string& naming);
    /** Non-owning pointer; the MediaCache owns the registry. Pass nullptr
        to detach (e.g. during teardown). */
    void setPluginRegistry(CachePluginRegistry* plugins);

private:
    friend class StrategyHandler;

    log::Logger log_;

    /// Emits the CacheHit/CacheMiss event and its log record together, so the
    /// two channels can never drift apart.
    void reportHit(const std::string& cacheKey, int64_t bytes,
                   std::chrono::steady_clock::time_point startedAt);
    void reportMiss(const std::string& cacheKey);
    CacheIndex& index_;
    RangeStore& store_;
    DownloadManager& downloads_;
    EvictionManager& eviction_;
    EventEmitter* events_ = nullptr;
    CachePluginRegistry* plugins_ = nullptr;
    /** Replaced wholesale by `setStrategies`, so readers take a copy of the pointer. */
    std::shared_ptr<StrategyRegistry> strategies_;
    mutable std::mutex strategiesMutex_;
    std::shared_ptr<StrategyRegistry> strategyRegistry() const;
    int64_t ttl_ = kTtlUnset;
    int64_t staleIfError_ = kStaleIfErrorUnlimited;
    std::atomic<int64_t> maxInMemoryBodyBytes_{kDefaultMaxInMemoryBodyBytes};
    bool ignoreServerHeaders_ = false;
    bool includeQueryString_ = true;
    std::string naming_ = "original";
    SignedUrlResolver resolveSignedUrl_;
    RetryPolicy retryPolicy_;
    NegativeCachePolicy negativeCache_;

    // ── Negative cache (docs/negative-caching-design.md) ───────────────
    // Three touch points, all on the network-going paths: consult before a
    // fetch, fold a terminal failure in after one, clear the record when the
    // asset comes back. Nothing here schedules anything - a suppression window
    // is a stored timestamp, noticed only when someone asks.

    /** The policy in force for a request: its override, else the cache's. */
    const NegativeCachePolicy& negativeCacheFor(const GetOptions& opts) const;

    /**
     * A remembered failure still in force, or `nullopt`. Emits the event and
     * bumps the hit counter as a side effect, so calling it *is* the
     * suppression - callers turn the result into their own failed `GetResult`.
     */
    std::optional<FailureRecord> consultNegativeCache(const std::string& cacheKey,
                                                      const GetOptions& opts);

    /** The failed `GetResult` a suppressed request resolves to. */
    static GetResult suppressedResult(const std::string& cacheKey, const FailureRecord& record);

    /**
     * Fold a *terminal* failure into the record for this key - one call per
     * request that gave up, never per retry attempt. `responseHeaders` lets the
     * origin's own `Retry-After` / `Cache-Control` set the window.
     */
    void rememberFailure(const std::string& cacheKey, const std::string& url, const GetOptions& opts,
                         int httpStatus, const std::string& errorMessage,
                         const std::unordered_map<std::string, std::string>& responseHeaders);

    /** Forget this key's failures - the asset answered, so the history is void. */
    void clearFailureFor(const std::string& cacheKey);

    /**
     * Enforce `maxEntries` and the retention sweep. Called after a record is
     * written, which is the only cadence this needs: these rows free no bytes,
     * so they are invisible to the byte budget that bounds everything else, and
     * a record nobody asks about costs nothing but the bytes it sits in.
     *
     * `justWritten` is exempt from the sweep - it is the record that triggered
     * the pass, and is current by definition.
     */
    void pruneFailureRows(const NegativeCachePolicy& policy, int64_t now,
                          const std::string& justWritten = {});

    /**
     * Derive the on-disk filename for a fetched entry. Mirrors
     * `resolveFilename()` in `packages/media-cache/src/cache-key.ts`:
     * `opts.filename > opts.naming > config.naming > URL basename`.
     */
    std::string resolveDownloadFilename(const std::string& url,
                                         const GetOptions& opts) const;

    /**
     * Set the storage filename for `cacheKey` before the first chunk lands so
     * `RangeStore::dataPath` resolves to the correct file. Idempotent -
     * skips if the store already has a non-default filename for `cacheKey`.
     */
    void ensureDownloadFilename(const std::string& cacheKey,
                                 const std::string& url,
                                 const GetOptions& opts);

    /**
     * The strategy for this request: the explicit type (null when unknown),
     * else the entry's stored type (unregistered falls back), else the cache's.
     */
    std::shared_ptr<ICacheStrategy> selectStrategy(const std::string& cacheKey, const GetOptions& opts,
                                                   StrategyRegistry& registry);
    /** Run `strategy.handle()` and enforce what the engine owns: miss accounting, result provenance. */
    GetResult runStrategy(ICacheStrategy& strategy, const std::string& cacheKey,
                          const std::string& url, const GetOptions& opts);
    Freshness freshnessOf(const std::optional<CacheEntry>& entry) const;

    // ── Strategy building blocks (reached through StrategyHandler) ─────────
    /** A servable hit: touch, persist call-time defaults, resolve the file, `cacheWillRead`, report. */
    GetResult serveHit(const std::string& cacheKey, const std::string& url, const GetOptions& opts,
                       CacheEntry entry, std::chrono::steady_clock::time_point startedAt);
    /** Network-only's fetch: bypasses the cache as a source of bytes and as a destination. */
    GetResult fetchWithoutStore(const std::string& cacheKey, const std::string& url, const GetOptions& opts);
    /**
     * One request whose body lands in `GetResult::body`, never on disk - the
     * whole resource, or `[range->first, range->second)` (end exclusive). The
     * body is capped at `maxInMemoryBodyBytes(opts)`. `totalSize`, when given, gets
     * the resource's full size if the response says (-1 otherwise).
     */
    GetResult fetchIntoMemory(const std::string& cacheKey, const std::string& url, const GetOptions& opts,
                              std::optional<std::pair<int64_t, int64_t>> range,
                              int64_t* totalSize = nullptr);
    /** Fire-and-forget conditional refetch; a 304 refreshes the entry, a 200 replaces it. */
    void revalidateInBackground(const std::string& cacheKey, const std::string& url, const GetOptions& opts);
    /** `fetchAndStore` on a tracked worker thread, for a caller that may stop waiting. */
    std::shared_future<GetResult> fetchAndStoreDetached(const std::string& cacheKey, const std::string& url,
                                                        const GetOptions& opts);

    /** `conditional = false` leaves the entry's validators off the request (a forced refetch). */
    GetResult fetchAndStore(const std::string& cacheKey, const std::string& url, const GetOptions& opts,
                            bool conditional = true);
    GetResult fetchAndStoreLeader(const std::string& cacheKey, const std::string& url, const GetOptions& opts,
                                  bool conditional);
    /**
     * Byte-range slice get - the composite offset path (design §4j). Serves the
     * window from cached bytes, gap-fills missing sub-ranges via a ranged fetch
     * (signed-URL aware, reusing {@link SignedUrlSession}), persists them under
     * `cacheKey`, and returns only the requested bytes. Bypasses the whole-file
     * strategy/leader completeness logic. `opts.fromBytes/toBytes` must be
     * a valid byte window (`toBytes > fromBytes >= 0`). `streaming` is the
     * resolved strategy's declared behaviour; ranges never call `handle()`.
     */
    GetResult getRange(const std::string& cacheKey, const std::string& url,
                       const GetOptions& opts, StreamingBehaviour streaming);
    /**
     * Seconds-window slice get for a progressive MP4 - resolves
     * `opts.fromSeconds/toSeconds` to a byte window via the moov, then
     * delegates to {@link getRange}. Soft-misses (empty {@link GetResult}, no
     * error) when the window can't be resolved. See {@link GetOptions}.
     */
    GetResult getRangeBySeconds(const std::string& cacheKey, const std::string& url,
                                const GetOptions& opts, StreamingBehaviour streaming);
    /**
     * Probe + locate/parse the `moov` and convert a `[fromSeconds,toSeconds)` window to
     * `[fromBytes,toBytes)`. Returns `nullopt` when the asset isn't
     * time-addressable (non-MP4 / no reachable moov / cache-only miss / no URL).
     */
    std::optional<std::pair<int64_t, int64_t>> resolveSecondsToByteRange(
        const std::string& cacheKey, const std::string& url, const GetOptions& opts,
        StreamingBehaviour streaming);
    bool isExpired(const CacheEntry& entry) const;
    std::string resolveKey(const std::string& url, const GetOptions& opts) const;

    /**
     * stale-if-error gate: may this EXPIRED entry still be served as a
     * last-resort fallback? Resolution: opts.staleIfError (if set) >
     * cache-level staleIfError_. Only consulted for expired entries.
     */
    bool staleIfErrorAllows(const CacheEntry& entry, const GetOptions& opts) const;

    /**
     * Last-resort cache fallback after a failed network attempt, shared by
     * cache-first, network-first, and the too-stale SWR branch. Serves a
     * cached entry when present + readable; expired entries only within the
     * `staleIfError` window. Returns nullopt when nothing is servable (the
     * caller returns the network error result instead).
     */
    std::optional<GetResult> tryServeStaleOnError(const std::string& cacheKey,
                                                  const std::string& url,
                                                  const GetOptions& opts);

    /** Offers a failed get to the plugins' `handlerDidError`, with
        `ctx.cacheMatch` wired to {@link serveFallback}. */
    std::optional<GetResult> recoverWithPlugins(PluginContext& ctx, const std::string& errorMessage);

    /** The entry at `cacheKey` as a `fromFallback` hit, regardless of its
        freshness; nullopt when nothing servable is stored there. */
    std::optional<GetResult> serveFallback(const std::string& cacheKey);

    /**
     * Servability probe with lazy self-heal (design §9.7 #4). Returns true when
     * `cacheKey` holds the whole asset and can be handed to a caller.
     *
     * Three things make it false. A **provisional** row - coverage with no entry
     * behind it - and a **known-incomplete** plain entry, whose coverage falls
     * short of the total the origin reported: both hold bytes, neither holds
     * the whole asset, and treating them as hits is how an interrupted
     * download became a permanent empty result
     * (docs/partial-bytes-cancellation-and-coverage.md §4). Both keep their bytes
     * and fall through to the network. Composite parents are exempt from the
     * completeness test - partial coverage is their normal state.
     *
     * The third is a **phantom**. Because `RangeStore::indices_` is cold after a
     * restart, a first probe of 0 bytes triggers `loadIndex(key)` to hydrate
     * coverage from the index record and re-checks. If bytes are *still* absent
     * while the entry claims to hold data (`cachedBytes>0` or `complete`), the
     * blob was deleted out from under the index, so the entry is dropped
     * (truthful stats + a clean refetch). A genuinely-empty in-progress entry (0
     * claimed bytes) is left untouched.
     */
    bool canServeCachedOrSelfHeal(const std::string& cacheKey, const CacheEntry& entry);

    // §P1.5g: per-key in-flight coalescing for fetchAndStore.
    // K concurrent callers for the same key trigger at most one HTTP fetch +
    // one storage write + one set of download-lifecycle events. Per-caller
    // observability (MediaRequested, CacheHit/CacheMiss) is emitted outside
    // fetchAndStore and stays per-caller.
    std::mutex inflightFetchMutex_;
    std::unordered_map<std::string, std::shared_future<GetResult>> inflightFetches_;

    // Who currently wants each in-flight key, so that a cancel can tell "the
    // only caller is leaving" from "one of five is leaving". Every caller that
    // enters `fetchAndStore` is counted for as long as it is in there, leader and
    // follower alike, whether or not it brought a `requestId` - an anonymous
    // caller (prefetch) cannot be named in a cancel but still holds the download
    // up. Hence a multiset-shaped vector rather than a set: several anonymous
    // callers can be registered under 0 at once, and each must be released
    // individually. Its own mutex, not `inflightFetchMutex_`, because cancel
    // arrives on unrelated threads and has no business contending with the
    // leader gate.
    std::mutex callerMutex_;
    std::unordered_map<std::string, std::vector<uint64_t>> callersByCacheKey_;

    /// Registers interest for the life of one `fetchAndStore` call.
    void registerCaller(const std::string& cacheKey, uint64_t requestId);
    /// Releases one registration. Unlike `withdrawCaller`, reports nothing:
    /// this is the normal completion path, where there is nothing to decide.
    void releaseCaller(const std::string& cacheKey, uint64_t requestId);

    // Drain gate for detached `getAsync`/`prefetch` worker threads. `getAsync`
    // increments `inflightAsync_` before spawning and the thread decrements it
    // on exit; `stopAsync()` flips `asyncShuttingDown_` (so no new threads are
    // admitted) and waits for the count to reach 0. Guards against a fire-and-
    // forget prefetch outliving cache teardown (use-after-free).
    std::mutex asyncMutex_;
    std::condition_variable asyncCv_;
    int inflightAsync_ = 0;
    bool asyncShuttingDown_ = false;
};

/**
 * Resolves TTL and header-driven behavior for a cached entry.
 *
 * User-first cascade: opts.ttl → cacheTtl → ignoreServerHeaders → Cache-Control → Expires.
 * Explicit TTL short-circuits - headers are never consulted when a TTL is set.
 * Only *freshness* is derived (max-age / stale-while-revalidate / no-cache);
 * `no-store` is intentionally ignored - fetching through MediaCache is intent
 * to cache, so use the `network-only` strategy to opt out of storage.
 *
 * TtlResult.ttl: kTtlUnset = no expiry, 0 = expire immediately, >0 = seconds.
 * TtlResult.stale: true when no-cache/must-revalidate - entry needs revalidation before serving.
 */
TtlResult resolveTtl(
    const std::unordered_map<std::string, std::string>& responseHeaders,
    int64_t optsTtl,
    int64_t cacheTtl,
    bool ignoreServerHeaders);

/**
 * Cache-level defaults consumed by `resolveFetchContext`. Mirrors the subset of
 * `MediaCacheConfig` the strategy engine needs at fetch time. Kept as a small
 * POD so the resolver can be unit-tested without a full `MediaCache`.
 */
struct FetchContextDefaults {
    std::string strategy = CacheStrategy::CacheFirst;
    bool ignoreServerHeaders = false;
    bool includeQueryString = true;
    std::unordered_map<std::string, std::string> headers;
    /** Cache-level default credentials. Empty = unset. */
    std::string credentials;
    /** Cache-level retry policy. */
    RetryPolicy retry;
};

/**
 * Fully-resolved fetch context - the per-field merge of per-call options
 * (`opts`) on top of per-entry stored request defaults (`entry`) on top of
 * cache-level config (`defaults`). Mirrors the JS `ResolvedFetchContext`.
 */
struct ResolvedFetchContext {
    std::string strategy = CacheStrategy::CacheFirst;
    DownloadPriority priority = DownloadPriority::Normal;
    std::unordered_map<std::string, std::string> headers;
    std::string credentials;
    RetryPolicy retry;
    bool ignoreServerHeaders = false;
    bool includeQueryString = true;
};

/**
 * 3-tier per-field merge for fetch context:
 *
 *   opts.<field>           (per-call - wins if set)
 *     ↓ fallback
 *   entry-><field>         (persisted on the entry - set by put() / past get())
 *     ↓ fallback
 *   defaults.<field>       (cache-level default)
 *
 * Scalars use first-non-default-wins. Object-valued fields (`headers`,
 * `retry.perStatusCode`) deep-merge in the same order - per-key last-source-
 * wins, with empty values on the call layer leaving inherited keys intact
 * (use `mergeHeaderClear` from the engine code path to drop a key).
 */
ResolvedFetchContext resolveFetchContext(
    const GetOptions& opts,
    const CacheEntry* entry,
    const FetchContextDefaults& defaults);

/**
 * Last-write-wins copy of the persistable subset of `GetOptions` onto an
 * entry. Called from every successful `put()` and `get()` so the entry always
 * reflects the freshest fetch context.
 *
 * Headers and `retry.perStatusCode` deep-merge per-key - partial overrides
 * compose with previously stored defaults rather than replacing them wholesale.
 */
void applyRequestDefaultsToEntry(CacheEntry& entry, const GetOptions& opts);

}  // namespace mediacache
