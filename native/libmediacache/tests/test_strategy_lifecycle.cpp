#include <gtest/gtest.h>
#include <algorithm>
#include <cstdint>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/platform_http.h>
#include <mediacache/event_emitter.h>
#include <filesystem>
#include <thread>
#include <chrono>

namespace fs = std::filesystem;
using namespace mediacache;

class StrategyLifecycleTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    EventEmitter events;
    std::unique_ptr<StrategyEngine> engine;
    std::vector<EventType> emittedEvents;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_lifecycle_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction, &events);

        emittedEvents.clear();
        events.on(EventType::CacheHit, [this](const CacheEvent&) { emittedEvents.push_back(EventType::CacheHit); });
        events.on(EventType::CacheMiss, [this](const CacheEvent&) { emittedEvents.push_back(EventType::CacheMiss); });
        events.on(EventType::DownloadStarted, [this](const CacheEvent&) { emittedEvents.push_back(EventType::DownloadStarted); });
        events.on(EventType::DownloadCompleted, [this](const CacheEvent&) { emittedEvents.push_back(EventType::DownloadCompleted); });
        events.on(EventType::DownloadFailed, [this](const CacheEvent&) { emittedEvents.push_back(EventType::DownloadFailed); });
        events.on(EventType::CacheStored, [this](const CacheEvent&) { emittedEvents.push_back(EventType::CacheStored); });

        downloads->start();
    }

    void TearDown() override {
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    static int64_t nowMs() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
    }

    void populateCache(const std::string& key, const std::vector<uint8_t>& data) {
        store->writeRange(key, 0, data.data(), data.size());
        CacheEntry entry;
        entry.key = key;
        entry.url = key;
        entry.totalSize = static_cast<int64_t>(data.size());
        entry.cachedBytes = static_cast<int64_t>(data.size());
        entry.cachedPercent = 100.0;
        entry.createdAt = nowMs();
        entry.lastAccessedAt = nowMs();
        entry.complete = true;
        index->put(entry);
    }

    void setMockResponse(const std::string& url, const std::vector<uint8_t>& body) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["Content-Length"] = std::to_string(body.size());
        mockHttp->setResponse(url, resp);
    }

    bool hasEvent(EventType type) const {
        return std::find(emittedEvents.begin(), emittedEvents.end(), type) != emittedEvents.end();
    }
};

// ─── cache-first: cold ──────────────────────────────────────────

TEST_F(StrategyLifecycleTest, CacheFirst_Cold_FetchesAndWritesToCache) {
    std::string url = "https://cdn.example.com/cf-cold.bin";
    setMockResponse(url, {1, 2, 3, 4, 5});

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 5);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
    EXPECT_TRUE(index->has(url));
    EXPECT_GT(store->getCachedBytes(url), 0);
}

TEST_F(StrategyLifecycleTest, CacheFirst_Warm_ServesFromCacheNoNetwork) {
    std::string url = "https://cdn.example.com/cf-warm.bin";
    populateCache(url, {10, 20, 30});
    setMockResponse(url, {40, 50, 60, 70});

    GetResult result = engine->get(url);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
    EXPECT_TRUE(index->has(url));
}

TEST_F(StrategyLifecycleTest, CacheFirst_Cold_Events) {
    std::string url = "https://cdn.example.com/cf-events.bin";
    setMockResponse(url, {1, 2, 3});

    engine->get(url);

    EXPECT_TRUE(hasEvent(EventType::CacheMiss));
    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadCompleted));
    EXPECT_TRUE(hasEvent(EventType::CacheStored));
}

TEST_F(StrategyLifecycleTest, CacheFirst_Warm_Events) {
    std::string url = "https://cdn.example.com/cf-warm-events.bin";
    populateCache(url, {1, 2, 3});
    emittedEvents.clear();

    engine->get(url);

    EXPECT_TRUE(hasEvent(EventType::CacheHit));
    EXPECT_FALSE(hasEvent(EventType::DownloadStarted));
    EXPECT_FALSE(hasEvent(EventType::CacheStored));
}

// ─── network-first ──────────────────────────────────────────────

TEST_F(StrategyLifecycleTest, NetworkFirst_Cold_FetchesAndWritesToCache) {
    std::string url = "https://cdn.example.com/nf-cold.bin";
    setMockResponse(url, {1, 2, 3});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
    EXPECT_TRUE(index->has(url));
    EXPECT_GT(store->getCachedBytes(url), 0);
}

TEST_F(StrategyLifecycleTest, NetworkFirst_Warm_HitsNetworkAndUpdatesCache) {
    std::string url = "https://cdn.example.com/nf-warm.bin";
    populateCache(url, {1, 2, 3});
    setMockResponse(url, {4, 5, 6, 7});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 4);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
    EXPECT_TRUE(index->has(url));
}

