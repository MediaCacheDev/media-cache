#include <mediacache/metrics_collector.h>
#include <cstdint>

namespace mediacache {

MetricsCollector::MetricsCollector(EventEmitter& events)
    : events_(events) {
    subscribe();
}

MetricsCollector::~MetricsCollector() {
    for (auto& unsub : unsubscribers_) {
        unsub();
    }
}

void MetricsCollector::subscribe() {
    unsubscribers_.push_back(events_.on(EventType::CacheHit, [this](const CacheEvent& e) {
        std::lock_guard<std::mutex> lock(mutex_);
        metrics_.cacheHits++;
        metrics_.totalRequests++;
        metrics_.totalBytesServedFromCache += e.sizeBytes;
        cacheLatencySum_ += e.latencyMs;
        cacheLatencyCount_++;
    }));

    unsubscribers_.push_back(events_.on(EventType::CacheMiss, [this](const CacheEvent& e) {
        std::lock_guard<std::mutex> lock(mutex_);
        metrics_.cacheMisses++;
        metrics_.totalRequests++;
        // A streaming session opening on a partly-cached video is a miss - it
        // still needs the network - but the bytes already on disk are served
        // locally and would otherwise vanish from bandwidthSaved.
        if (e.bytesFromCache > 0) {
            metrics_.totalBytesServedFromCache += e.bytesFromCache;
        }
    }));

    unsubscribers_.push_back(events_.on(EventType::DownloadCompleted, [this](const CacheEvent& e) {
        std::lock_guard<std::mutex> lock(mutex_);
        metrics_.completedDownloads++;
        metrics_.totalBytesDownloaded += e.sizeBytes;
        networkLatencySum_ += e.latencyMs;
        networkLatencyCount_++;
        metrics_.activeDownloads--;
    }));

    unsubscribers_.push_back(events_.on(EventType::DownloadStarted, [this](const CacheEvent&) {
        std::lock_guard<std::mutex> lock(mutex_);
        metrics_.activeDownloads++;
    }));

    unsubscribers_.push_back(events_.on(EventType::DownloadFailed, [this](const CacheEvent&) {
        std::lock_guard<std::mutex> lock(mutex_);
        metrics_.failedDownloads++;
        metrics_.totalErrors++;
        metrics_.activeDownloads--;
    }));

    unsubscribers_.push_back(events_.on(EventType::FetchSuppressed, [this](const CacheEvent&) {
        std::lock_guard<std::mutex> lock(mutex_);
        // Deliberately not an error and not a request: nothing was attempted
        // and nothing was served, so the hit/miss ratio and the error count
        // both stay out of it. This counter is the whole record.
        metrics_.suppressedRequests++;
    }));

    unsubscribers_.push_back(events_.on(EventType::Error, [this](const CacheEvent&) {
        std::lock_guard<std::mutex> lock(mutex_);
        metrics_.totalErrors++;
    }));
}

CacheMetrics MetricsCollector::getMetrics() const {
    std::lock_guard<std::mutex> lock(mutex_);
    CacheMetrics snapshot = metrics_;

    snapshot.hitRate = snapshot.totalRequests > 0
        ? static_cast<double>(snapshot.cacheHits) / snapshot.totalRequests
        : 0.0;

    snapshot.bandwidthSaved = snapshot.totalBytesServedFromCache;

    int64_t totalTransfer = snapshot.totalBytesDownloaded + snapshot.totalBytesServedFromCache;
    snapshot.bandwidthSavedPercent = totalTransfer > 0
        ? static_cast<double>(snapshot.bandwidthSaved) * 100.0 / totalTransfer
        : 0.0;

    snapshot.avgCacheLatencyMs = cacheLatencyCount_ > 0
        ? cacheLatencySum_ / cacheLatencyCount_
        : 0.0;

    snapshot.avgNetworkLatencyMs = networkLatencyCount_ > 0
        ? networkLatencySum_ / networkLatencyCount_
        : 0.0;

    return snapshot;
}

void MetricsCollector::reset() {
    std::lock_guard<std::mutex> lock(mutex_);
    metrics_ = CacheMetrics{};
    cacheLatencySum_ = 0;
    networkLatencySum_ = 0;
    cacheLatencyCount_ = 0;
    networkLatencyCount_ = 0;
}

void MetricsCollector::incrementRetries() {
    std::lock_guard<std::mutex> lock(mutex_);
    metrics_.totalRetries++;
}

}  // namespace mediacache
