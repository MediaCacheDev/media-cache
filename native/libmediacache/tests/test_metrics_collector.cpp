#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/metrics_collector.h>
#include <mediacache/event_emitter.h>
#include <thread>
#include <vector>

using namespace mediacache;

class MetricsCollectorTest : public ::testing::Test {
protected:
    EventEmitter emitter;
    std::unique_ptr<MetricsCollector> collector;

    void SetUp() override {
        collector = std::make_unique<MetricsCollector>(emitter);
    }

    void emitHit(const std::string& cacheKey, int64_t sizeBytes = 0, double latencyMs = 0) {
        CacheEvent e{};
        e.type = EventType::CacheHit;
        e.cacheKey = cacheKey;
        e.sizeBytes = sizeBytes;
        e.latencyMs = latencyMs;
        emitter.emit(e);
    }

    void emitMiss(const std::string& cacheKey) {
        CacheEvent e{};
        e.type = EventType::CacheMiss;
        e.cacheKey = cacheKey;
        emitter.emit(e);
    }

    void emitDownloadStarted(const std::string& cacheKey) {
        CacheEvent e{};
        e.type = EventType::DownloadStarted;
        e.cacheKey = cacheKey;
        emitter.emit(e);
    }

    void emitDownloadCompleted(const std::string& cacheKey, int64_t sizeBytes = 0, double latencyMs = 0) {
        CacheEvent e{};
        e.type = EventType::DownloadCompleted;
        e.cacheKey = cacheKey;
        e.sizeBytes = sizeBytes;
        e.latencyMs = latencyMs;
        emitter.emit(e);
    }

    void emitDownloadFailed(const std::string& cacheKey) {
        CacheEvent e{};
        e.type = EventType::DownloadFailed;
        e.cacheKey = cacheKey;
        emitter.emit(e);
    }

    void emitError(const std::string& cacheKey) {
        CacheEvent e{};
        e.type = EventType::Error;
        e.cacheKey = cacheKey;
        emitter.emit(e);
    }
};

// ─── Initial state ───────────────────────────────────────

TEST_F(MetricsCollectorTest, InitialStateIsZero) {
    auto m = collector->getMetrics();
    EXPECT_EQ(m.totalRequests, 0);
    EXPECT_EQ(m.cacheHits, 0);
    EXPECT_EQ(m.cacheMisses, 0);
    EXPECT_DOUBLE_EQ(m.hitRate, 0.0);
    EXPECT_EQ(m.totalBytesDownloaded, 0);
    EXPECT_EQ(m.totalBytesServedFromCache, 0);
    EXPECT_EQ(m.bandwidthSaved, 0);
    EXPECT_DOUBLE_EQ(m.bandwidthSavedPercent, 0.0);
    EXPECT_DOUBLE_EQ(m.avgCacheLatencyMs, 0.0);
    EXPECT_DOUBLE_EQ(m.avgNetworkLatencyMs, 0.0);
    EXPECT_EQ(m.totalErrors, 0);
    EXPECT_EQ(m.totalRetries, 0);
    EXPECT_EQ(m.failedDownloads, 0);
    EXPECT_EQ(m.activeDownloads, 0);
    EXPECT_EQ(m.queuedDownloads, 0);
    EXPECT_EQ(m.completedDownloads, 0);
}

// ─── Cache hits ──────────────────────────────────────────

TEST_F(MetricsCollectorTest, CacheHitIncrementsCounters) {
    emitHit("a", 500, 2.0);

    auto m = collector->getMetrics();
    EXPECT_EQ(m.totalRequests, 1);
    EXPECT_EQ(m.cacheHits, 1);
    EXPECT_EQ(m.cacheMisses, 0);
    EXPECT_EQ(m.totalBytesServedFromCache, 500);
}

TEST_F(MetricsCollectorTest, MultipleCacheHitsAccumulate) {
    emitHit("a", 100);
    emitHit("b", 200);
    emitHit("c", 300);

    auto m = collector->getMetrics();
    EXPECT_EQ(m.cacheHits, 3);
    EXPECT_EQ(m.totalRequests, 3);
    EXPECT_EQ(m.totalBytesServedFromCache, 600);
}

// ─── Cache misses ────────────────────────────────────────

