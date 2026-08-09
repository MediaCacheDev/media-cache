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
#include <thread>
#include <chrono>

namespace fs = std::filesystem;
using namespace mediacache;

class ETagRevalidationTest : public ::testing::Test {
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
        tmpDir = fs::temp_directory_path() / ("mc_etag_test_" +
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
                       int64_t expiresAt = 0, const std::string& etag = {},
                       const std::string& lastModified = {}) {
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
        entry.complete = true;
        entry.etag = etag;
        entry.lastModified = lastModified;
        index->put(entry);
    }

    void setMockResponseWithETag(const std::string& url, const std::vector<uint8_t>& body,
                                  const std::string& etag,
                                  const std::string& cacheControl = {}) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["etag"] = etag;
        if (!cacheControl.empty()) {
            resp.headers["Cache-Control"] = cacheControl;
        }
        mockHttp->setResponse(url, resp);
    }
};

// ─── First fetch stores ETag from response headers ───

TEST_F(ETagRevalidationTest, FirstFetch_StoresETagInCacheEntry) {
    std::string url = "https://cdn.example.com/video.mp4";
    std::vector<uint8_t> data = {1, 2, 3, 4, 5};
    setMockResponseWithETag(url, data, "\"abc123\"");

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 5);

    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"abc123\"");
}

TEST_F(ETagRevalidationTest, FirstFetch_StoresLastModifiedInCacheEntry) {
    std::string url = "https://cdn.example.com/resource.mp4";
    std::vector<uint8_t> data = {10, 20, 30};

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = data;
    resp.headers["etag"] = "\"xyz789\"";
    resp.headers["last-modified"] = "Thu, 01 Jan 2026 00:00:00 GMT";
    mockHttp->setResponse(url, resp);

    engine->get(url);

    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"xyz789\"");
    EXPECT_EQ(entry->lastModified, "Thu, 01 Jan 2026 00:00:00 GMT");
}

// ─── Revalidation sends If-None-Match and receives 304 ───

TEST_F(ETagRevalidationTest, ExpiredEntry_SendsIfNoneMatch_Gets304) {
    std::string url = "https://cdn.example.com/revalidate.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    // Seed cache with expired entry carrying an ETag
    populateCache(url, data, nowMs() - 5000, "\"etag-v1\"");

    // Mock will return 304 when If-None-Match matches
    setMockResponseWithETag(url, data, "\"etag-v1\"", "max-age=3600");

    GetResult result = engine->get(url);

    // Should return from cache (304 revalidation)
    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);
    EXPECT_EQ(result.key, url);

    // Only one network request should have been made
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);

    // Verify If-None-Match was sent
    auto headers = mockHttp->getRequestHeaders(url);
    ASSERT_GE(headers.size(), 1u);
    auto inmIt = headers[0].find("If-None-Match");
    ASSERT_NE(inmIt, headers[0].end());
    EXPECT_EQ(inmIt->second, "\"etag-v1\"");
}

TEST_F(ETagRevalidationTest, ExpiredEntry_304_RefreshesTTL) {
    std::string url = "https://cdn.example.com/refresh-ttl.mp4";
    std::vector<uint8_t> data = {4, 5, 6};

    populateCache(url, data, nowMs() - 1000, "\"etag-ttl\"");

    setMockResponseWithETag(url, data, "\"etag-ttl\"", "max-age=7200");

    GetOptions opts;
    opts.ttl = 60;  // explicit 60s TTL
    engine->get(url, opts);

    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    // expiresAt should be refreshed to ~now + 60s
    EXPECT_GT(entry->expiresAt, nowMs());
    EXPECT_LE(entry->expiresAt, nowMs() + 61000);
}

TEST_F(ETagRevalidationTest, ExpiredEntry_SendsIfModifiedSince) {
    std::string url = "https://cdn.example.com/if-modified.mp4";
    std::vector<uint8_t> data = {7, 8, 9};

    populateCache(url, data, nowMs() - 1000, "", "Wed, 01 Jan 2025 00:00:00 GMT");

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = data;
    mockHttp->setResponse(url, resp);

    engine->get(url);

    auto headers = mockHttp->getRequestHeaders(url);
    ASSERT_GE(headers.size(), 1u);
    auto imsIt = headers[0].find("If-Modified-Since");
    ASSERT_NE(imsIt, headers[0].end());
    EXPECT_EQ(imsIt->second, "Wed, 01 Jan 2025 00:00:00 GMT");
}

TEST_F(ETagRevalidationTest, ExpiredEntry_SendsBothConditionalHeaders) {
    std::string url = "https://cdn.example.com/both-headers.mp4";
    std::vector<uint8_t> data = {1, 2};

    populateCache(url, data, nowMs() - 1000, "\"both-etag\"", "Tue, 15 Mar 2025 12:00:00 GMT");

    setMockResponseWithETag(url, data, "\"both-etag\"");

    engine->get(url);

    auto headers = mockHttp->getRequestHeaders(url);
    ASSERT_GE(headers.size(), 1u);

    auto inmIt = headers[0].find("If-None-Match");
    ASSERT_NE(inmIt, headers[0].end());
    EXPECT_EQ(inmIt->second, "\"both-etag\"");

    auto imsIt = headers[0].find("If-Modified-Since");
    ASSERT_NE(imsIt, headers[0].end());
    EXPECT_EQ(imsIt->second, "Tue, 15 Mar 2025 12:00:00 GMT");
}

