// C-ABI coverage for network-only results: the bytes come back in memory
// through mc_get_result_t.body, which the caller owns, and the size cap is
// configurable through mc_config_t.
#include <gtest/gtest.h>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>
#include <mediacache/ext_instances.h>
#include <mediacache/mediacache.h>
#include <mediacache/platform_http.h>

namespace fs = std::filesystem;
using namespace mediacache;

class NetworkOnlyCapiTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::shared_ptr<MockPlatformHttp> mockHttp_ = std::make_shared<MockPlatformHttp>();
    mc_cache_t cache_ = nullptr;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_network_only_capi";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
    }

    void TearDown() override {
        if (cache_) mc_destroy(cache_);
        fs::remove_all(testDir_);
    }

    void createCache(int64_t maxInMemoryBodyBytes = 0) {
        mc_config_t cfg;
        mc_config_init(&cfg);
        const std::string base = testDir_.string();
        cfg.base_path = base.c_str();
        cfg.http = ext::wrapHttp(mockHttp_);
        cfg.max_in_memory_body_bytes = maxInMemoryBodyBytes;
        cache_ = mc_create(&cfg);
        mc_http_transport_release(cfg.http);
        ASSERT_NE(cache_, nullptr);
    }

    void respond(const std::string& url, std::vector<uint8_t> body) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.headers["Content-Length"] = std::to_string(body.size());
        resp.body = std::move(body);
        mockHttp_->setResponse(url, resp);
    }

    static mc_get_options_t withStrategy(const char* strategy) {
        mc_get_options_t o;
        mc_get_options_init(&o);
        o.priority = 1;
        o.strategy = strategy;
        return o;
    }
};

TEST_F(NetworkOnlyCapiTest, BodyComesBackInMemoryAndOutlivesTheNextGet) {
    createCache();
    const char* url = "https://example.com/n.bin";
    respond(url, {1, 2, 3});

    mc_get_options_t opts = withStrategy("network-only");
    mc_get_result_t r = mc_get(cache_, url, &opts);

    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_STREQ(r.uri, "");
    EXPECT_EQ(r.size_bytes, 3);
    ASSERT_NE(r.body, nullptr);
    mc_body_t body = r.body;

    respond(url, {9});
    mc_get_result_t next = mc_get(cache_, url, &opts);
    mc_body_release(next.body);

    ASSERT_EQ(mc_body_size(body), 3);
    EXPECT_EQ(std::vector<uint8_t>(mc_body_data(body), mc_body_data(body) + 3),
              (std::vector<uint8_t>{1, 2, 3}));
    mc_body_release(body);
}

TEST_F(NetworkOnlyCapiTest, StoredResultsCarryNoBody) {
    createCache();
    const char* url = "https://example.com/stored.bin";
    respond(url, {5, 5});

    mc_get_options_t opts = withStrategy("cache-first");
    mc_get_result_t r = mc_get(cache_, url, &opts);

    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_STRNE(r.uri, "");
    EXPECT_EQ(r.body, nullptr);
}

TEST_F(NetworkOnlyCapiTest, ConfiguredCapRejectsALargerBody) {
    createCache(/*maxInMemoryBodyBytes=*/4);
    const char* url = "https://example.com/big.bin";
    respond(url, std::vector<uint8_t>(8, 1));

    mc_get_options_t opts = withStrategy("network-only");
    mc_get_result_t r = mc_get(cache_, url, &opts);

    ASSERT_NE(r.error_code, nullptr);
    EXPECT_STREQ(r.error_code, MC_ERROR_BODY_TOO_LARGE);
    EXPECT_EQ(r.body, nullptr);
}

TEST_F(NetworkOnlyCapiTest, RequestCapOverridesTheConfiguredOne) {
    createCache(/*maxInMemoryBodyBytes=*/4);
    const char* url = "https://example.com/raised.bin";
    respond(url, std::vector<uint8_t>(8, 1));

    mc_get_options_t opts = withStrategy("network-only");
    opts.max_in_memory_body_bytes = 16;
    mc_get_result_t r = mc_get(cache_, url, &opts);

    ASSERT_EQ(r.error, nullptr) << r.error;
    ASSERT_NE(r.body, nullptr);
    EXPECT_EQ(mc_body_size(r.body), 8);
    mc_body_release(r.body);
}

TEST_F(NetworkOnlyCapiTest, BodyAccessorsTolerateNull) {
    EXPECT_EQ(mc_body_data(nullptr), nullptr);
    EXPECT_EQ(mc_body_size(nullptr), 0);
    EXPECT_NO_FATAL_FAILURE(mc_body_release(nullptr));
}
