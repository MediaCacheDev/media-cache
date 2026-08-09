// Offline / failing-transport behavior of the five strategies.
//
// Verifies the error contract (a failed fetch carries `GetResult.error`
// instead of returning a fully-empty result) and the stale-if-error
// (RFC 5861) last-resort fallback:
//   - fresh cached entry   → always an acceptable fallback,
//   - expired cached entry → served only within the staleIfError window
//     (default: unlimited) and only AFTER a failed network attempt,
//   - nothing cached       → the network error surfaces on `result.error`,
//   - cache-only miss      → `result.error` set, no network attempt.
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

namespace fs = std::filesystem;
using namespace mediacache;

class StrategyOfflineTest : public ::testing::Test {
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
        tmpDir = fs::temp_directory_path() / ("mc_strategy_offline_test_" +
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
                       int64_t expiresAt = 0, int64_t swrExpiresAt = 0) {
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
        entry.swrExpiresAt = swrExpiresAt;
        entry.complete = true;
        index->put(entry);
    }

    // Transport-level failure: status 0 + error message (the mock returns
    // 404 "Not Found" for any URL without a canned response, which also
    // exercises the failing path — this helper makes the OFFLINE case
    // explicit and carries a recognisable message).
    void setOffline(const std::string& url) {
        HttpResponse resp;
        resp.statusCode = 0;
        resp.error = "connection refused (offline)";
        mockHttp->setResponse(url, resp);
    }
};

// ── cache-first ──────────────────────────────────────────────────────────────

TEST_F(StrategyOfflineTest, CacheFirst_MissAndNetworkFail_CarriesError) {
    std::string url = "https://example.com/offline-miss.bin";
    setOffline(url);

    GetResult r = engine->get(url);

    EXPECT_TRUE(r.uri.empty());
    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty()) << "download failure must surface on result.error";
    EXPECT_NE(r.error.find("connection refused"), std::string::npos) << r.error;
    EXPECT_EQ(r.key, url);
}

TEST_F(StrategyOfflineTest, CacheFirst_ExpiredAndNetworkFail_ServesStaleByDefault) {
    std::string url = "https://example.com/offline-expired.bin";
    populateCache(url, {1, 2, 3}, nowMs() - 5000);
    setOffline(url);

    GetResult r = engine->get(url);

    EXPECT_GE(mockHttp->getRequestCount(url), 1) << "the refetch must be attempted";
    EXPECT_TRUE(r.fromCache);
    EXPECT_TRUE(r.error.empty());
    EXPECT_EQ(r.sizeBytes, 3);
    EXPECT_FALSE(r.uri.empty());
}

TEST_F(StrategyOfflineTest, CacheFirst_ExpiredAndNetworkFail_StrictModeErrors) {
    std::string url = "https://example.com/offline-expired-strict.bin";
    populateCache(url, {1, 2, 3}, nowMs() - 5000);
    setOffline(url);

    engine->setStaleIfError(0);  // never serve expired
    GetResult r = engine->get(url);

    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty());
}

TEST_F(StrategyOfflineTest, CacheFirst_PerRequestOverrideBeatsCacheDefault) {
    std::string url = "https://example.com/offline-override.bin";
    populateCache(url, {1, 2, 3}, nowMs() - 5000);
    setOffline(url);

    GetOptions opts;
    opts.staleIfError = 0;  // strict for this request only
    GetResult r = engine->get(url, opts);
    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty());

    // A strict request also lets lazy TTL eviction reclaim the expired bytes
    // (strict callers declared them garbage), so re-populate before checking
    // that the cache default (unlimited) still applies without the override.
    populateCache(url, {1, 2, 3}, nowMs() - 5000);
    GetResult r2 = engine->get(url);
    EXPECT_TRUE(r2.fromCache);
}

TEST_F(StrategyOfflineTest, CacheFirst_WindowedStaleIfError) {
    std::string url = "https://example.com/offline-window.bin";
    populateCache(url, {1, 2, 3}, nowMs() - 5000);  // expired 5s ago
    setOffline(url);

    GetOptions inside;
    inside.staleIfError = 3600;  // 1h window covers 5s
    GetResult r1 = engine->get(url, inside);
    EXPECT_TRUE(r1.fromCache);

    GetOptions outside;
    outside.staleIfError = 1;  // 1s window is already past
    GetResult r2 = engine->get(url, outside);
    EXPECT_FALSE(r2.fromCache);
    EXPECT_FALSE(r2.error.empty());
}

