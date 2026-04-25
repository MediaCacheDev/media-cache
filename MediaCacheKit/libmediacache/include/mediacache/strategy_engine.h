#pragma once
#include "cache_index.h"
#include "download_manager.h"
#include "event_emitter.h"
#include "retry_policy.h"
#include <future>
#include <mutex>
#include <optional>
#include <string>
#include <functional>
#include <unordered_map>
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

struct TtlResult {
    int64_t ttl = kTtlUnset;
    int64_t swrSeconds = -1;  // stale-while-revalidate window (seconds); -1 = not present
    bool stale = false;
    bool skipStore = false;
};

struct GetOptions {
    CacheStrategy strategy = CacheStrategy::CacheFirst;
    int64_t ttl = kTtlUnset;  // -1 = use server headers, 0 = expire immediately, >0 = seconds
    std::vector<std::string> tags;
    DownloadPriority priority = DownloadPriority::Normal;
    std::string cacheKey;
    std::unordered_map<std::string, std::string> headers;
    bool ignoreServerHeaders = false;
    SignedUrlResolver resolveSignedUrl;
    bool pinned = false;
    int includeQueryString = -1;  // -1 = use config default, 0 = false, 1 = true
    /** Optional per-request retry override. When set, replaces the cache-level
     *  policy for this request. Host SDKs perform cache↔item shallow-merge
     *  before populating this field, so the engine sees a fully-resolved
     *  policy (all defaults filled in). */
    std::optional<RetryPolicy> retry;
};

struct GetResult {
    std::string uri;
    bool fromCache = false;
    int64_t sizeBytes = 0;
    std::string key;
    std::string error;
};

class StrategyEngine {
public:
    StrategyEngine(CacheIndex& index, RangeStore& store,
                   DownloadManager& downloads, EvictionManager& eviction,
                   EventEmitter* events = nullptr);

    GetResult get(const std::string& url, const GetOptions& opts = {});

    void getAsync(const std::string& url, const GetOptions& opts,
                  std::function<void(GetResult)> onComplete,
                  std::function<void(std::string error)> onError = nullptr);

    void prefetch(const std::vector<std::string>& urls,
                  DownloadPriority priority = DownloadPriority::Low);

    void setDefaultStrategy(CacheStrategy strategy);
    void setDefaultTTL(int64_t seconds);
    void setIgnoreServerHeaders(bool ignore);
    void setIncludeQueryString(bool include);
    void setResolveSignedUrl(SignedUrlResolver resolver);
    /** Non-owning pointer; the MediaCache owns the registry. Pass nullptr
        to detach (e.g. during teardown). */
    void setPluginRegistry(CachePluginRegistry* plugins);

private:
    CacheIndex& index_;
    RangeStore& store_;
    DownloadManager& downloads_;
    EvictionManager& eviction_;
    EventEmitter* events_ = nullptr;
    CachePluginRegistry* plugins_ = nullptr;
    CacheStrategy defaultStrategy_ = CacheStrategy::CacheFirst;
    int64_t defaultTTL_ = kTtlUnset;
    bool ignoreServerHeaders_ = false;
    bool includeQueryString_ = true;
    SignedUrlResolver resolveSignedUrl_;

    GetResult executeCacheFirst(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeNetworkFirst(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeSWR(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeCacheOnly(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult executeNetworkOnly(const std::string& key, const std::string& url, const GetOptions& opts);

    GetResult fetchAndStore(const std::string& key, const std::string& url, const GetOptions& opts);
    GetResult fetchAndStoreLeader(const std::string& key, const std::string& url, const GetOptions& opts);
    bool isExpired(const CacheEntry& entry) const;
    std::string resolveKey(const std::string& url, const GetOptions& opts) const;

    // §P1.5g: per-key in-flight coalescing for fetchAndStore.
    // K concurrent callers for the same key trigger at most one HTTP fetch +
    // one storage write + one set of download-lifecycle events. Per-caller
    // observability (MediaRequested, CacheHit/CacheMiss) is emitted outside
    // fetchAndStore and stays per-caller.
    std::mutex inflightFetchMutex_;
    std::unordered_map<std::string, std::shared_future<GetResult>> inflightFetches_;
};

/**
 * Resolves TTL and header-driven behavior for a cached entry.
 *
 * User-first cascade: opts.ttl → defaultTtl → ignoreServerHeaders → Cache-Control → Expires.
 * Explicit TTL short-circuits — headers are never consulted when a TTL is set.
 *
 * TtlResult.ttl: kTtlUnset = no expiry, 0 = expire immediately, >0 = seconds.
 * TtlResult.stale: true when no-cache/must-revalidate — entry needs revalidation before serving.
 * TtlResult.skipStore: true when no-store — do not persist to storage at all.
 */
TtlResult resolveTtl(
    const std::unordered_map<std::string, std::string>& responseHeaders,
    int64_t optsTtl,
    int64_t defaultTtl,
    bool ignoreServerHeaders);

}  // namespace mediacache
