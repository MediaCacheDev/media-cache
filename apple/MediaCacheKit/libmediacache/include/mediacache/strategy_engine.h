#pragma once
#include "cache_index.h"
#include "logging.h"
#include "download_manager.h"
#include "event_emitter.h"
#include "retry_policy.h"
#include <condition_variable>
#include <future>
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

enum class CacheStrategy {
    CacheFirst,
    NetworkFirst,
    StaleWhileRevalidate,
    CacheOnly,
    NetworkOnly
};

struct SignedUrlResult {
    std::string url;
    int64_t expiresAt = 0;  // epoch ms, 0 = unknown
};

using SignedUrlResolver = std::function<SignedUrlResult(const std::string& key)>;

constexpr int64_t kTtlUnset = -1;

/**
 * stale-if-error (RFC 5861) encoding, shared by the per-request override and
 * the cache-level setting:
 *   kStaleIfErrorUnset (-2)     — per-request only: fall through to config,
 *   kStaleIfErrorUnlimited (-1) — serve expired fallbacks with no time bound,
 *   0                           — never serve expired content,
 *   >0                          — serve only within N seconds past expiresAt.
 */
constexpr int64_t kStaleIfErrorUnset = -2;
constexpr int64_t kStaleIfErrorUnlimited = -1;

struct TtlResult {
    int64_t ttl = kTtlUnset;
    int64_t swrSeconds = -1;  // stale-while-revalidate window (seconds); -1 = not present
    bool stale = false;
};

struct GetOptions {
    CacheStrategy strategy = CacheStrategy::CacheFirst;
    /**
     * True when the caller explicitly set `strategy`; false (default) means
     * "fall through to entry/config in `resolveFetchContext`". Required because
     * the enum has no sentinel value — the JS contract is `undefined` =
     * "not set", which we encode as a parallel boolean here.
     */
    bool strategySet = false;
    int64_t ttl = kTtlUnset;  // -1 = use server headers, 0 = expire immediately, >0 = seconds
    std::vector<std::string> tags;
    DownloadPriority priority = DownloadPriority::Normal;
    /** True when the caller explicitly set `priority`; see `strategySet`. */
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
    /** Credentials mode ("include" | "omit" | "same-origin"). Empty = unset. */
    std::string credentials;
    /** Naming strategy ("original" | "uuid" | "custom"). Empty = unset. */
    std::string naming;
    /** Optional filename override for the storage adapter. Empty = unset. */
    std::string filename;
    /** Optional version stamp persisted on the entry. Empty = unset. */
    std::string version;
    /**
     * Optional **byte** range for a slice `get()` (design §4j/§5c "easy half").
     * Both `-1` (default) = whole-resource get. When set
     * (`rangeEnd > rangeStart >= 0`), `get()` routes into the composite **offset
     * path** instead of the whole-file strategy methods: it serves the slice
     * from cached bytes, gap-fills only the missing sub-ranges over a ranged
     * HTTP request, persists them under the same parent key (so a warmed section
     * is replayable / offline), and resolves to just the requested bytes. End is
     * exclusive. Seconds→segments stays gated on native manifest parsing
     * (Phase 3-4), so only byte ranges are honoured here.
     */
    int64_t rangeStart = -1;
    int64_t rangeEnd = -1;
    /**
     * Optional **seconds** window for a slice `get()` of a progressive
     * (single-file) MP4. Both `-1` (default) = unset. When set
     * (`rangeToSec > rangeFromSec >= 0`) and no byte range is given, `get()`
     * probes the head, locates + parses the `moov`, converts the window to a
     * byte range via `resolvePrefetchSecondsToBytes` (keyframe-agnostic
     * proportional estimate, mirroring the JS core), and then runs the normal
     * byte `getRange`. Unresolvable (non-MP4 / no reachable moov / cache-only
     * miss) → soft miss (empty result, no error — the web `null`). HLS/DASH
     * seconds→segments is handled at the manifest layer, not here.
     */
    double rangeFromSec = -1;
    double rangeToSec = -1;
    /**
     * Per-request stale-if-error override — see {@link kStaleIfErrorUnset}
     * for the encoding. Default: unset (use the cache-level setting).
     */
    int64_t staleIfError = kStaleIfErrorUnset;
};

struct GetResult {
    std::string uri;
    bool fromCache = false;
    int64_t sizeBytes = 0;
    std::string key;
    std::string error;
};