// ─── Non-expired cache hit does NOT trigger network at all ───

TEST_F(ETagRevalidationTest, NonExpiredEntry_NoNetworkRequest) {
    std::string url = "https://cdn.example.com/fresh.mp4";
    std::vector<uint8_t> data = {10, 20};

    populateCache(url, data, nowMs() + 60000, "\"fresh-etag\"");

    GetResult result = engine->get(url);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

// ─── NetworkOnly skips conditional headers ───

TEST_F(ETagRevalidationTest, NetworkOnly_DoesNotSendConditionalHeaders) {
    std::string url = "https://cdn.example.com/netonly-etag.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    populateCache(url, data, nowMs() + 60000, "\"should-not-send\"");

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = {4, 5, 6, 7};
    mockHttp->setResponse(url, resp);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    engine->get(url, opts);

    auto headers = mockHttp->getRequestHeaders(url);
    ASSERT_GE(headers.size(), 1u);
    EXPECT_EQ(headers[0].count("If-None-Match"), 0u);
    EXPECT_EQ(headers[0].count("If-Modified-Since"), 0u);
}

// ─── ETag mismatch (changed content) triggers full re-download ───

TEST_F(ETagRevalidationTest, ETagMismatch_FullRedownload) {
    std::string url = "https://cdn.example.com/changed.mp4";
    std::vector<uint8_t> oldData = {1, 2, 3};
    std::vector<uint8_t> newData = {10, 20, 30, 40, 50};

    // Seed with old ETag
    populateCache(url, oldData, nowMs() - 5000, "\"old-etag\"");

    // Server has new ETag — will NOT match If-None-Match, returns 200
    setMockResponseWithETag(url, newData, "\"new-etag\"");

    GetResult result = engine->get(url);

    EXPECT_FALSE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 5);

    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"new-etag\"");
}

// ─── StaleWhileRevalidate: background revalidation sends conditional headers ───

TEST_F(ETagRevalidationTest, SWR_BackgroundRevalidation_SendsIfNoneMatch) {
    std::string url = "https://cdn.example.com/swr-etag.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    populateCache(url, data, nowMs() - 1000, "\"swr-etag-v1\"");

    setMockResponseWithETag(url, data, "\"swr-etag-v1\"", "max-age=3600");

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    GetResult result = engine->get(url, opts);

    EXPECT_TRUE(result.fromCache);
    EXPECT_EQ(result.sizeBytes, 3);

    // Wait for background revalidation
    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    EXPECT_GE(mockHttp->getRequestCount(url), 1);

    auto headers = mockHttp->getRequestHeaders(url);
    ASSERT_GE(headers.size(), 1u);
    auto inmIt = headers[0].find("If-None-Match");
    ASSERT_NE(inmIt, headers[0].end());
    EXPECT_EQ(inmIt->second, "\"swr-etag-v1\"");
}

TEST_F(ETagRevalidationTest, SWR_304_RefreshesExistingEntry) {
    std::string url = "https://cdn.example.com/swr-304.mp4";
    std::vector<uint8_t> data = {7, 8, 9};

    populateCache(url, data, nowMs() - 1000, "\"swr-etag-304\"");

    setMockResponseWithETag(url, data, "\"swr-etag-304\"", "max-age=3600");

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    opts.ttl = 120;
    engine->get(url, opts);

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    // TTL should have been refreshed by the background 304 handler
    EXPECT_GT(entry->expiresAt, nowMs());
    // Entry size should be unchanged (no re-download)
    EXPECT_EQ(entry->cachedBytes, 3);
}

