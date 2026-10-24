// The platform hooks a C host supplies: the connectivity handle a cache shares
// with its host, the free-space probe behind storage pressure, and the URL
// signer.

#include <gtest/gtest.h>

#include <atomic>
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
#include <mediacache/ext_instances.h>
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
    using Record = std::map<std::string, std::string>;  // string fields only
    std::mutex mutex;
    std::vector<std::pair<std::string, Record>> records;

    static void callback(int, const char* event, const mc_log_field_t* fields, int count, void* data) {
        Record r;
        for (int i = 0; i < count; ++i) {
            if (fields[i].type == MC_FIELD_STR) r[fields[i].key] = fields[i].s;
        }
        auto* self = static_cast<Recorder*>(data);
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.emplace_back(event, std::move(r));
    }

    std::vector<Record> named(const char* event) {
        std::lock_guard<std::mutex> lock(mutex);
        std::vector<Record> out;
        for (const auto& [name, r] : records) {
            if (name == event) out.push_back(r);
        }
        return out;
    }

    size_t offlineCount() { return named(MC_LOG_EVENT_DOWNLOAD_OFFLINE).size(); }
};

class CapiPlatform : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("cfg");
        base_ = dir_.string();
        http_ = std::make_shared<MockPlatformHttp>();
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        transport_ = ext::wrapHttp(http_);
        config_.http = transport_;
        config_.log_callback = &Recorder::callback;
        config_.log_user_data = &log_;
        config_.log_level = MC_LOG_DEBUG;
    }
    void TearDown() override {
        mc_http_transport_release(transport_);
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
    mc_http_transport_t transport_ = nullptr;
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

// ─── The URL signer ─────────────────────────────────────────────────────

namespace {

const std::string kPlain = "https://cdn.example.com/private/clip.bin";

struct Signer {
    std::string url;          // what to answer; empty = NOT_FOUND
    const char* failWith = nullptr;
    bool defer = false;       // answer from another thread, 20 ms later
    bool never = false;       // keep the call and answer only when told
    std::atomic<int> calls{0};
    std::mutex mutex;
    std::vector<mc_call_t*> held;
    std::vector<std::thread> threads;

    ~Signer() {
        for (auto& t : threads) t.join();
    }

    static void answer(Signer* self, mc_call_t* call) {
        if (self->failWith != nullptr) {
            mc_call_fail(call, self->failWith, "the token service said no");
            return;
        }
        if (self->url.empty()) {
            mc_call_complete(call, MC_CALL_NOT_FOUND);
            return;
        }
        mc_call_set_bytes(call, self->url.data(), self->url.size());
        mc_call_complete(call, MC_CALL_OK);
    }

    static void sign(void* ctx, mc_str_t, mc_call_t* call) {
        auto* self = static_cast<Signer*>(ctx);
        self->calls++;
        std::lock_guard<std::mutex> lock(self->mutex);
        if (self->never) {
            self->held.push_back(call);
        } else if (self->defer) {
            self->threads.emplace_back([self, call] {
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
                answer(self, call);
            });
        } else {
            answer(self, call);
        }
    }

    void answerHeld() {
        std::lock_guard<std::mutex> lock(mutex);
        for (mc_call_t* call : held) answer(this, call);
        held.clear();
    }
};

}  // namespace

TEST_F(CapiPlatform, ALongSignedUrlIsFetchedWhole) {
    Signer signer;
    signer.url = kPlain + "?sig=" + std::string(6000, 'a');
    serve(signer.url, 100);
    config_.sign_url = &Signer::sign;
    config_.sign_url_ctx = &signer;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();

    mc_get_result_t r = mc_get(cache, kPlain.c_str(), nullptr);
    EXPECT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(http_->getRequestCount(signer.url), 1) << "past the old 4096-byte buffer";
    EXPECT_EQ(http_->getRequestCount(kPlain), 0);
    mc_destroy(cache);
}

TEST_F(CapiPlatform, ASignerMayAnswerLaterFromAnotherThread) {
    Signer signer;
    signer.url = kPlain + "?sig=later";
    signer.defer = true;
    serve(signer.url, 100);
    config_.sign_url = &Signer::sign;
    config_.sign_url_ctx = &signer;
    mc_cache_t cache = mc_create(&config_);

    mc_get_result_t r = mc_get(cache, kPlain.c_str(), nullptr);
    EXPECT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(http_->getRequestCount(signer.url), 1);
    mc_destroy(cache);
}

TEST_F(CapiPlatform, NotFoundFetchesThePlainUrl) {
    Signer signer;
    serve(kPlain, 100);
    config_.sign_url = &Signer::sign;
    config_.sign_url_ctx = &signer;
    mc_cache_t cache = mc_create(&config_);

    mc_get_result_t r = mc_get(cache, kPlain.c_str(), nullptr);
    EXPECT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(signer.calls.load(), 1);
    EXPECT_EQ(http_->getRequestCount(kPlain), 1);
    mc_destroy(cache);
}

TEST_F(CapiPlatform, AFailedSignerFailsTheFetch) {
    Signer signer;
    signer.failWith = MC_ERROR_PLATFORM_ERROR;
    serve(kPlain, 100);
    config_.sign_url = &Signer::sign;
    config_.sign_url_ctx = &signer;
    mc_cache_t cache = mc_create(&config_);

    mc_get_result_t r = mc_get(cache, kPlain.c_str(), nullptr);
    ASSERT_NE(r.error, nullptr);
    EXPECT_NE(std::string(r.error).find("the token service said no"), std::string::npos) << r.error;
    EXPECT_EQ(http_->getRequestCount(kPlain), 0) << "an unsigned fetch would only be refused";
    auto failed = log_.named(MC_LOG_EVENT_SIGNED_URL_RESOLVE_FAILED);
    ASSERT_FALSE(failed.empty());
    EXPECT_EQ(failed.front()[MC_LOG_FIELD_ERROR_CODE], MC_ERROR_PLATFORM_ERROR);
    mc_destroy(cache);
}

TEST_F(CapiPlatform, ASignerThatNeverAnswersTimesOutAtTheConnectTimeout) {
    Signer signer;
    signer.never = true;
    serve(kPlain, 100);
    config_.sign_url = &Signer::sign;
    config_.sign_url_ctx = &signer;
    config_.connect_timeout_ms = 100;
    mc_cache_t cache = mc_create(&config_);

    const auto startedAt = std::chrono::steady_clock::now();
    mc_get_result_t r = mc_get(cache, kPlain.c_str(), nullptr);
    const auto took = std::chrono::steady_clock::now() - startedAt;
    EXPECT_NE(r.error, nullptr);
    EXPECT_LT(took, std::chrono::seconds(5));
    auto failed = log_.named(MC_LOG_EVENT_SIGNED_URL_RESOLVE_FAILED);
    ASSERT_FALSE(failed.empty());
    EXPECT_EQ(failed.front()[MC_LOG_FIELD_ERROR_CODE], MC_ERROR_EXTENSION_TIMEOUT);

    signer.answerHeld();  // a late answer lands on a call nobody waits for
    mc_destroy(cache);
}

TEST_F(CapiPlatform, ARequestSignerReplacesTheCacheOne) {
    Signer cacheSigner;
    cacheSigner.url = kPlain + "?sig=cache";
    Signer requestSigner;
    requestSigner.url = kPlain + "?sig=request";
    serve(cacheSigner.url, 100);
    serve(requestSigner.url, 100);
    config_.sign_url = &Signer::sign;
    config_.sign_url_ctx = &cacheSigner;
    mc_cache_t cache = mc_create(&config_);
    mc_get_options_t options;
    mc_get_options_init(&options);
    options.sign_url = &Signer::sign;
    options.sign_url_ctx = &requestSigner;

    mc_get_result_t r = mc_get(cache, kPlain.c_str(), &options);
    EXPECT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(http_->getRequestCount(requestSigner.url), 1);
    EXPECT_EQ(cacheSigner.calls.load(), 0);
    mc_destroy(cache);
}