/**
 * One entry in a {@link StrategyEngine::prefetch} batch — a URL plus its own
 * per-URL {@link GetOptions}. This is the canonical prefetch shape and the only
 * form that can carry a per-URL `cacheKey` (a batch's shared options can't set a
 * `cacheKey` — every URL would collide onto the same key). Per-item options are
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
    void setLog(log::Logger log) { log_ = std::move(log); }
    StrategyEngine(CacheIndex& index, RangeStore& store,
                   DownloadManager& downloads, EvictionManager& eviction,
                   EventEmitter* events = nullptr);

    /**
     * Public, side-effect-free key resolver. Mirrors the JS
     * `resolveCacheKey()` helper: explicit `opts.cacheKey` wins, otherwise
     * the URL is normalised honouring `opts.includeQueryString` (with the
     * cache-level default as fallback). Used by SDK Handle facades that
     * need to know the cache key *before* dispatching a fetch — e.g. to
     * register `onForKey` listeners without a race.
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
     * half-destroyed state — the native analogue of the Kotlin binding's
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
     * `tags` unioned; `cacheKey` is taken only from the item — a `cacheKey` on
     * `shared` is ignored). `priority` defaults to `Low` when unset on both.
     */
    void prefetch(const std::vector<PrefetchItem>& items,
                  const GetOptions& shared = {});
    void prefetch(const std::vector<std::string>& urls,
                  const GetOptions& shared = {});

    void setDefaultStrategy(CacheStrategy strategy);
    void setDefaultTTL(int64_t seconds);
    void setIgnoreServerHeaders(bool ignore);
    /**
     * Cache-level stale-if-error (RFC 5861) setting — may an EXPIRED entry be
     * served as a last resort after a failed network attempt? Applies to
     * cache-first, network-first, and the too-stale SWR branch; cache-only is
     * exempt (it never attempts the network). Encoding: see
     * {@link kStaleIfErrorUnlimited} (default) / 0 = never / >0 = seconds.
     */
    void setStaleIfError(int64_t value);
    void setIncludeQueryString(bool include);
    void setResolveSignedUrl(SignedUrlResolver resolver);
    /**
     * Cache-level retry policy. Mirrors the policy handed to the
     * {@link DownloadManager} so the leader can reason about the *effective*
     * policy for a request — specifically, to fail a reused signed URL fast on
     * a 403 (so the single free re-resolve fires) without spending the retry
     * budget on the dead signature. Per-request / per-entry overrides still win.
     */
    void setRetryPolicy(const RetryPolicy& policy);
    /**
     * Cache-level default {@link NamingStrategy} as a string —
     * `"original"` (URL basename, default), `"uuid"`, or `"custom"`.
     * Per-call `GetOptions::naming` always wins; this is the fallback.
     * Drives the filename written to disk on the download-completion path
     * so cached entries on `get()` follow the same naming as `put()`.
     */
    void setDefaultNaming(const std::string& naming);
    /** Non-owning pointer; the MediaCache owns the registry. Pass nullptr
        to detach (e.g. during teardown). */
    void setPluginRegistry(CachePluginRegistry* plugins);