// ── network-first ────────────────────────────────────────────────────────────

TEST_F(StrategyOfflineTest, NetworkFirst_FreshFallbackAlwaysAllowed) {
    std::string url = "https://example.com/nf-fresh.bin";
    populateCache(url, {7, 8, 9});  // no expiry
    setOffline(url);

    engine->setStaleIfError(0);  // strict must NOT affect fresh entries
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, 3);
}

TEST_F(StrategyOfflineTest, NetworkFirst_ExpiredFallbackWithinDefaultWindow) {
    std::string url = "https://example.com/nf-expired.bin";
    populateCache(url, {7, 8, 9}, nowMs() - 5000);
    setOffline(url);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_TRUE(r.fromCache);
}

TEST_F(StrategyOfflineTest, NetworkFirst_ExpiredFallbackGatedInStrictMode) {
    std::string url = "https://example.com/nf-expired-strict.bin";
    populateCache(url, {7, 8, 9}, nowMs() - 5000);
    setOffline(url);

    engine->setStaleIfError(0);
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty()) << "the network error must surface when the fallback is gated";
}

// ── stale-while-revalidate ───────────────────────────────────────────────────

TEST_F(StrategyOfflineTest, SWR_TooStale_NetworkFail_ServesStaleByDefault) {
    std::string url = "https://example.com/swr-toostale.bin";
    // Expired AND past the server SWR window → state 3 (blocking fetch).
    populateCache(url, {1, 2, 3}, nowMs() - 10000, nowMs() - 5000);
    setOffline(url);

    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_GE(mockHttp->getRequestCount(url), 1);
    EXPECT_TRUE(r.fromCache);
    EXPECT_TRUE(r.error.empty());
}

TEST_F(StrategyOfflineTest, SWR_TooStale_NetworkFail_StrictModeErrors) {
    std::string url = "https://example.com/swr-toostale-strict.bin";
    populateCache(url, {1, 2, 3}, nowMs() - 10000, nowMs() - 5000);
    setOffline(url);

    engine->setStaleIfError(0);
    GetOptions opts;
    opts.strategy = CacheStrategy::StaleWhileRevalidate;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty());
}

// ── cache-only ───────────────────────────────────────────────────────────────

TEST_F(StrategyOfflineTest, CacheOnly_Miss_CarriesError) {
    std::string url = "https://example.com/co-miss.bin";

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_FALSE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, 0);
    EXPECT_FALSE(r.error.empty());
    EXPECT_NE(r.error.find("cache-only"), std::string::npos) << r.error;
    EXPECT_EQ(mockHttp->getRequestCount(url), 0) << "cache-only must never touch the network";
}

TEST_F(StrategyOfflineTest, CacheOnly_Expired_CarriesError_NoStaleIfError) {
    std::string url = "https://example.com/co-expired.bin";
    populateCache(url, {1, 2, 3}, nowMs() - 5000);

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheOnly;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    // staleIfError is a last resort after a FAILED network attempt; cache-only
    // never attempts the network, so the expired entry stays unserved.
    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty());
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

// ── network-only ─────────────────────────────────────────────────────────────

TEST_F(StrategyOfflineTest, NetworkOnly_TransportFail_CarriesError_NoFallback) {
    std::string url = "https://example.com/no-offline.bin";
    populateCache(url, {1, 2, 3});  // cached bytes must NOT be used
    setOffline(url);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    EXPECT_FALSE(r.fromCache);
    EXPECT_FALSE(r.error.empty());
}

TEST_F(StrategyOfflineTest, NetworkOnly_404_IsAnError) {
    std::string url = "https://example.com/no-404.bin";
    HttpResponse resp;
    resp.statusCode = 404;
    mockHttp->setResponse(url, resp);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    opts.strategySet = true;
    GetResult r = engine->get(url, opts);

    // Parity with the JS core: any non-2xx rejects — a 404 must not
    // masquerade as success.
    EXPECT_FALSE(r.error.empty());
    EXPECT_TRUE(r.uri.empty());
}
