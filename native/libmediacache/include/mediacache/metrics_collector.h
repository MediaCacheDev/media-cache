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
