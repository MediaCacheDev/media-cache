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
#include <thread>
#include <chrono>
#include <unordered_map>

namespace fs = std::filesystem;
using namespace mediacache;

using Headers = std::unordered_map<std::string, std::string>;

// ─── Unit tests for resolveTtl (pure function, no I/O) ───────────

TEST(ResolveTtl, ExplicitOptsTtlTakesPrecedence) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, 600, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 600);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, ExplicitOptsTtlZeroMeansExpireImmediately) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, 0, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 0);
    EXPECT_FALSE(r.stale);
}

// Every negative means "not specified", not "expired five seconds ago" — so a
// stray one falls through to the headers rather than backdating the entry.
TEST(ResolveTtl, NegativeOptsTtlIsUnsetAndFallsThroughToHeaders) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, -5, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 3600);
}

TEST(ResolveTtl, NegativeDefaultTtlIsUnsetAndFallsThroughToHeaders) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, kTtlUnset, -5, false);
    EXPECT_EQ(r.ttl, 3600);
}

TEST(ResolveTtl, DefaultTtlUsedWhenOptsUnset) {
    Headers h{{"cache-control", "no-store"}};
    auto r = resolveTtl(h, kTtlUnset, 7200, false);
    EXPECT_EQ(r.ttl, 7200);
}

TEST(ResolveTtl, DefaultTtlZeroMeansExpireImmediately) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, kTtlUnset, 0, false);
    EXPECT_EQ(r.ttl, 0);
}

