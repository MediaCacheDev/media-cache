#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <thread>
#include <chrono>
#include <algorithm>
#include <vector>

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

static std::vector<uint8_t> readWholeFile(const std::string& path) {
    std::ifstream in(path, std::ios::binary);
    return {std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
}

TEST_F(StrategyTest, NetworkOnly_ReturnsTheBodyAtAPathOutsideTheCache) {
    std::string url = "https://example.com/netonly-file.mp4";
    populateCache(url, {1, 1, 1});
    setMockResponse(url, {2, 2, 2, 2});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    opts.strategySet = true;
    GetResult result = engine->get(url, opts);

    ASSERT_FALSE(result.uri.empty()) << result.error;
    EXPECT_EQ(readWholeFile(result.uri), (std::vector<uint8_t>{2, 2, 2, 2}));
    EXPECT_EQ(fs::path(result.uri).extension(), ".mp4") << "players sniff the extension";

    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->totalSize, 3) << "the cached entry must keep its own bytes";
    EXPECT_EQ(store->readRange(url, 0, 3), (std::vector<uint8_t>{1, 1, 1}));
}

TEST_F(StrategyTest, NetworkOnly_BodyIsRemovedByClearAndWhenTheStoreReopens) {
    std::string url = "https://example.com/netonly-gone.bin";
    setMockResponse(url, {5, 5});
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    opts.strategySet = true;

    GetResult first = engine->get(url, opts);
    ASSERT_TRUE(fs::exists(first.uri));
    store->deleteAllData();
    EXPECT_FALSE(fs::exists(first.uri));

    GetResult second = engine->get(url, opts);
    ASSERT_TRUE(fs::exists(second.uri));
    RangeStore reopened(tmpDir / "data");
    EXPECT_FALSE(fs::exists(second.uri));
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

TEST_F(StrategyTest, Prefetch_Idempotent) {
    // A fresh cached entry must NOT be re-fetched (cache-first → idempotent).
    std::string url = "https://example.com/warm.mp4";
    populateCache(url, {1, 2, 3});
    setMockResponse(url, {4, 5, 6, 7});

    engine->prefetch(std::vector<std::string>{url});
    std::this_thread::sleep_for(std::chrono::milliseconds(300));

    EXPECT_EQ(mockHttp->getRequestCount(url), 0) << "prefetch re-fetched a fresh entry";
}

TEST_F(StrategyTest, Prefetch_PerItemCacheKey) {
    // The entry-list form lets each URL land on its OWN distinct key.
    std::string urlA = "https://example.com/a.mp4";
    std::string urlB = "https://example.com/b.mp4";
    setMockResponse(urlA, {1, 2, 3});
    setMockResponse(urlB, {4, 5, 6});

    PrefetchItem itemA;
    itemA.url = urlA;
    itemA.optionsSet = true;
    itemA.options.cacheKey = "key-a";

    PrefetchItem itemB;
    itemB.url = urlB;
    itemB.optionsSet = true;
    itemB.options.cacheKey = "key-b";

    engine->prefetch(std::vector<PrefetchItem>{itemA, itemB});
    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    EXPECT_TRUE(index->has("key-a")) << "per-item cacheKey 'key-a' not stored";
    EXPECT_TRUE(index->has("key-b")) << "per-item cacheKey 'key-b' not stored";
    auto a = index->get("key-a");
    ASSERT_TRUE(a.has_value());
    EXPECT_EQ(a->url, urlA);
}

TEST_F(StrategyTest, Prefetch_SharedCacheKeyIgnored) {
    // A cacheKey on the SHARED layer must be ignored (it would collide across
    // every URL). Both URLs must land on their own URL-derived keys instead.
    std::string urlA = "https://example.com/c1.mp4";
    std::string urlB = "https://example.com/c2.mp4";
    setMockResponse(urlA, {1});
    setMockResponse(urlB, {2});

    GetOptions shared;
    shared.cacheKey = "collision-key";
    engine->prefetch(std::vector<std::string>{urlA, urlB}, shared);
    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    EXPECT_FALSE(index->has("collision-key")) << "shared cacheKey was wrongly applied";
    EXPECT_TRUE(index->has(urlA));
    EXPECT_TRUE(index->has(urlB));
}

TEST_F(StrategyTest, Prefetch_SharedOptions_ItemWins_TagsUnion) {
    // shared tags apply to all; a per-item tag is UNIONED (not replaced).
    std::string urlShared = "https://example.com/s.mp4";
    std::string urlItem = "https://example.com/i.mp4";
    setMockResponse(urlShared, {1});
    setMockResponse(urlItem, {2});

    PrefetchItem plain;
    plain.url = urlShared;  // optionsSet=false → inherits shared wholesale

    PrefetchItem tagged;
    tagged.url = urlItem;
    tagged.optionsSet = true;
    tagged.options.tags = {"item-only"};

    GetOptions shared;
    shared.tags = {"shared"};

    engine->prefetch(std::vector<PrefetchItem>{plain, tagged}, shared);
    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    auto s = index->get(urlShared);
    auto i = index->get(urlItem);
    ASSERT_TRUE(s.has_value());
    ASSERT_TRUE(i.has_value());
    // Inherited entry: shared tag only.
    EXPECT_NE(std::find(s->tags.begin(), s->tags.end(), "shared"), s->tags.end());
    // Overriding entry: BOTH the shared tag and its own tag (union).
    EXPECT_NE(std::find(i->tags.begin(), i->tags.end(), "shared"), i->tags.end());
    EXPECT_NE(std::find(i->tags.begin(), i->tags.end(), "item-only"), i->tags.end());
}

TEST_F(StrategyTest, CacheLevelStrategy) {
    std::string url = "https://example.com/default.mp4";
    populateCache(url, {1, 2, 3});

    std::vector<uint8_t> freshData = {4, 5, 6, 7};
    setMockResponse(url, freshData);

    engine->setStrategy(CacheStrategy::NetworkOnly);

    // Default GetOptions has strategy=CacheFirst, which defers to strategy_
    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 4);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}