TEST_F(StrategyLifecycleTest, NetworkFirst_NetworkFailWithCache_FallsBack) {
    std::string url = "https://cdn.example.com/nf-fallback.bin";
    populateCache(url, {7, 8, 9});
    // No mock response → network "fails" (returns 0/error)

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
}

TEST_F(StrategyLifecycleTest, NetworkFirst_NetworkFailNoCache_ReturnsError) {
    std::string url = "https://cdn.example.com/nf-nofallback.bin";
    // No cache, no mock response

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 0);
}

// ─── stale-while-revalidate ─────────────────────────────────────

TEST_F(StrategyLifecycleTest, SWR_Cold_FetchesAndWritesToCache) {
    std::string url = "https://cdn.example.com/swr-cold.bin";
    setMockResponse(url, {1, 2, 3});

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
    EXPECT_TRUE(index->has(url));
}

TEST_F(StrategyLifecycleTest, SWR_Fresh_ReturnsCachedNoNetwork) {
    std::string url = "https://cdn.example.com/swr-fresh.bin";
    std::vector<uint8_t> body = {1, 2, 3};

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = body;
    resp.headers["Content-Length"] = std::to_string(body.size());
    resp.headers["cache-control"] = "max-age=3600, stale-while-revalidate=600";
    mockHttp->setResponse(url, resp);

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    auto r1 = engine->get(url, opts);
    EXPECT_FALSE(r1.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);

    auto r2 = engine->get(url, opts);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(r2.sizeBytes, 3);
    // No background revalidation should be triggered for fresh entry
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyLifecycleTest, SWR_StaleInWindow_ReturnsCachedWithBgRevalidation) {
    std::string url = "https://cdn.example.com/swr-stale-window.bin";
    // Pre-populate with expired entry but SWR window still open
    store->writeRange(url, 0, std::vector<uint8_t>{1, 2, 3}.data(), 3);
    CacheEntry entry;
    entry.key = url;
    entry.url = url;
    entry.totalSize = 3;
    entry.cachedBytes = 3;
    entry.cachedPercent = 100.0;
    entry.createdAt = nowMs() - 120000;
    entry.lastAccessedAt = nowMs() - 120000;
    entry.expiresAt = nowMs() - 60000; // expired 60s ago
    entry.swrExpiresAt = nowMs() + 3600000; // SWR window ends in 1 hour
    entry.complete = true;
    entry.etag = "\"v1\"";
    index->put(entry);

    HttpResponse resp;
    resp.statusCode = 304;
    resp.headers["cache-control"] = "max-age=0, stale-while-revalidate=3600";
    resp.headers["etag"] = "\"v1\"";
    mockHttp->setResponse(url, resp);

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    auto result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    EXPECT_GE(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyLifecycleTest, SWR_TooStale_BlockingFetch) {
    std::string url = "https://cdn.example.com/swr-too-stale.bin";
    // Pre-populate with entry that is past both max-age and SWR window
    store->writeRange(url, 0, std::vector<uint8_t>{1, 2, 3}.data(), 3);
    CacheEntry entry;
    entry.key = url;
    entry.url = url;
    entry.totalSize = 3;
    entry.cachedBytes = 3;
    entry.cachedPercent = 100.0;
    entry.createdAt = nowMs() - 120000;
    entry.lastAccessedAt = nowMs() - 120000;
    entry.expiresAt = nowMs() - 60000; // expired 60s ago
    entry.swrExpiresAt = nowMs() - 30000; // SWR window ended 30s ago
    entry.complete = true;
    index->put(entry);

    setMockResponse(url, {4, 5, 6, 7});

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    auto result = engine->get(url, opts);

    // Should do a blocking fetch, NOT serve stale
    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 4);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyLifecycleTest, SWR_NoSwrHeader_TreatsAsUnlimitedWindow) {
    std::string url = "https://cdn.example.com/swr-no-header.bin";
    // Pre-populate with expired entry but swrExpiresAt=0 (no server SWR header)
    store->writeRange(url, 0, std::vector<uint8_t>{1, 2, 3}.data(), 3);
    CacheEntry entry;
    entry.key = url;
    entry.url = url;
    entry.totalSize = 3;
    entry.cachedBytes = 3;
    entry.cachedPercent = 100.0;
    entry.createdAt = nowMs() - 120000;
    entry.lastAccessedAt = nowMs() - 120000;
    entry.expiresAt = nowMs() - 60000; // expired 60s ago
    entry.swrExpiresAt = 0; // no SWR window → unlimited
    entry.complete = true;
    index->put(entry);

    setMockResponse(url, {4, 5, 6, 7});

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    auto result = engine->get(url, opts);

    // Backward compat: treat as unlimited window, serve stale + bg revalidate
    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    EXPECT_GE(mockHttp->getRequestCount(url), 1);
}

// ─── cache-only ─────────────────────────────────────────────────