TEST_F(MetricsCollectorTest, CacheMissIncrementsCounters) {
    emitMiss("a");

    auto m = collector->getMetrics();
    EXPECT_EQ(m.totalRequests, 1);
    EXPECT_EQ(m.cacheMisses, 1);
    EXPECT_EQ(m.cacheHits, 0);
}

// ─── Hit rate (derived) ──────────────────────────────────

TEST_F(MetricsCollectorTest, HitRateIsComputed) {
    emitHit("a", 100);
    emitMiss("b");

    auto m = collector->getMetrics();
    EXPECT_DOUBLE_EQ(m.hitRate, 0.5);
}

TEST_F(MetricsCollectorTest, HitRateIsZeroWithNoRequests) {
    auto m = collector->getMetrics();
    EXPECT_DOUBLE_EQ(m.hitRate, 0.0);
}

// ─── Downloads ───────────────────────────────────────────

TEST_F(MetricsCollectorTest, DownloadStartedIncrementsActive) {
    emitDownloadStarted("a");

    auto m = collector->getMetrics();
    EXPECT_EQ(m.activeDownloads, 1);
}

TEST_F(MetricsCollectorTest, DownloadCompletedUpdatesCounters) {
    emitDownloadStarted("a");
    emitDownloadCompleted("a", 1024, 150.0);

    auto m = collector->getMetrics();
    EXPECT_EQ(m.completedDownloads, 1);
    EXPECT_EQ(m.totalBytesDownloaded, 1024);
    EXPECT_EQ(m.activeDownloads, 0);
}

TEST_F(MetricsCollectorTest, DownloadFailedUpdatesCounters) {
    emitDownloadStarted("a");
    emitDownloadFailed("a");

    auto m = collector->getMetrics();
    EXPECT_EQ(m.failedDownloads, 1);
    EXPECT_EQ(m.totalErrors, 1);
    EXPECT_EQ(m.activeDownloads, 0);
}

// ─── Errors ──────────────────────────────────────────────

TEST_F(MetricsCollectorTest, ErrorEventIncrementsErrors) {
    emitError("x");
    emitError("y");

    auto m = collector->getMetrics();
    EXPECT_EQ(m.totalErrors, 2);
}

TEST_F(MetricsCollectorTest, ErrorsFromDownloadFailAndErrorEventStack) {
    emitDownloadStarted("a");
    emitDownloadFailed("a");
    emitError("b");

    auto m = collector->getMetrics();
    EXPECT_EQ(m.totalErrors, 2);
    EXPECT_EQ(m.failedDownloads, 1);
}

// ─── Retries ─────────────────────────────────────────────

TEST_F(MetricsCollectorTest, IncrementRetriesWorks) {
    EXPECT_EQ(collector->getMetrics().totalRetries, 0);

    collector->incrementRetries();
    EXPECT_EQ(collector->getMetrics().totalRetries, 1);

    collector->incrementRetries();
    collector->incrementRetries();
    EXPECT_EQ(collector->getMetrics().totalRetries, 3);
}

// ─── Bandwidth saved (derived) ───────────────────────────

TEST_F(MetricsCollectorTest, BandwidthSavedEqualsServedFromCache) {
    emitHit("a", 5000);

    auto m = collector->getMetrics();
    EXPECT_EQ(m.bandwidthSaved, 5000);
}

TEST_F(MetricsCollectorTest, BandwidthSavedPercentIsComputed) {
    emitHit("a", 800);
    emitDownloadStarted("b");
    emitDownloadCompleted("b", 200);

    auto m = collector->getMetrics();
    // 800 served from cache, 200 downloaded → 800 / 1000 = 80%
    EXPECT_DOUBLE_EQ(m.bandwidthSavedPercent, 80.0);
}

TEST_F(MetricsCollectorTest, BandwidthSavedPercentIsZeroWhenNoTransfer) {
    auto m = collector->getMetrics();
    EXPECT_DOUBLE_EQ(m.bandwidthSavedPercent, 0.0);
}

// ─── Latency averages (derived) ──────────────────────────

