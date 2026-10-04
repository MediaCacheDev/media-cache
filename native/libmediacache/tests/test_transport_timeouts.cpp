#include <gtest/gtest.h>
#include <mediacache/config_json.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

class TransportTimeoutsTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> http;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_timeouts_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        http = std::make_shared<MockPlatformHttp>();
    }

    void TearDown() override { fs::remove_all(tmpDir); }

    std::unique_ptr<MediaCache> makeCache(TransportTimeouts timeouts =
                                              {kDefaultConnectTimeoutMs, kDefaultStallTimeoutMs}) {
        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 10 * 1024 * 1024;
        config.http = http;
        config.timeouts = timeouts;
        return std::make_unique<MediaCache>(config);
    }

    void serve(const std::string& url) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = {1, 2, 3, 4};
        resp.headers["content-length"] = "4";
        http->setResponse(url, resp);
    }
};

TEST_F(TransportTimeoutsTest, DefaultsReachTheTransport) {
    auto cache = makeCache();
    const std::string url = "https://example.com/default.bin";
    serve(url);

    cache->get(url);

    auto req = http->lastRequest(url);
    ASSERT_TRUE(req.has_value());
    EXPECT_EQ(req->connectTimeoutMs, kDefaultConnectTimeoutMs);
    EXPECT_EQ(req->stallTimeoutMs, kDefaultStallTimeoutMs);
}

TEST_F(TransportTimeoutsTest, CacheConfigReplacesTheDefaults) {
    auto cache = makeCache({5000, 7000});
    const std::string url = "https://example.com/config.bin";
    serve(url);

    cache->get(url);

    auto req = http->lastRequest(url);
    ASSERT_TRUE(req.has_value());
    EXPECT_EQ(req->connectTimeoutMs, 5000);
    EXPECT_EQ(req->stallTimeoutMs, 7000);
}

TEST_F(TransportTimeoutsTest, RequestOverridesFieldByField) {
    auto cache = makeCache({5000, 7000});
    const std::string url = "https://example.com/override.bin";
    serve(url);

    GetOptions opts;
    opts.timeouts.stallMs = 2000;
    cache->get(url, opts);

    auto req = http->lastRequest(url);
    ASSERT_TRUE(req.has_value());
    EXPECT_EQ(req->connectTimeoutMs, 5000);
    EXPECT_EQ(req->stallTimeoutMs, 2000);
}

TEST_F(TransportTimeoutsTest, NetworkOnlyCarriesTheTimeouts) {
    auto cache = makeCache({5000, 7000});
    const std::string url = "https://example.com/network-only.bin";
    serve(url);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkOnly;
    opts.strategySet = true;
    opts.timeouts.connectMs = 1000;
    cache->get(url, opts);

    auto req = http->lastRequest(url);
    ASSERT_TRUE(req.has_value());
    EXPECT_EQ(req->connectTimeoutMs, 1000);
    EXPECT_EQ(req->stallTimeoutMs, 7000);
}

TEST_F(TransportTimeoutsTest, PrefetchItemTimeoutsLayerOverTheSharedOnes) {
    auto cache = makeCache({5000, 7000});
    const std::string url = "https://example.com/prefetch.bin";
    serve(url);

    GetOptions shared;
    shared.timeouts = {1000, 2000};
    PrefetchItem item;
    item.url = url;
    item.optionsSet = true;
    item.options.timeouts.stallMs = 3000;
    cache->prefetch(std::vector<PrefetchItem>{item}, shared);

    std::optional<HttpRequest> req;
    for (int i = 0; i < 500 && !req; ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
        req = http->lastRequest(url);
    }
    ASSERT_TRUE(req.has_value());
    EXPECT_EQ(req->connectTimeoutMs, 1000);
    EXPECT_EQ(req->stallTimeoutMs, 3000);
}

TEST(TransportTimeoutsJsonTest, ConfigJsonSetsOnlyThePresentFields) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"timeouts":{"stallMs":45000}})", cfg));
    EXPECT_EQ(cfg.timeouts.connectMs, kDefaultConnectTimeoutMs);
    EXPECT_EQ(cfg.timeouts.stallMs, 45000);
}

TEST(TransportTimeoutsJsonTest, NonPositiveValuesAreIgnored) {
    MediaCacheConfig cfg;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"timeouts":{"connectMs":0,"stallMs":-5}})", cfg));
    EXPECT_EQ(cfg.timeouts.connectMs, kDefaultConnectTimeoutMs);
    EXPECT_EQ(cfg.timeouts.stallMs, kDefaultStallTimeoutMs);
}

TEST(TransportTimeoutsMergeTest, UnsetFieldsComeFromTheBase) {
    TransportTimeouts base{1000, 2000};
    TransportTimeouts over;
    over.stallMs = 9000;
    auto merged = over.over(base);
    EXPECT_EQ(merged.connectMs, 1000);
    EXPECT_EQ(merged.stallMs, 9000);
}
