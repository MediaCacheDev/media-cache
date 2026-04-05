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
#include <unordered_map>

namespace fs = std::filesystem;
using namespace mediacache;

using Headers = std::unordered_map<std::string, std::string>;

// ─── Unit tests for resolveTtl (pure function, no I/O) ───────────

TEST(ResolveTtl, ExplicitOptsTtlTakesPrecedence) {
    Headers h{{"cache-control", "max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, 600, kTtlUnset, false), 600);
}

TEST(ResolveTtl, ExplicitOptsTtlZeroMeansExpireImmediately) {
    Headers h{{"cache-control", "max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, 0, kTtlUnset, false), 0);
}

TEST(ResolveTtl, ExplicitOptsTtlNegativePassedThrough) {
    Headers h{{"cache-control", "max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, -5, kTtlUnset, false), -5);
}

TEST(ResolveTtl, DefaultTtlUsedWhenOptsUnset) {
    Headers h{{"cache-control", "no-store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, 7200, false), 7200);
}

TEST(ResolveTtl, DefaultTtlZeroMeansExpireImmediately) {
    Headers h{{"cache-control", "max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, 0, false), 0);
}

TEST(ResolveTtl, IgnoreServerHeadersReturnsUnset) {
    Headers h{{"cache-control", "no-store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, true), kTtlUnset);
}

TEST(ResolveTtl, MaxAgeParseSimple) {
    Headers h{{"cache-control", "max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 3600);
}

TEST(ResolveTtl, NoStoreReturnZero) {
    Headers h{{"cache-control", "no-store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

TEST(ResolveTtl, ImmutableReturnsUnset) {
    Headers h{{"cache-control", "immutable"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, NoHeadersReturnsUnset) {
    Headers h;
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

// ─── Case-insensitive directive matching (RFC 7234) ──────────────

TEST(ResolveTtl, MaxAgeTitleCase) {
    Headers h{{"Cache-Control", "Max-Age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 3600);
}

TEST(ResolveTtl, MaxAgeAllCaps) {
    Headers h{{"CACHE-CONTROL", "MAX-AGE=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 3600);
}

TEST(ResolveTtl, NoStoreTitleCase) {
    Headers h{{"Cache-Control", "No-Store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

TEST(ResolveTtl, NoStoreAllCaps) {
    Headers h{{"cache-control", "NO-STORE"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

TEST(ResolveTtl, ImmutableAllCaps) {
    Headers h{{"cache-control", "IMMUTABLE"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, ImmutableTitleCase) {
    Headers h{{"cache-control", "Immutable"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, MixedCaseNoStoreWithMaxAge) {
    Headers h{{"cache-control", "No-Store, Max-Age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

// ─── Malformed / unusual headers ────────────────────────────────

TEST(ResolveTtl, MaxAgeLettersInsteadOfDigits) {
    Headers h{{"cache-control", "max-age=abc"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, MaxAgeNegativeNumber) {
    Headers h{{"cache-control", "max-age=-1"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, MaxAgeZero) {
    Headers h{{"cache-control", "max-age=0"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

TEST(ResolveTtl, MaxAgeDecimal) {
    Headers h{{"cache-control", "max-age=1.5"}};
    // regex matches "1" before the "."
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 1);
}

TEST(ResolveTtl, MaxAgeEmptyValue) {
    Headers h{{"cache-control", "max-age="}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, EmptyCacheControl) {
    Headers h{{"cache-control", ""}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, TotallyBogusValue) {
    Headers h{{"cache-control", "totally-bogus-value"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, NoCacheNotTreatedAsNoStore) {
    Headers h{{"cache-control", "no-cache"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, ConflictNoStoreWinsOverMaxAge) {
    Headers h{{"cache-control", "no-store, max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

TEST(ResolveTtl, ConflictMaxAgeBeforeNoStore) {
    Headers h{{"cache-control", "max-age=3600, no-store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

TEST(ResolveTtl, ConflictImmutableWinsOverNoStore) {
    Headers h{{"cache-control", "immutable, no-store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), kTtlUnset);
}

TEST(ResolveTtl, HugeMaxAge) {
    Headers h{{"cache-control", "max-age=99999999999"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 99999999999LL);
}

TEST(ResolveTtl, PrivateWithMaxAge) {
    Headers h{{"cache-control", "private, max-age=300"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 300);
}

TEST(ResolveTtl, MaxAgeZeroMustRevalidate) {
    Headers h{{"cache-control", "max-age=0, must-revalidate"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false), 0);
}

// ─── Strategy + TTL integration tests ───────────────────────────

class TTLStrategyTest : public ::testing::Test {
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
        tmpDir = fs::temp_directory_path() / ("mc_ttl_test_" +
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

    void setMockResponse(const std::string& url, const std::vector<uint8_t>& body,
                         const Headers& headers = {}, int statusCode = 200) {
        HttpResponse resp;
        resp.statusCode = statusCode;
        resp.body = body;
        resp.headers = headers;
        resp.headers["content-length"] = std::to_string(body.size());
        mockHttp->setResponse(url, resp);
    }
};

TEST_F(TTLStrategyTest, ServerMaxAge_CacheFirstRespectsIt) {
    std::string url = "https://example.com/maxage.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "max-age=3600"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, ServerNoStore_CacheFirstRefetchesEveryTime) {
    std::string url = "https://example.com/nostore.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_FALSE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}

TEST_F(TTLStrategyTest, ExplicitTtl_OverridesServerNoStore) {
    std::string url = "https://example.com/override.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    GetOptions opts;
    opts.ttl = 3600;
    auto r1 = engine->get(url, opts);
    auto r2 = engine->get(url, opts);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, PerRequestIgnoreServerHeaders_IgnoresNoStore) {
    std::string url = "https://example.com/ignore-per.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    GetOptions opts;
    opts.ignoreServerHeaders = true;
    auto r1 = engine->get(url, opts);
    auto r2 = engine->get(url, opts);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, GlobalIgnoreServerHeaders_IgnoresNoStore) {
    std::string url = "https://example.com/ignore-global.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    engine->setIgnoreServerHeaders(true);

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, ServerImmutable_CachedForever) {
    std::string url = "https://example.com/immutable.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "immutable"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, DefaultTtl_OverridesServerNoStore) {
    std::string url = "https://example.com/defttl.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    engine->setDefaultTTL(3600);

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, NoHeaders_CachedForever) {
    std::string url = "https://example.com/noheaders.bin";
    setMockResponse(url, {1, 2, 3});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, CasingSensitivity_MaxAgeUpperCase) {
    std::string url = "https://example.com/ucma.bin";
    setMockResponse(url, {1, 2, 3}, {{"Cache-Control", "MAX-AGE=3600"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, CasingSensitivity_NoStoreUpperCase) {
    std::string url = "https://example.com/ucns.bin";
    setMockResponse(url, {1, 2, 3}, {{"Cache-Control", "NO-STORE"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_FALSE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}

TEST_F(TTLStrategyTest, NetworkFirst_WithNoStoreHitsOriginTwice) {
    std::string url = "https://example.com/nf-ns.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    auto r1 = engine->get(url, opts);
    auto r2 = engine->get(url, opts);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_FALSE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}

TEST_F(TTLStrategyTest, NetworkOnly_AlwaysHitsOriginRegardlessOfHeaders) {
    std::string url = "https://example.com/no.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "max-age=3600"}});

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    engine->get(url, opts);
    engine->get(url, opts);

    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}

TEST_F(TTLStrategyTest, ExplicitTtlZero_ExpiresImmediately) {
    std::string url = "https://example.com/ttl0.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "max-age=3600"}});

    GetOptions opts;
    opts.ttl = 0;
    auto r1 = engine->get(url, opts);
    auto r2 = engine->get(url, opts);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_FALSE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}
