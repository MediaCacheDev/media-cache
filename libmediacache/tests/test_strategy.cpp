#include <gtest/gtest.h>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>
#include <chrono>

namespace fs = std::filesystem;
using namespace mediacache;

class StrategyTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<StrategyEngine> engine;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_strategy_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction);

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

    void populateCache(const std::string& key, const std::vector<uint8_t>& data,
                       int64_t expiresAt = 0, std::vector<std::string> tags = {}) {
        store->writeRange(key, 0, data.data(), data.size());

        CacheEntry entry;
        entry.key = key;
        entry.url = key;
        entry.totalSize = static_cast<int64_t>(data.size());
        entry.cachedBytes = static_cast<int64_t>(data.size());
        entry.cachedPercent = 100.0;
        entry.createdAt = nowMs();
        entry.lastAccessedAt = nowMs();
        entry.expiresAt = expiresAt;
        entry.tags = std::move(tags);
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

TEST_F(StrategyTest, CacheFirst_Miss) {
    std::string url = "https://example.com/miss.mp4";
    std::vector<uint8_t> data = {1, 2, 3, 4, 5};
    setMockResponse(url, data);

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 5);
    EXPECT_EQ(result.key, url);
    EXPECT_TRUE(index->has(url));
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyTest, CacheFirst_Hit) {
    std::string url = "https://example.com/hit.mp4";
    std::vector<uint8_t> data = {10, 20, 30};
    populateCache(url, data);

    GetResult result = engine->get(url);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(result.key, url);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

TEST_F(StrategyTest, NetworkFirst_Success) {
    std::string url = "https://example.com/netfirst.mp4";
    std::vector<uint8_t> data = {1, 2, 3};
    setMockResponse(url, data);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyTest, NetworkFirst_FallbackToCache) {
    std::string url = "https://example.com/fallback.mp4";
    std::vector<uint8_t> data = {7, 8, 9};
    populateCache(url, data);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(result.key, url);
}

TEST_F(StrategyTest, CacheOnly_Hit) {
    std::string url = "https://example.com/cacheonly.mp4";
    std::vector<uint8_t> data = {4, 5, 6};
    populateCache(url, data);

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

TEST_F(StrategyTest, CacheOnly_Miss) {
    std::string url = "https://example.com/notincache.mp4";

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 0);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

TEST_F(StrategyTest, NetworkOnly) {
    std::string url = "https://example.com/netonly.mp4";
    populateCache(url, {1, 1, 1});

    std::vector<uint8_t> freshData = {2, 2, 2, 2};
    setMockResponse(url, freshData);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    GetResult result = engine->get(url, opts);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 4);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyTest, StaleWhileRevalidate) {
    std::string url = "https://example.com/swr.mp4";
    std::vector<uint8_t> staleData = {1, 2, 3};
    populateCache(url, staleData, nowMs() - 1000);
    setMockResponse(url, {4, 5, 6, 7});

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(result.key, url);

    // Background revalidation is async; give it time to complete
    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    EXPECT_GE(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyTest, CustomCacheKey) {
    std::string url = "https://example.com/resource?v=123";
    std::string customKey = "my-custom-key";
    setMockResponse(url, {10, 20});

    GetOptions opts;
    opts.cacheKey = customKey;
    GetResult result = engine->get(url, opts);

    EXPECT_EQ(result.key, customKey);
    EXPECT_TRUE(index->has(customKey));
    EXPECT_FALSE(index->has(url));
}

TEST_F(StrategyTest, TTL_Expiry) {
    std::string url = "https://example.com/ttl.mp4";
    std::vector<uint8_t> staleData = {1, 2, 3};
    populateCache(url, staleData, nowMs() - 5000);

    std::vector<uint8_t> freshData = {4, 5, 6, 7};
    setMockResponse(url, freshData);

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 4);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(StrategyTest, Prefetch) {
    std::vector<std::string> urls = {
        "https://example.com/prefetch1.mp4",
        "https://example.com/prefetch2.mp4",
        "https://example.com/prefetch3.mp4"
    };
    for (const auto& url : urls) {
        setMockResponse(url, {1, 2, 3});
    }

    engine->prefetch(urls);

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    for (const auto& url : urls) {
        EXPECT_GE(mockHttp->getRequestCount(url), 1) << "prefetch missed " << url;
    }
}

TEST_F(StrategyTest, DefaultStrategy) {
    std::string url = "https://example.com/default.mp4";
    populateCache(url, {1, 2, 3});

    std::vector<uint8_t> freshData = {4, 5, 6, 7};
    setMockResponse(url, freshData);

    engine->setDefaultStrategy(CacheStrategy::NetworkOnly);

    // Default GetOptions has strategy=CacheFirst, which defers to defaultStrategy_
    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 4);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}
