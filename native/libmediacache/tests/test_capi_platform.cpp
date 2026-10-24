// The platform hooks a C host supplies: the connectivity handle a cache shares
// with its host, and the free-space probe behind storage pressure.

#include <gtest/gtest.h>

#include <chrono>
#include <cstring>
#include <filesystem>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/log_events.h>
#include <mediacache/mediacache.h>
#include <mediacache/platform_http.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_capi_platform_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

struct Recorder {
    std::mutex mutex;
    std::vector<std::map<std::string, std::string>> offline;

    static void callback(int, const char* event, const mc_log_field_t* fields, int count, void* data) {
        if (std::strcmp(event, MC_LOG_EVENT_DOWNLOAD_OFFLINE) != 0) return;
        std::map<std::string, std::string> r;
        for (int i = 0; i < count; ++i) {
            if (fields[i].type == MC_FIELD_STR) r[fields[i].key] = fields[i].s;
        }
        auto* self = static_cast<Recorder*>(data);
        std::lock_guard<std::mutex> lock(self->mutex);
        self->offline.push_back(std::move(r));
    }

    size_t offlineCount() {
        std::lock_guard<std::mutex> lock(mutex);
        return offline.size();
    }
};

class CapiPlatform : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("cfg");
        base_ = dir_.string();
        http_ = std::make_shared<MockPlatformHttp>();
        platformHttp_ = http_;
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        config_.http = &platformHttp_;
        config_.log_callback = &Recorder::callback;
        config_.log_user_data = &log_;
        config_.log_level = MC_LOG_DEBUG;
    }
    void TearDown() override {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    // One transport retry that waits for no time at all, so an offline cache
    // logs download.offline and gives up at once.
    void retryOnceWithoutWaiting() {
        config_.retry_config_json =
            "{\"transport\":{\"maxRetries\":1,\"reconnectWaitMs\":0,\"backoffDelayMs\":0}}";
    }

    void dropConnections(const std::string& url) {
        HttpResponse response;
        response.error = "The network connection was lost";
        http_->setResponse(url, response);
    }

    void serve(const std::string& url, size_t bytes) {
        HttpResponse response;
        response.statusCode = 200;
        response.body.assign(bytes, 7);
        response.headers["content-length"] = std::to_string(bytes);
        http_->setResponse(url, response);
    }

    fs::path dir_;
    std::string base_;
    std::shared_ptr<MockPlatformHttp> http_;
    std::shared_ptr<PlatformHttp> platformHttp_;
    mc_config_t config_{};
    Recorder log_;
};

}  // namespace

// ─── Connectivity ───────────────────────────────────────────────────────

TEST_F(CapiPlatform, TheCacheKeepsTheStateAfterTheHostDropsItsHandle) {
    retryOnceWithoutWaiting();
    mc_connectivity_t connectivity = mc_create_connectivity_observer();
    ASSERT_NE(connectivity, nullptr);
    mc_set_online(connectivity, 0);
    config_.connectivity = connectivity;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    mc_destroy_connectivity_observer(connectivity);

    const std::string url = "https://cdn.example.com/a.bin";
    dropConnections(url);
    mc_get_result_t r = mc_get(cache, url.c_str(), nullptr);
    EXPECT_NE(r.error, nullptr);
    EXPECT_GT(log_.offlineCount(), 0u) << "the cache still sees the offline state";
    mc_destroy(cache);
}

TEST_F(CapiPlatform, OneHandleReachesEveryCacheUsingIt) {
    retryOnceWithoutWaiting();
    mc_connectivity_t connectivity = mc_create_connectivity_observer();
    config_.connectivity = connectivity;
    mc_cache_t first = mc_create(&config_);
    const fs::path secondDir = tmpDir("second");
    const std::string secondBase = secondDir.string();
    config_.base_path = secondBase.c_str();
    mc_cache_t second = mc_create(&config_);
    ASSERT_NE(first, nullptr);
    ASSERT_NE(second, nullptr);

    const std::string url = "https://cdn.example.com/b.bin";
    dropConnections(url);
    mc_get(first, url.c_str(), nullptr);
    mc_get(second, url.c_str(), nullptr);
    EXPECT_EQ(log_.offlineCount(), 0u) << "online by default";

    mc_set_online(connectivity, 0);
    mc_get(first, url.c_str(), nullptr);
    const size_t afterFirst = log_.offlineCount();
    EXPECT_GT(afterFirst, 0u);
    mc_get(second, url.c_str(), nullptr);
    EXPECT_GT(log_.offlineCount(), afterFirst);

    mc_destroy(first);
    mc_destroy_connectivity_observer(connectivity);
    mc_destroy(second);
    std::error_code ec;
    fs::remove_all(secondDir, ec);
}

TEST(CapiConnectivity, NullHandlesAreIgnored) {
    mc_set_online(nullptr, 0);
    mc_destroy_connectivity_observer(nullptr);
}

// ─── The free-space probe ───────────────────────────────────────────────

namespace {

int64_t answer(void* ctx) { return *static_cast<int64_t*>(ctx); }

}  // namespace

TEST_F(CapiPlatform, AProviderDecidesWhetherTheDeviceIsUnderPressure) {
    config_.storage_pressure_enabled = 1;
    config_.storage_pressure_threshold_bytes = 1 << 20;
    config_.storage_pressure_target_free_bytes = 2 << 20;
    config_.storage_pressure_min_budget_bytes = 0;
    config_.storage_pressure_cooldown_ms = 1;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    for (const char* name : {"a", "b", "c"}) {
        const std::string url = std::string("https://cdn.example.com/") + name;
        serve(url, 1000);
        mc_get_result_t r = mc_get(cache, url.c_str(), nullptr);
        ASSERT_EQ(r.error, nullptr) << r.error;
    }

    int64_t freeBytes = std::numeric_limits<int64_t>::max() / 2;
    mc_set_device_free_bytes_provider(cache, &answer, &freeBytes);
    EXPECT_EQ(mc_check_storage_pressure(cache, -1, 0), 0) << "plenty of room";

    freeBytes = -1;
    EXPECT_EQ(mc_check_storage_pressure(cache, -1, 0), 0) << "unknown is no pressure";

    freeBytes = 0;
    EXPECT_GT(mc_check_storage_pressure(cache, -1, 0), 0) << "a full device evicts";
    EXPECT_LT(mc_entry_count(cache), 3);

    mc_set_device_free_bytes_provider(cache, nullptr, nullptr);
    serve("https://cdn.example.com/d", 1000);
    mc_get(cache, "https://cdn.example.com/d", nullptr);
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
    const auto space = fs::space(dir_);
    if (static_cast<int64_t>(space.available) > config_.storage_pressure_threshold_bytes) {
        EXPECT_EQ(mc_check_storage_pressure(cache, -1, 0), 0) << "NULL measures the volume again";
    }
    mc_destroy(cache);
}

TEST(CapiFreeBytes, ANullCacheIsRefused) {
    mc_set_device_free_bytes_provider(nullptr, &answer, nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
}
