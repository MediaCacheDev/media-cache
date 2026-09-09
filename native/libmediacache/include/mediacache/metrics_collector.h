#pragma once
#include "event_emitter.h"
#include <functional>
#include <atomic>
#include <mutex>
#include <cstdint>

namespace mediacache {

struct CacheMetrics {
    int64_t totalRequests = 0;
    int64_t cacheHits = 0;
    int64_t cacheMisses = 0;
    double hitRate = 0;

    int64_t totalBytesDownloaded = 0;
    int64_t totalBytesServedFromCache = 0;
    int64_t bandwidthSaved = 0;
    double bandwidthSavedPercent = 0;

    double avgCacheLatencyMs = 0;
    double avgNetworkLatencyMs = 0;

    int64_t totalErrors = 0;
    int64_t totalRetries = 0;
    int64_t failedDownloads = 0;

    int activeDownloads = 0;
    int queuedDownloads = 0;
    int completedDownloads = 0;
    /**
     * Requests the negative cache answered from a remembered failure — the
     * origin round-trips this feature saved. Stays 0 while `negativeCache` is
     * disabled.
     */
    int64_t suppressedRequests = 0;
    /**
     * Failure records currently held. Derived from the index by
     * `MediaCache::getMetrics`, not counted: records come and go by several
     * routes (recovery, sweep, the `maxEntries` bound, `invalidate`), and a
     * counter maintained at each of them would drift.
     */
    int64_t activeFailures = 0;
};

class MetricsCollector {
public:
    explicit MetricsCollector(EventEmitter& events);
    ~MetricsCollector();

    CacheMetrics getMetrics() const;
    void reset();
    void incrementRetries();

private:
    EventEmitter& events_;
    mutable std::mutex mutex_;
    CacheMetrics metrics_;
    double cacheLatencySum_ = 0;
    double networkLatencySum_ = 0;
    int64_t cacheLatencyCount_ = 0;
    int64_t networkLatencyCount_ = 0;

    std::vector<std::function<void()>> unsubscribers_;
    void subscribe();
};

}  // namespace mediacache