TEST_F(ETagRevalidationTest, SWR_304_SubsequentCacheFirstHitsCache) {
    std::string url = "https://cdn.example.com/swr-304-then-cf.mp4";
    std::vector<uint8_t> data = {7, 8, 9};

    populateCache(url, data, nowMs() - 1000, "\"swr-304-cf\"");

    setMockResponseWithETag(url, data, "\"swr-304-cf\"", "max-age=3600");

    GetOptions swrOpts;
    swrOpts.strategy = CacheStrategy::StaleWhileRevalidate;
    swrOpts.ttl = 120;
    GetResult r1 = engine->get(url, swrOpts);
    EXPECT_TRUE(r1.fromCache);

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    // 304 should have refreshed TTL; cache-first should now hit cache
    mockHttp->setResponse(url, HttpResponse{});  // clear mock to catch accidental fetches
    GetResult r2 = engine->get(url);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(r2.sizeBytes, 3);
    // Only the SWR revalidation request should have been made (not the final get)
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(ETagRevalidationTest, SWR_200_NewBody_UpdatesCache) {
    std::string url = "https://cdn.example.com/swr-200-update.mp4";
    std::vector<uint8_t> v1Data = {1, 2, 3};
    std::vector<uint8_t> v2Data = {10, 20, 30, 40, 50};

    populateCache(url, v1Data, nowMs() - 1000, "\"etag-v1\"");

    // Server has new ETag — If-None-Match won't match, returns 200 with new body
    setMockResponseWithETag(url, v2Data, "\"etag-v2\"", "max-age=3600");

    GetOptions swrOpts;
    swrOpts.strategy = CacheStrategy::StaleWhileRevalidate;
    GetResult r1 = engine->get(url, swrOpts);
    EXPECT_TRUE(r1.fromCache);
    EXPECT_EQ(r1.sizeBytes, 3);  // returns stale v1

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    // Background revalidation should have fetched v2 and updated the cache
    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"etag-v2\"");
    EXPECT_EQ(entry->cachedBytes, 5);

    // Subsequent cache-first get should return updated data
    GetResult r2 = engine->get(url);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(r2.sizeBytes, 5);

    // Read back the actual file bytes and verify content matches v2
    ASSERT_FALSE(r2.uri.empty());
    std::ifstream fin(r2.uri, std::ios::binary);
    ASSERT_TRUE(fin.good());
    std::vector<uint8_t> diskBytes((std::istreambuf_iterator<char>(fin)),
                                    std::istreambuf_iterator<char>());
    EXPECT_EQ(diskBytes, v2Data);
}

// ─── CacheIndex persists ETag and Last-Modified across save/load ───

TEST_F(ETagRevalidationTest, CacheIndex_PersistsETagAcrossSaveLoad) {
    std::string url = "https://cdn.example.com/persist.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    setMockResponseWithETag(url, data, "\"persist-etag\"");

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = data;
    resp.headers["etag"] = "\"persist-etag\"";
    resp.headers["last-modified"] = "Mon, 10 Feb 2025 08:00:00 GMT";
    mockHttp->setResponse(url, resp);

    engine->get(url);

    // Verify stored
    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"persist-etag\"");
    EXPECT_EQ(entry->lastModified, "Mon, 10 Feb 2025 08:00:00 GMT");

    // Persist and reload index from disk
    index->persist();
    auto freshIndex = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
    freshIndex->load();

    auto reloaded = freshIndex->get(url);
    ASSERT_TRUE(reloaded.has_value());
    EXPECT_EQ(reloaded->etag, "\"persist-etag\"");
    EXPECT_EQ(reloaded->lastModified, "Mon, 10 Feb 2025 08:00:00 GMT");
}

// ─── Eviction: batch expired sweep preserves ETag entries ───

TEST_F(ETagRevalidationTest, EvictExpired_PreservesEntriesWithETag) {
    std::string url = "https://cdn.example.com/evict-etag.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    populateCache(url, data, nowMs() - 5000, "\"keep-me\"");

    int evicted = eviction->evict();

    // Entry should survive expired sweep because it has an ETag
    EXPECT_TRUE(index->has(url));
    auto entry = index->get(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->etag, "\"keep-me\"");
}

TEST_F(ETagRevalidationTest, EvictExpired_DeletesEntriesWithoutETag) {
    std::string url = "https://cdn.example.com/evict-no-etag.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    populateCache(url, data, nowMs() - 5000);

    eviction->evict();

    EXPECT_FALSE(index->has(url));
}

// ─── Eviction: size-based policy evicts ETag entries when over budget ───

TEST_F(ETagRevalidationTest, SizeEviction_EvictsETagEntriesWhenOverBudget) {
    // Recreate with a tiny 10-byte budget so our entries exceed it
    downloads->stop();
    EvictionConfig tinyConfig;
    tinyConfig.maxSizeBytes = 10;
    eviction = std::make_unique<EvictionManager>(*index, *store, tinyConfig);
    engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction);
    downloads->start();

    std::vector<uint8_t> bigData(20, 0xAA);  // 20 bytes > 10 byte budget

    populateCache("https://cdn.example.com/big-etag.mp4", bigData, nowMs() + 60000, "\"big-etag\"");

    int evicted = eviction->evict();

    // Size-based policy should evict even though entry has an ETag
    EXPECT_GT(evicted, 0);
    EXPECT_FALSE(index->has("https://cdn.example.com/big-etag.mp4"));
}

// ─── No ETag on entry: no conditional headers sent ───

TEST_F(ETagRevalidationTest, NoETag_NoConditionalHeaders) {
    std::string url = "https://cdn.example.com/no-etag.mp4";
    std::vector<uint8_t> data = {1, 2, 3};

    // Seed cache without ETag
    populateCache(url, data, nowMs() - 5000);

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = {4, 5, 6};
    mockHttp->setResponse(url, resp);

    engine->get(url);

    auto headers = mockHttp->getRequestHeaders(url);
    ASSERT_GE(headers.size(), 1u);
    EXPECT_EQ(headers[0].count("If-None-Match"), 0u);
    EXPECT_EQ(headers[0].count("If-Modified-Since"), 0u);
}