TEST_F(MetricsCollectorTest, AvgCacheLatencyIsComputed) {
    emitHit("a", 100, 2.0);
    emitHit("b", 100, 4.0);

    auto m = collector->getMetrics();
    EXPECT_DOUBLE_EQ(m.avgCacheLatencyMs, 3.0);
}

TEST_F(MetricsCollectorTest, AvgNetworkLatencyIsComputed) {
    emitDownloadStarted("a");
    emitDownloadCompleted("a", 100, 100.0);
    emitDownloadStarted("b");
    emitDownloadCompleted("b", 100, 200.0);

    auto m = collector->getMetrics();
    EXPECT_DOUBLE_EQ(m.avgNetworkLatencyMs, 150.0);
}

TEST_F(MetricsCollectorTest, AvgLatenciesZeroWhenNoData) {
    auto m = collector->getMetrics();
    EXPECT_DOUBLE_EQ(m.avgCacheLatencyMs, 0.0);
    EXPECT_DOUBLE_EQ(m.avgNetworkLatencyMs, 0.0);
}

// ─── Reset ───────────────────────────────────────────────

TEST_F(MetricsCollectorTest, ResetClearsEverything) {
    emitHit("a", 500, 2.0);
    emitMiss("b");
    emitDownloadStarted("c");
    emitDownloadCompleted("c", 1024, 100.0);
    collector->incrementRetries();
    emitError("x");

    auto before = collector->getMetrics();
    EXPECT_GT(before.totalRequests, 0);

    collector->reset();

    auto after = collector->getMetrics();
    EXPECT_EQ(after.totalRequests, 0);
    EXPECT_EQ(after.cacheHits, 0);
    EXPECT_EQ(after.cacheMisses, 0);
    EXPECT_EQ(after.totalBytesDownloaded, 0);
    EXPECT_EQ(after.totalBytesServedFromCache, 0);
    EXPECT_EQ(after.totalErrors, 0);
    EXPECT_EQ(after.totalRetries, 0);
    EXPECT_EQ(after.completedDownloads, 0);
    EXPECT_DOUBLE_EQ(after.hitRate, 0.0);
    EXPECT_DOUBLE_EQ(after.avgCacheLatencyMs, 0.0);
    EXPECT_DOUBLE_EQ(after.avgNetworkLatencyMs, 0.0);
}

// ─── Thread safety ───────────────────────────────────────

TEST_F(MetricsCollectorTest, ConcurrentIncrementRetriesIsSafe) {
    const int numThreads = 8;
    const int incrementsPerThread = 1000;

    std::vector<std::thread> threads;
    threads.reserve(numThreads);

    for (int i = 0; i < numThreads; ++i) {
        threads.emplace_back([&]() {
            for (int j = 0; j < incrementsPerThread; ++j) {
                collector->incrementRetries();
            }
        });
    }

    for (auto& t : threads) t.join();

    EXPECT_EQ(collector->getMetrics().totalRetries, numThreads * incrementsPerThread);
}

TEST_F(MetricsCollectorTest, ConcurrentEventsAndReadIsSafe) {
    const int iterations = 500;

    std::thread writer([&]() {
        for (int i = 0; i < iterations; ++i) {
            emitHit("hit-" + std::to_string(i), 100, 1.0);
            emitMiss("miss-" + std::to_string(i));
        }
    });

    std::thread reader([&]() {
        for (int i = 0; i < iterations; ++i) {
            auto m = collector->getMetrics();
            EXPECT_GE(m.totalRequests, 0);
        }
    });

    writer.join();
    reader.join();

    auto m = collector->getMetrics();
    EXPECT_EQ(m.totalRequests, iterations * 2);
    EXPECT_EQ(m.cacheHits, iterations);
    EXPECT_EQ(m.cacheMisses, iterations);
}

// ─── Destructor unsubscribes ─────────────────────────────

TEST_F(MetricsCollectorTest, DestructorUnsubscribesFromEmitter) {
    int countBefore = emitter.listenerCount(EventType::CacheHit);
    EXPECT_GT(countBefore, 0);

    collector.reset();

    EXPECT_EQ(emitter.listenerCount(EventType::CacheHit), 0);
    EXPECT_EQ(emitter.listenerCount(EventType::CacheMiss), 0);
    EXPECT_EQ(emitter.listenerCount(EventType::DownloadCompleted), 0);
}
