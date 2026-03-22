#include <mediacache/strategy_engine.h>
#include <mediacache/range_store.h>
#include <mediacache/eviction_manager.h>
#include <chrono>
#include <future>
#include <thread>

namespace mediacache {

StrategyEngine::StrategyEngine(CacheIndex& index, RangeStore& store,
                               DownloadManager& downloads, EvictionManager& eviction)
    : index_(index), store_(store), downloads_(downloads), eviction_(eviction) {}

std::string StrategyEngine::resolveKey(const std::string& url, const GetOptions& opts) const {
    return opts.cacheKey.empty() ? url : opts.cacheKey;
}

bool StrategyEngine::isExpired(const CacheEntry& entry) const {
    if (entry.expiresAt <= 0) return false;

    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    return now > entry.expiresAt;
}

GetResult StrategyEngine::get(const std::string& url, const GetOptions& opts) {
    std::string key = resolveKey(url, opts);

    eviction_.checkAndEvict(key);

    CacheStrategy strategy = (opts.strategy != CacheStrategy::CacheFirst)
        ? opts.strategy : defaultStrategy_;

    switch (strategy) {
        case CacheStrategy::CacheFirst:
            return executeCacheFirst(key, url, opts);
        case CacheStrategy::NetworkFirst:
            return executeNetworkFirst(key, url, opts);
        case CacheStrategy::StaleWhileRevalidate:
            return executeSWR(key, url, opts);
        case CacheStrategy::CacheOnly:
            return executeCacheOnly(key, url, opts);
        case CacheStrategy::NetworkOnly:
            return executeNetworkOnly(key, url, opts);
    }

    return executeCacheFirst(key, url, opts);
}

GetResult StrategyEngine::executeCacheFirst(const std::string& key, const std::string& url,
                                            const GetOptions& opts) {
    auto entry = index_.get(key);
    if (entry.has_value() && !isExpired(*entry) && store_.getCachedBytes(key) > 0) {
        index_.touch(key);
        GetResult result;
        result.key = key;
        result.fromCache = true;
        result.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                result.uri = assembled->string();
            }
        }
        return result;
    }

    return fetchAndStore(key, url, opts);
}

GetResult StrategyEngine::executeNetworkFirst(const std::string& key, const std::string& url,
                                              const GetOptions& opts) {
    GetResult networkResult = fetchAndStore(key, url, opts);
    if (networkResult.sizeBytes > 0) {
        return networkResult;
    }

    auto entry = index_.get(key);
    if (entry.has_value() && store_.getCachedBytes(key) > 0) {
        index_.touch(key);
        GetResult cached;
        cached.key = key;
        cached.fromCache = true;
        cached.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                cached.uri = assembled->string();
            }
        }
        return cached;
    }

    return GetResult{};
}

GetResult StrategyEngine::executeSWR(const std::string& key, const std::string& url,
                                     const GetOptions& opts) {
    auto entry = index_.get(key);
    if (entry.has_value() && store_.getCachedBytes(key) > 0) {
        index_.touch(key);
        GetResult result;
        result.key = key;
        result.fromCache = true;
        result.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                result.uri = assembled->string();
            }
        }

        // Trigger background revalidation regardless of expiry
        DownloadRequest req;
        req.key = key;
        req.url = url;
        req.priority = DownloadPriority::Low;
        req.headers = opts.headers;
        auto tags = opts.tags;
        int64_t ttl = defaultTTL_;
        downloads_.enqueue(req, nullptr, [this, key, url, tags, ttl](const DownloadResult& dr) {
            if (dr.success) {
                auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::system_clock::now().time_since_epoch()).count();
                CacheEntry updated;
                updated.key = key;
                updated.url = url;
                updated.totalSize = dr.totalSize;
                updated.cachedBytes = dr.bytesDownloaded;
                updated.lastAccessedAt = now;
                updated.tags = tags;
                if (ttl > 0) {
                    updated.expiresAt = now + ttl * 1000;
                }
                updated.complete = (dr.totalSize > 0 && dr.bytesDownloaded >= dr.totalSize);
                index_.put(updated);
            }
        });

        return result;
    }

    return fetchAndStore(key, url, opts);
}

