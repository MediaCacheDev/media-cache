#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/event_emitter.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>
#include <chrono>
#include <mutex>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

class StrategyEventsTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<EventEmitter> emitter;
    std::unique_ptr<StrategyEngine> engine;

    std::mutex eventsMutex;
    std::vector<CacheEvent> capturedEvents;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_strat_events_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        emitter = std::make_unique<EventEmitter>();
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction, emitter.get());

        downloads->start();
    }

    void TearDown() override {
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    void captureAll() {
        for (int i = 0; i <= static_cast<int>(EventType::Error); i++) {
            emitter->on(static_cast<EventType>(i), [this](const CacheEvent& e) {
                std::lock_guard<std::mutex> lock(eventsMutex);
                capturedEvents.push_back(e);
            });
        }
    }

    std::vector<CacheEvent> eventsOfType(EventType type) {
        std::lock_guard<std::mutex> lock(eventsMutex);
        std::vector<CacheEvent> result;
        for (const auto& e : capturedEvents) {
            if (e.type == type) result.push_back(e);
        }
        return result;
    }

    bool hasEvent(EventType type) {
        return !eventsOfType(type).empty();
    }

    static int64_t nowMs() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
    }

    void populateCache(const std::string& cacheKey, const std::vector<uint8_t>& data,
                       int64_t expiresAt = 0) {
        store->writeRange(cacheKey, 0, data.data(), data.size());
        CacheEntry entry;
        entry.cacheKey = cacheKey;
        entry.url = cacheKey;
        entry.totalSize = static_cast<int64_t>(data.size());
        entry.cachedBytes = static_cast<int64_t>(data.size());
        entry.createdAt = nowMs();
        entry.lastAccessedAt = nowMs();
        entry.expiresAt = expiresAt;
        entry.complete = true;
        index->put(entry);
    }

    void setMockResponse(const std::string& url, const std::vector<uint8_t>& body,
                         int statusCode = 200) {
        HttpResponse resp;
        resp.statusCode = statusCode;
        resp.body = body;
        mockHttp->setResponse(url, resp);
    }
};

TEST_F(StrategyEventsTest, CacheFirst_Miss_EmitsRequestMissDownloadStored) {
    captureAll();

    std::string url = "https://example.com/miss.mp4";
    setMockResponse(url, {1, 2, 3, 4, 5});

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheMiss));
    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadCompleted));
    EXPECT_TRUE(hasEvent(EventType::CacheStored));
    EXPECT_FALSE(hasEvent(EventType::CacheHit));
    EXPECT_FALSE(hasEvent(EventType::DownloadFailed));

    auto requested = eventsOfType(EventType::MediaRequested);
    EXPECT_EQ(requested.size(), 1u);
    EXPECT_EQ(requested[0].cacheKey, url);

    auto stored = eventsOfType(EventType::CacheStored);
    EXPECT_EQ(stored.size(), 1u);
    EXPECT_EQ(stored[0].sizeBytes, 5);
}

TEST_F(StrategyEventsTest, CacheFirst_Hit_EmitsRequestAndHit) {
    captureAll();

    std::string url = "https://example.com/hit.mp4";
    populateCache(url, {10, 20, 30});

    GetResult result = engine->get(url);

    EXPECT_TRUE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheHit));
    EXPECT_FALSE(hasEvent(EventType::CacheMiss));
    EXPECT_FALSE(hasEvent(EventType::DownloadStarted));

    auto hits = eventsOfType(EventType::CacheHit);
    EXPECT_EQ(hits.size(), 1u);
    EXPECT_EQ(hits[0].cacheKey, url);
    EXPECT_EQ(hits[0].sizeBytes, 3);
}

TEST_F(StrategyEventsTest, CacheOnly_Miss_EmitsRequestAndMiss) {
    captureAll();

    std::string url = "https://example.com/cacheonly_miss.mp4";

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheMiss));
    EXPECT_FALSE(hasEvent(EventType::CacheHit));
    EXPECT_FALSE(hasEvent(EventType::DownloadStarted));
}

TEST_F(StrategyEventsTest, CacheOnly_Hit_EmitsRequestAndHit) {
    captureAll();

    std::string url = "https://example.com/cacheonly_hit.mp4";
    populateCache(url, {7, 8, 9});

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheHit));
    EXPECT_FALSE(hasEvent(EventType::CacheMiss));
}