private:

    log::Logger log_;

    /// Emits the CacheHit/CacheMiss event and its log record together, so the
    /// two channels can never drift apart.
    void reportHit(const std::string& key, int64_t bytes,
                   std::chrono::steady_clock::time_point startedAt);
    void reportMiss(const std::string& key);
    CacheIndex& index_;
    RangeStore& store_;
    DownloadManager& downloads_;
    EvictionManager& eviction_;
    EventEmitter* events_ = nullptr;
    CachePluginRegistry* plugins_ = nullptr;
    CacheStrategy defaultStrategy_ = CacheStrategy::CacheFirst;
    int64_t defaultTTL_ = kTtlUnset;
    int64_t staleIfError_ = kStaleIfErrorUnlimited;
    bool ignoreServerHeaders_ = false;
    bool includeQueryString_ = true;
    std::string defaultNaming_ = "original";
    SignedUrlResolver resolveSignedUrl_;
    RetryPolicy retryPolicy_;

    /**
     * Derive the on-disk filename for a fetched entry. Mirrors
     * `resolveFilename()` in `packages/media-cache/src/cache-key.ts`:
     * `opts.filename > opts.naming > config.defaultNaming > URL basename`.
     */
    std::string resolveDownloadFilename(const std::string& url,
                                         const GetOptions& opts) const;

    /**
     * Set the storage filename for `key` before the first chunk lands so
     * `RangeStore::dataPath` resolves to the correct file. Idempotent —
     * skips if the store already has a non-default filename for `key`.
     */
    void ensureDownloadFilename(const std::string& key,
                                 const std::string& url,
                                 const GetOptions& opts);

    GetResult executeCacheFirst(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeNetworkFirst(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeSWR(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeCacheOnly(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeNetworkOnly(const std::string& key, const std::string& url, const GetOptions& opts);

    GetResult fetchAndStore(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult fetchAndStoreLeader(const std::string& key, const std::string& url, const GetOptions& opts);
    /**
     * Byte-range slice get — the composite offset path (design §4j). Serves the
     * window from cached bytes, gap-fills missing sub-ranges via a ranged fetch
     * (signed-URL aware, reusing {@link SignedUrlSession}), persists them under
     * `key`, and returns only the requested bytes. Bypasses the whole-file
     * `execute*`/leader completeness logic. `opts.rangeStart/rangeEnd` must be
     * a valid byte window (`rangeEnd > rangeStart >= 0`). `strategy` is the
     * already-resolved (3-tier) strategy for this call.
     */
    GetResult getRange(const std::string& key, const std::string& url,
                       const GetOptions& opts, CacheStrategy strategy);
    /**
     * Seconds-window slice get for a progressive MP4 — resolves
     * `opts.rangeFromSec/rangeToSec` to a byte window via the moov, then
     * delegates to {@link getRange}. Soft-misses (empty {@link GetResult}, no
     * error) when the window can't be resolved. See {@link GetOptions}.
     */
    GetResult getRangeBySeconds(const std::string& key, const std::string& url,
                                const GetOptions& opts, CacheStrategy strategy);
    /**
     * Probe + locate/parse the `moov` and convert a `[fromSec,toSec)` window to
     * `[fromByte,toByte)`. Returns `nullopt` when the asset isn't
     * time-addressable (non-MP4 / no reachable moov / cache-only miss / no URL).
     */
    std::optional<std::pair<int64_t, int64_t>> resolveSecondsToByteRange(
        const std::string& key, const std::string& url, const GetOptions& opts,
        CacheStrategy strategy);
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
    std::optional<GetResult> tryServeStaleOnError(const std::string& key,
                                                  const std::string& url,
                                                  const GetOptions& opts);

    /**
     * Servability probe with lazy self-heal (design §9.7 #4). Returns true when
     * `key` holds the whole asset and can be handed to a caller.
     *
     * Three things make it false. A **provisional** row — coverage with no entry
     * behind it — and a **known-incomplete** plain entry, whose coverage falls
     * short of the total the origin reported: both hold bytes, neither can be
     * assembled into a file, and treating them as hits is how an interrupted
     * download became a permanent empty result
     * (docs/partial-bytes-cancellation-and-coverage.md §4). Both keep their bytes
     * and fall through to the network. Composite parents are exempt from the
     * completeness test — partial coverage is their normal state.
     *
     * The third is a **phantom**. Because `RangeStore::indices_` is cold after a
     * restart, a first probe of 0 bytes triggers `loadIndex(key)` to hydrate
     * coverage from the index record and re-checks. If bytes are *still* absent
     * while the entry claims to hold data (`cachedBytes>0` or `complete`), the
     * blob was deleted out from under the index, so the entry is dropped
     * (truthful stats + a clean refetch). A genuinely-empty in-progress entry (0
     * claimed bytes) is left untouched.
     */
    bool canServeCachedOrSelfHeal(const std::string& key, const CacheEntry& entry);

    // §P1.5g: per-key in-flight coalescing for fetchAndStore.
    // K concurrent callers for the same key trigger at most one HTTP fetch +
    // one storage write + one set of download-lifecycle events. Per-caller
    // observability (MediaRequested, CacheHit/CacheMiss) is emitted outside
    // fetchAndStore and stays per-caller.
    std::mutex inflightFetchMutex_;
    std::unordered_map<std::string, std::shared_future<GetResult>> inflightFetches_;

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
 * User-first cascade: opts.ttl → defaultTtl → ignoreServerHeaders → Cache-Control → Expires.
 * Explicit TTL short-circuits — headers are never consulted when a TTL is set.
 * Only *freshness* is derived (max-age / stale-while-revalidate / no-cache);
 * `no-store` is intentionally ignored — fetching through MediaCache is intent
 * to cache, so use the `network-only` strategy to opt out of storage.
 *
 * TtlResult.ttl: kTtlUnset = no expiry, 0 = expire immediately, >0 = seconds.
 * TtlResult.stale: true when no-cache/must-revalidate — entry needs revalidation before serving.
 */
TtlResult resolveTtl(
    const std::unordered_map<std::string, std::string>& responseHeaders,
    int64_t optsTtl,
    int64_t defaultTtl,
    bool ignoreServerHeaders);

/**
 * Cache-level defaults consumed by `resolveFetchContext`. Mirrors the subset of
 * `MediaCacheConfig` the strategy engine needs at fetch time. Kept as a small
 * POD so the resolver can be unit-tested without a full `MediaCache`.
 */
struct FetchContextDefaults {
    CacheStrategy defaultStrategy = CacheStrategy::CacheFirst;
    bool ignoreServerHeaders = false;
    bool includeQueryString = true;
    std::unordered_map<std::string, std::string> headers;
    /** Cache-level default credentials. Empty = unset. */
    std::string credentials;
    /** Cache-level retry policy. */
    RetryPolicy retry;
};

/**
 * Fully-resolved fetch context — the per-field merge of per-call options
 * (`opts`) on top of per-entry stored request defaults (`entry`) on top of
 * cache-level config (`defaults`). Mirrors the JS `ResolvedFetchContext`.
 */
struct ResolvedFetchContext {
    CacheStrategy strategy = CacheStrategy::CacheFirst;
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
 *   opts.<field>           (per-call — wins if set)
 *     ↓ fallback
 *   entry-><field>         (persisted on the entry — set by put() / past get())
 *     ↓ fallback
 *   defaults.<field>       (cache-level default)
 *
 * Scalars use first-non-default-wins. Object-valued fields (`headers`,
 * `retry.perStatusCode`) deep-merge in the same order — per-key last-source-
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
 * Headers and `retry.perStatusCode` deep-merge per-key — partial overrides
 * compose with previously stored defaults rather than replacing them wholesale.
 */
void applyRequestDefaultsToEntry(CacheEntry& entry, const GetOptions& opts);

}  // namespace mediacache