TEST_F(StrategyLifecycleTest, CacheOnly_Warm_ServesFromCache) {
    std::string url = "https://cdn.example.com/co-warm.bin";
    populateCache(url, {5, 6, 7});
    setMockResponse(url, {8, 9});

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

TEST_F(StrategyLifecycleTest, CacheOnly_Cold_CarriesMissError) {
    std::string url = "https://cdn.example.com/co-cold.bin";

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 0);
    // Parity with the JS core's CacheOnlyMissError: a cache-only miss carries
    // an error string so SDK handles can surface the cause.
    EXPECT_FALSE(result.error.empty());
    EXPECT_NE(result.error.find("cache-only"), std::string::npos) << result.error;
    EXPECT_TRUE(result.uri.empty());
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

TEST_F(StrategyLifecycleTest, CacheOnly_DoesNotWrite) {
    std::string url = "https://cdn.example.com/co-nowrite.bin";
    populateCache(url, {1, 2, 3});
    auto entryBefore = index->get(url);

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    engine->get(url, opts);

    auto entryAfter = index->get(url);
    EXPECT_EQ(entryBefore->totalSize, entryAfter->totalSize);
}

// ─── network-only: the critical tests ───────────────────────────

TEST_F(StrategyLifecycleTest, NetworkOnly_Cold_FetchesButDoesNotWriteToCache) {
    std::string url = "https://cdn.example.com/no-cold.bin";
    setMockResponse(url, {1, 2, 3, 4, 5});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 5);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);

    // THE KEY ASSERTIONS: nothing written to cache
    EXPECT_FALSE(index->has(url));
    EXPECT_EQ(store->getCachedBytes(url), 0);
}

TEST_F(StrategyLifecycleTest, NetworkOnly_SecondCall_StillNothingInCache) {
    std::string url = "https://cdn.example.com/no-second.bin";
    setMockResponse(url, {10, 20});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;

    engine->get(url, opts);
    engine->get(url, opts);

    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
    EXPECT_FALSE(index->has(url));
    EXPECT_EQ(store->getCachedBytes(url), 0);
}

TEST_F(StrategyLifecycleTest, NetworkOnly_DoesNotPolluteCacheForOtherStrategies) {
    std::string url = "https://cdn.example.com/no-nopollute.bin";
    setMockResponse(url, {1, 2, 3});

    GetOptions noOpts;
    noOpts.strategy = CacheStrategy::NetworkOnly;
    engine->get(url, noOpts);

    EXPECT_FALSE(index->has(url));

    // cache-first should have to fetch from network since network-only didn't cache
    GetResult cfResult = engine->get(url);
    EXPECT_FALSE(cfResult.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
    // NOW it should be in cache (from cache-first)
    EXPECT_TRUE(index->has(url));
}

TEST_F(StrategyLifecycleTest, NetworkOnly_ExistingCacheUntouched) {
    std::string url = "https://cdn.example.com/no-untouched.bin";
    populateCache(url, {1, 2, 3});
    setMockResponse(url, {4, 5, 6, 7, 8});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 5);

    // Existing cache entry should still be the original
    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->cachedBytes, 3);
}

TEST_F(StrategyLifecycleTest, NetworkOnly_NetworkFail_ReturnsError) {
    std::string url = "https://cdn.example.com/no-fail.bin";
    // No mock response → returns error

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 0);
    EXPECT_FALSE(index->has(url));
}

TEST_F(StrategyLifecycleTest, NetworkOnly_NetworkFail_NoCacheFallback) {
    std::string url = "https://cdn.example.com/no-nocachefallback.bin";
    populateCache(url, {1, 2, 3});
    // No mock response

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    GetResult result = engine->get(url, opts);

    // Should NOT fall back to cache — that's network-first behavior
    EXPECT_FALSE(result.fromCache);
}

// ─── network-only: events ───────────────────────────────────────

TEST_F(StrategyLifecycleTest, NetworkOnly_Events_NoStoredEvent) {
    std::string url = "https://cdn.example.com/no-events.bin";
    setMockResponse(url, {1, 2, 3});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    engine->get(url, opts);

    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadCompleted));
    EXPECT_FALSE(hasEvent(EventType::CacheStored));
    EXPECT_FALSE(hasEvent(EventType::CacheHit));
}

// ─── cross-strategy: verify isolation ───────────────────────────

TEST_F(StrategyLifecycleTest, CrossStrategy_CacheFirstThenNetworkOnlyDoesNotOverwrite) {
    std::string url = "https://cdn.example.com/cross.bin";
    setMockResponse(url, {1, 2, 3});

    // cache-first populates cache
    engine->get(url);
    EXPECT_TRUE(index->has(url));
    auto entry1 = index->get(url);
    EXPECT_EQ(entry1->cachedBytes, 3);

    // network-only with new data doesn't overwrite
    setMockResponse(url, {4, 5, 6, 7, 8, 9});
    GetOptions noOpts;
    noOpts.strategy = CacheStrategy::NetworkOnly;
    engine->get(url, noOpts);

    auto entry2 = index->get(url);
    EXPECT_EQ(entry2->cachedBytes, 3);  // unchanged
}