TEST_F(StrategyEventsTest, NetworkFirst_Success_EmitsDownloadEvents) {
    captureAll();

    std::string url = "https://example.com/netfirst.mp4";
    setMockResponse(url, {1, 2, 3});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadCompleted));
    EXPECT_TRUE(hasEvent(EventType::CacheStored));
}

TEST_F(StrategyEventsTest, NetworkFirst_Fallback_EmitsHit) {
    captureAll();

    std::string url = "https://example.com/netfirst_fallback.mp4";
    populateCache(url, {4, 5, 6});
    // No mock response - network will fail, falls back to cache

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheHit));
}

TEST_F(StrategyEventsTest, NetworkOnly_EmitsDownloadEvents_NotStored) {
    captureAll();

    std::string url = "https://example.com/netonly.mp4";
    setMockResponse(url, {1, 2, 3, 4});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadCompleted));
    EXPECT_FALSE(hasEvent(EventType::CacheStored));
    EXPECT_FALSE(hasEvent(EventType::CacheHit));
}

TEST_F(StrategyEventsTest, SWR_Hit_EmitsHit) {
    captureAll();

    std::string url = "https://example.com/swr.mp4";
    populateCache(url, {1, 2, 3});
    setMockResponse(url, {4, 5, 6, 7});

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheHit));
}

TEST_F(StrategyEventsTest, DownloadFailure_EmitsDownloadFailed) {
    captureAll();

    std::string url = "https://example.com/fail.mp4";
    HttpResponse failResp;
    failResp.statusCode = 500;
    failResp.body = {};
    mockHttp->setResponse(url, failResp);

    GetResult result = engine->get(url);

    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadFailed));
    EXPECT_FALSE(hasEvent(EventType::DownloadCompleted));
    EXPECT_FALSE(hasEvent(EventType::CacheStored));
}

TEST_F(StrategyEventsTest, NoEmitter_DoesNotCrash) {
    auto engineNoEvents = std::make_unique<StrategyEngine>(
        *index, *store, *downloads, *eviction, nullptr);

    std::string url = "https://example.com/no_emitter.mp4";
    setMockResponse(url, {1, 2, 3});

    EXPECT_NO_THROW(engineNoEvents->get(url));
}

TEST_F(StrategyEventsTest, EventOrderIsCorrect) {
    captureAll();

    std::string url = "https://example.com/order.mp4";
    setMockResponse(url, {1, 2, 3});

    engine->get(url);

    std::lock_guard<std::mutex> lock(eventsMutex);
    ASSERT_GE(capturedEvents.size(), 5u);

    EXPECT_EQ(capturedEvents[0].type, EventType::MediaRequested);
    EXPECT_EQ(capturedEvents[1].type, EventType::CacheMiss);
    EXPECT_EQ(capturedEvents[2].type, EventType::DownloadStarted);
    EXPECT_EQ(capturedEvents[3].type, EventType::DownloadCompleted);
    EXPECT_EQ(capturedEvents[4].type, EventType::CacheStored);
}

TEST_F(StrategyEventsTest, EventKeyMatchesRequest) {
    captureAll();

    std::string url = "https://example.com/keymatch.mp4";
    setMockResponse(url, {1, 2, 3});

    GetOptions opts;
    opts.cacheKey = "custom-key-123";
    engine->get(url, opts);

    std::lock_guard<std::mutex> lock(eventsMutex);
    for (const auto& e : capturedEvents) {
        EXPECT_EQ(e.cacheKey, "custom-key-123") << "Event type " << static_cast<int>(e.type) << " has wrong key";
    }
}

TEST_F(StrategyEventsTest, TTL_Expired_EmitsMissAndFetches) {
    captureAll();

    std::string url = "https://example.com/expired.mp4";
    populateCache(url, {1, 2, 3}, nowMs() - 5000);
    setMockResponse(url, {4, 5, 6, 7});

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_TRUE(hasEvent(EventType::MediaRequested));
    EXPECT_TRUE(hasEvent(EventType::CacheMiss));
    EXPECT_TRUE(hasEvent(EventType::DownloadStarted));
    EXPECT_TRUE(hasEvent(EventType::DownloadCompleted));
    EXPECT_TRUE(hasEvent(EventType::CacheStored));
}