GetResult StrategyEngine::executeCacheOnly(const std::string& key, const std::string& /*url*/,
                                           const GetOptions& /*opts*/) {
    auto entry = index_.get(key);
    if (entry.has_value() && !isExpired(*entry) && store_.getCachedBytes(key) > 0) {
        index_.touch(key);
        GetResult result;
        result.key = key;
        result.fromCache = true;
        result.sizeBytes = entry->cachedBytes;
        if (entry->totalSize > 0) {
            auto assembled = store_.assembleFile(key, entry->totalSize);
            if (assembled.has_value()) {
                result.uri = assembled->string();
            }
        }
        return result;
    }

    GetResult miss;
    miss.key = key;
    miss.error = "CACHE_ONLY_MISS: no cached entry for key \"" + key + "\"";
    return miss;
}

GetResult StrategyEngine::executeNetworkOnly(const std::string& key, const std::string& url,
                                             const GetOptions& opts) {
    return fetchAndStore(key, url, opts);
}

GetResult StrategyEngine::fetchAndStore(const std::string& key, const std::string& url,
                                        const GetOptions& opts) {
    std::promise<DownloadResult> promise;
    std::future<DownloadResult> future = promise.get_future();

    DownloadRequest req;
    req.key = key;
    req.url = url;
    req.rangeStart = -1;
    req.rangeEnd = -1;
    req.priority = opts.priority;
    req.headers = opts.headers;

    downloads_.enqueue(req, nullptr,
        [&promise](const DownloadResult& result) {
            promise.set_value(result);
        });

    DownloadResult dr = future.get();

    if (!dr.success) {
        return GetResult{};
    }

    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    int64_t ttl = (opts.ttl > 0) ? opts.ttl : defaultTTL_;

    CacheEntry entry;
    entry.key = key;
    entry.url = url;
    entry.totalSize = dr.totalSize;
    entry.cachedBytes = dr.bytesDownloaded;
    entry.createdAt = now;
    entry.lastAccessedAt = now;
    entry.tags = opts.tags;
    if (ttl > 0) {
        entry.expiresAt = now + ttl * 1000;
    }
    entry.complete = (dr.totalSize > 0 && dr.bytesDownloaded >= dr.totalSize);
    if (dr.totalSize > 0) {
        entry.cachedPercent = static_cast<double>(dr.bytesDownloaded) / dr.totalSize * 100.0;
    }

    index_.put(entry);

    GetResult result;
    result.key = key;
    result.fromCache = false;
    result.sizeBytes = dr.bytesDownloaded;

    if (dr.totalSize > 0) {
        auto assembled = store_.assembleFile(key, dr.totalSize);
        if (assembled.has_value()) {
            result.uri = assembled->string();
        }
    }

    return result;
}

void StrategyEngine::getAsync(const std::string& url, const GetOptions& opts,
                               std::function<void(GetResult)> onComplete,
                               std::function<void(std::string error)> onError) {
    std::thread([this, url, opts, onComplete, onError]() {
        try {
            GetResult result = get(url, opts);
            if (onComplete) {
                onComplete(result);
            }
        } catch (const std::exception& e) {
            if (onError) {
                onError(e.what());
            }
        } catch (...) {
            if (onError) {
                onError("unknown error");
            }
        }
    }).detach();
}

void StrategyEngine::prefetch(const std::vector<std::string>& urls, DownloadPriority priority) {
    for (const auto& url : urls) {
        DownloadRequest req;
        req.key = url;
        req.url = url;
        req.rangeStart = -1;
        req.rangeEnd = -1;
        req.priority = priority;
        downloads_.enqueue(req);
    }
}

void StrategyEngine::setDefaultStrategy(CacheStrategy strategy) {
    defaultStrategy_ = strategy;
}

void StrategyEngine::setDefaultTTL(int64_t seconds) {
    defaultTTL_ = seconds;
}

}  // namespace mediacache