TEST(ResolveTtl, IgnoreServerHeadersReturnsUnset) {
    Headers h{{"cache-control", "no-store"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, true);
    EXPECT_EQ(r.ttl, kTtlUnset);
}

TEST(ResolveTtl, IgnoreServerHeadersPlusDefaultTtl_UserTtlWinsOverMaxAge) {
    // Contract: when the server sends its own TTL (max-age=10) but the user
    // has asked to ignore server headers AND supplied a defaultTtl of 3600,
    // we must honour 3600 — not the server's 10, and not "unset/forever".
    Headers h{{"cache-control", "max-age=10"}};
    auto r = resolveTtl(h, kTtlUnset, 3600, true);
    EXPECT_EQ(r.ttl, 3600);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, IgnoreServerHeadersPlusOptsTtl_UserTtlWinsOverMaxAge) {
    Headers h{{"cache-control", "max-age=10"}};
    auto r = resolveTtl(h, 7200, kTtlUnset, true);
    EXPECT_EQ(r.ttl, 7200);
}

TEST(ResolveTtl, MaxAgeParseSimple) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 3600);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, NoStoreIsIgnored) {
    // `no-store` is intentionally not honoured — fetching through MediaCache is
    // intent to cache. The header is a no-op → cache-forever (ttl unset).
    Headers h{{"cache-control", "no-store"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, kTtlUnset);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, NoStoreWithMaxAgeAppliesMaxAge) {
    // With no-store ignored, a co-present max-age applies as a normal TTL.
    Headers h{{"cache-control", "no-store, max-age=3600"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 3600);
}

TEST(ResolveTtl, ImmutableReturnsUnset) {
    Headers h{{"cache-control", "immutable"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, kTtlUnset);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, NoHeadersReturnsUnset) {
    Headers h;
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, kTtlUnset);
    EXPECT_FALSE(r.stale);
}

// ─── no-cache / must-revalidate → stale ──────────────────────────

TEST(ResolveTtl, NoCacheMarksStale) {
    Headers h{{"cache-control", "no-cache"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_TRUE(r.stale);
    EXPECT_EQ(r.ttl, kTtlUnset);
}

TEST(ResolveTtl, MustRevalidateMarksStale) {
    Headers h{{"cache-control", "must-revalidate"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_TRUE(r.stale);
    EXPECT_EQ(r.ttl, kTtlUnset);
}

TEST(ResolveTtl, NoCacheWithMaxAgeStaleAndTtl) {
    Headers h{{"cache-control", "no-cache, max-age=3600"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_TRUE(r.stale);
    EXPECT_EQ(r.ttl, 3600);
}

TEST(ResolveTtl, MustRevalidateWithMaxAgeZero) {
    Headers h{{"cache-control", "max-age=0, must-revalidate"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_TRUE(r.stale);
    EXPECT_EQ(r.ttl, 0);
}

TEST(ResolveTtl, ExplicitTtlOverridesNoCache) {
    Headers h{{"cache-control", "no-cache"}};
    auto r = resolveTtl(h, 3600, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 3600);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, DefaultTtlOverridesNoCache) {
    Headers h{{"cache-control", "no-cache"}};
    auto r = resolveTtl(h, kTtlUnset, 600, false);
    EXPECT_EQ(r.ttl, 600);
    EXPECT_FALSE(r.stale);
}

// ─── Case-insensitive directive matching (RFC 7234) ──────────────

TEST(ResolveTtl, MaxAgeTitleCase) {
    Headers h{{"Cache-Control", "Max-Age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 3600);
}

TEST(ResolveTtl, MaxAgeAllCaps) {
    Headers h{{"CACHE-CONTROL", "MAX-AGE=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 3600);
}

TEST(ResolveTtl, NoStoreTitleCaseIgnored) {
    Headers h{{"Cache-Control", "No-Store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, NoStoreAllCapsIgnored) {
    Headers h{{"cache-control", "NO-STORE"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, ImmutableAllCaps) {
    Headers h{{"cache-control", "IMMUTABLE"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, ImmutableTitleCase) {
    Headers h{{"cache-control", "Immutable"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, MixedCaseNoStoreWithMaxAgeAppliesMaxAge) {
    Headers h{{"cache-control", "No-Store, Max-Age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 3600);
}

// ─── Malformed / unusual headers ────────────────────────────────

TEST(ResolveTtl, MaxAgeLettersInsteadOfDigits) {
    Headers h{{"cache-control", "max-age=abc"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, MaxAgeNegativeNumber) {
    Headers h{{"cache-control", "max-age=-1"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, MaxAgeZero) {
    Headers h{{"cache-control", "max-age=0"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 0);
}

TEST(ResolveTtl, MaxAgeDecimal) {
    Headers h{{"cache-control", "max-age=1.5"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 1);
}

TEST(ResolveTtl, MaxAgeEmptyValue) {
    Headers h{{"cache-control", "max-age="}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, EmptyCacheControl) {
    Headers h{{"cache-control", ""}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, TotallyBogusValue) {
    Headers h{{"cache-control", "totally-bogus-value"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, kTtlUnset);
}

TEST(ResolveTtl, NoStoreBeforeMaxAgeAppliesMaxAge) {
    Headers h{{"cache-control", "no-store, max-age=3600"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 3600);
}

TEST(ResolveTtl, MaxAgeBeforeNoStoreAppliesMaxAge) {
    Headers h{{"cache-control", "max-age=3600, no-store"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 3600);
}

TEST(ResolveTtl, ImmutableWithNoStoreReturnsUnset) {
    Headers h{{"cache-control", "immutable, no-store"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, kTtlUnset);
}

TEST(ResolveTtl, HugeMaxAge) {
    Headers h{{"cache-control", "max-age=99999999999"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 99999999999LL);
}

TEST(ResolveTtl, PrivateWithMaxAge) {
    Headers h{{"cache-control", "private, max-age=300"}};
    EXPECT_EQ(resolveTtl(h, kTtlUnset, kTtlUnset, false).ttl, 300);
}

TEST(ResolveTtl, NoCacheTitleCase) {
    Headers h{{"Cache-Control", "No-Cache"}};
    EXPECT_TRUE(resolveTtl(h, kTtlUnset, kTtlUnset, false).stale);
}

TEST(ResolveTtl, MustRevalidateTitleCase) {
    Headers h{{"Cache-Control", "Must-Revalidate, Max-Age=600"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_TRUE(r.stale);
    EXPECT_EQ(r.ttl, 600);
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

TEST_F(TTLStrategyTest, ServerNoStore_IsIgnoredAndCached) {
    // `no-store` is intentionally not honoured: the payload is cached like any
    // other, so the second get() is a cache hit and the origin is hit once.
    std::string url = "https://example.com/nostore.bin";
    setMockResponse(url, {1, 2, 3}, {{"cache-control", "no-store"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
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

TEST_F(TTLStrategyTest, CasingSensitivity_NoStoreUpperCaseIgnored) {
    // Upper-case `NO-STORE` is still ignored → cached on the second get().
    std::string url = "https://example.com/ucns.bin";
    setMockResponse(url, {1, 2, 3}, {{"Cache-Control", "NO-STORE"}});

    auto r1 = engine->get(url);
    auto r2 = engine->get(url);

    EXPECT_FALSE(r1.fromCache);
    EXPECT_TRUE(r2.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(TTLStrategyTest, NetworkFirst_AlwaysHitsOrigin) {
    // NetworkFirst re-fetches from origin every time regardless of headers.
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

// ─── stale-while-revalidate parsing ──────────────────────────────

TEST(ResolveTtl, SwrSecondsParseSimple) {
    Headers h{{"cache-control", "max-age=60, stale-while-revalidate=300"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 60);
    EXPECT_EQ(r.swrSeconds, 300);
    EXPECT_FALSE(r.stale);
}

TEST(ResolveTtl, SwrSecondsZero) {
    Headers h{{"cache-control", "max-age=0, stale-while-revalidate=0"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 0);
    EXPECT_EQ(r.swrSeconds, 0);
}

TEST(ResolveTtl, SwrSecondsMissingReturnsNegativeOne) {
    Headers h{{"cache-control", "max-age=3600"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 3600);
    EXPECT_EQ(r.swrSeconds, -1);
}

TEST(ResolveTtl, SwrSecondsWithNoCacheStale) {
    Headers h{{"cache-control", "no-cache, stale-while-revalidate=600"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_TRUE(r.stale);
    EXPECT_EQ(r.swrSeconds, 600);
}

TEST(ResolveTtl, SwrSecondsCaseInsensitive) {
    Headers h{{"Cache-Control", "Max-Age=60, Stale-While-Revalidate=300"}};
    auto r = resolveTtl(h, kTtlUnset, kTtlUnset, false);
    EXPECT_EQ(r.swrSeconds, 300);
}

TEST(ResolveTtl, SwrSecondsExplicitTtlIgnoresHeaders) {
    Headers h{{"cache-control", "max-age=60, stale-while-revalidate=300"}};
    auto r = resolveTtl(h, 120, kTtlUnset, false);
    EXPECT_EQ(r.ttl, 120);
    EXPECT_EQ(r.swrSeconds, -1);
}

TEST(ResolveTtl, SwrSecondsDefaultTtlIgnoresHeaders) {
    Headers h{{"cache-control", "max-age=60, stale-while-revalidate=300"}};
    auto r = resolveTtl(h, kTtlUnset, 120, false);
    EXPECT_EQ(r.ttl, 120);
    EXPECT_EQ(r.swrSeconds, -1);
}
