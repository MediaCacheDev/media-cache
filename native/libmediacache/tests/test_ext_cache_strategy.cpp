// Cache strategies as C vtables: registration, the handler's building blocks
// as a C strategy sees them, what it may return, and the tester-plugins
// "c-stale-fallback" example end to end.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include <mediacache/cache_strategy.h>
#include <mediacache/ext_instances.h>
#include <mediacache/log_events.h>
#include <mediacache/mediacache.h>
#include <mediacache/mediacache_ext.h>
#include <mediacache/platform_http.h>

#include "../../tester-plugins/strategy_example.h"

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

std::string text(mc_str_t s) { return s.ptr != nullptr ? std::string(s.ptr, s.len) : std::string(); }

// ── A probe strategy: records what it sees, does what `gMode` says ─────

enum class Mode { FetchAndPut, Fetch, CacheOrMiss, ReturnNull, ReturnForged, ReportFailure };

struct Seen {
    std::string url;
    std::string cacheKey;
    int freshness = -1;
    bool hadEntry = false;
    mc_policy_entry_t entry{};
    std::string entryUrl;
    std::string blockError;
    int blockOk = -1;
};

std::mutex gMutex;
Mode gMode = Mode::FetchAndPut;
Seen gSeen;
std::vector<std::string> gConfigs;
std::atomic<int> gCreated{0};
std::atomic<int> gDestroyed{0};
std::atomic<int> gAttached{0};
const mc_ext_host_t* gHost = nullptr;
int gForgedStorage = 0;

void reset(Mode mode) {
    std::lock_guard<std::mutex> lock(gMutex);
    gMode = mode;
    gSeen = Seen{};
    gConfigs.clear();
    gCreated = 0;
    gDestroyed = 0;
    gAttached = 0;
    gHost = nullptr;
}

const mc_strategy_result_t* probeHandle(void*, mc_strategy_handler_t* h) {
    std::lock_guard<std::mutex> lock(gMutex);
    gSeen.url = text(mc_handler_url(h));
    gSeen.cacheKey = text(mc_handler_cache_key(h));
    gSeen.freshness = mc_handler_freshness(h);
    gSeen.hadEntry = mc_handler_entry(h, &gSeen.entry) == 1;
    if (gSeen.hadEntry) gSeen.entryUrl = text(gSeen.entry.url);

    switch (gMode) {
        case Mode::FetchAndPut: return mc_handler_fetch_and_cache_put(h, -1);
        case Mode::Fetch: return mc_handler_fetch(h);
        case Mode::CacheOrMiss: {
            if (const mc_strategy_result_t* hit = mc_handler_cache_match(h, 0, 0)) return hit;
            return mc_handler_miss(h, "test-c-probe: not cached");
        }
        case Mode::ReturnNull: return nullptr;
        case Mode::ReturnForged: return reinterpret_cast<const mc_strategy_result_t*>(&gForgedStorage);
        case Mode::ReportFailure: {
            const mc_strategy_result_t* fetched = mc_handler_fetch_and_cache_put(h, -1);
            gSeen.blockOk = mc_strategy_result_ok(fetched);
            gSeen.blockError = text(mc_strategy_result_error(fetched));
            return fetched;
        }
    }
    return nullptr;
}

void probeDestroy(void*) { ++gDestroyed; }
void probeAttach(void*, const mc_ext_host_t* host) {
    ++gAttached;
    std::lock_guard<std::mutex> lock(gMutex);
    gHost = host;
}

int probeCreate(void*, const char* configJson, void** outSelf) {
    {
        std::lock_guard<std::mutex> lock(gMutex);
        gConfigs.emplace_back(configJson != nullptr ? configJson : "");
    }
    ++gCreated;
    *outSelf = &gCreated;
    return 0;
}

mc_cache_strategy_vtable_t probeVtable(int streaming = MC_STREAMING_CACHE_FIRST) {
    mc_cache_strategy_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.destroy = probeDestroy;
    vt.attach = probeAttach;
    vt.streaming = streaming;
    vt.handle = probeHandle;
    return vt;
}

struct Recorder {
    std::mutex mutex;
    std::vector<std::pair<std::string, std::map<std::string, std::string>>> records;

    static void callback(int, const char* event, const mc_log_field_t* fields, int count, void* data) {
        std::map<std::string, std::string> r;
        for (int i = 0; i < count; ++i) {
            if (fields[i].type == MC_FIELD_STR) r[fields[i].key] = fields[i].s;
        }
        auto* self = static_cast<Recorder*>(data);
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.emplace_back(event, std::move(r));
    }

    std::vector<std::map<std::string, std::string>> named(const char* event) {
        std::lock_guard<std::mutex> lock(mutex);
        std::vector<std::map<std::string, std::string>> out;
        for (const auto& [name, r] : records) {
            if (name == event) out.push_back(r);
        }
        return out;
    }
};

class CStrategy : public ::testing::Test {
protected:
    static constexpr const char* kType = "test-c-probe";

    void SetUp() override {
        reset(Mode::FetchAndPut);
        const mc_cache_strategy_vtable_t vt = probeVtable();
        ASSERT_EQ(mc_register_cache_strategy(kType, &vt, probeCreate, nullptr, nullptr), 0);

        dir_ = fs::temp_directory_path() /
               ("mc_ext_strategy_" +
                std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
        fs::create_directories(dir_);
        base_ = dir_.string();
        http_ = std::make_shared<MockPlatformHttp>();
        transport_ = ext::wrapHttp(http_);
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        config_.http = transport_;
        config_.log_callback = &Recorder::callback;
        config_.log_user_data = &log_;
        config_.log_level = MC_LOG_DEBUG;
    }

    void TearDown() override {
        if (cache_ != nullptr) mc_destroy(cache_);
        mc_http_transport_release(transport_);
        mc_unregister_cache_strategy(kType);
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    void create(const char* strategy, const char* strategiesJson = nullptr) {
        config_.strategy = strategy;
        config_.strategies_json = strategiesJson;
        cache_ = mc_create(&config_);
        ASSERT_NE(cache_, nullptr) << mc_last_error();
    }

    void serve(const std::string& url, const std::string& body, const char* cacheControl = nullptr) {
        HttpResponse response;
        response.statusCode = 200;
        response.body.assign(body.begin(), body.end());
        response.headers["content-length"] = std::to_string(body.size());
        if (cacheControl != nullptr) response.headers["cache-control"] = cacheControl;
        http_->setResponse(url, response);
    }

    void fail(const std::string& url) {
        HttpResponse response;
        response.statusCode = 404;
        http_->setResponse(url, response);
    }

    fs::path dir_;
    std::string base_;
    std::shared_ptr<MockPlatformHttp> http_;
    mc_http_transport_t transport_ = nullptr;
    mc_config_t config_{};
    mc_cache_t cache_ = nullptr;
    Recorder log_;
};

}  // namespace

// ─── Registration ───────────────────────────────────────────────────────

TEST(CStrategyRegistration, BuiltInTypesCannotBeReplaced) {
    const mc_cache_strategy_vtable_t vt = probeVtable();
    for (const char* type : {"cache-first", "network-first", "stale-while-revalidate", "cache-only",
                             "network-only"}) {
        EXPECT_EQ(mc_register_cache_strategy(type, &vt, probeCreate, nullptr, nullptr), -1) << type;
    }
}

TEST(CStrategyRegistration, RefusesVtablesItCannotHonour) {
    mc_cache_strategy_vtable_t deferring = probeVtable();
    deferring.flags = MC_EXT_DEFERS;
    EXPECT_EQ(mc_register_cache_strategy("test-c-defers", &deferring, probeCreate, nullptr, nullptr), -1);

    mc_cache_strategy_vtable_t noHandle = probeVtable();
    noHandle.handle = nullptr;
    EXPECT_EQ(mc_register_cache_strategy("test-c-nohandle", &noHandle, probeCreate, nullptr, nullptr), -1);

    mc_cache_strategy_vtable_t badStreaming = probeVtable(7);
    EXPECT_EQ(mc_register_cache_strategy("test-c-streaming", &badStreaming, probeCreate, nullptr, nullptr), -1);

    mc_cache_strategy_vtable_t tooSmall = probeVtable();
    tooSmall.struct_size = offsetof(mc_cache_strategy_vtable_t, handle);
    EXPECT_EQ(mc_register_cache_strategy("test-c-small", &tooSmall, probeCreate, nullptr, nullptr), -1);

    EXPECT_EQ(mc_register_cache_strategy("", &noHandle, probeCreate, nullptr, nullptr), -1);
    const mc_cache_strategy_vtable_t vt = probeVtable();
    EXPECT_EQ(mc_register_cache_strategy("test-c-nocreate", &vt, nullptr, nullptr, nullptr), -1);
    EXPECT_EQ(mc_has_cache_strategy_factory("test-c-defers"), 0);
}

TEST(CStrategyRegistration, RegisterUnregisterAndLookUp) {
    const mc_cache_strategy_vtable_t vt = probeVtable(MC_STREAMING_CACHE_ONLY);
    ASSERT_EQ(mc_register_cache_strategy("test-c-lookup", &vt, probeCreate, nullptr, nullptr), 0);
    EXPECT_EQ(mc_has_cache_strategy_factory("test-c-lookup"), 1);
    EXPECT_EQ(mc_is_known_strategy_type("test-c-lookup"), 1);

    auto strategy = createCacheStrategyFromFactory("test-c-lookup", {});
    ASSERT_NE(strategy, nullptr);
    EXPECT_EQ(strategy->type(), "test-c-lookup");
    EXPECT_EQ(strategy->streaming(), StreamingBehaviour::CacheOnly);

    EXPECT_EQ(mc_unregister_cache_strategy("test-c-lookup"), 1);
    EXPECT_EQ(mc_has_cache_strategy_factory("test-c-lookup"), 0);
    EXPECT_EQ(mc_unregister_cache_strategy("test-c-lookup"), 0);
}

TEST(CStrategyRegistration, FactoryDataIsReleasedWithTheLastInstance) {
    static std::atomic<int> released{0};
    released = 0;
    const mc_cache_strategy_vtable_t vt = probeVtable();
    ASSERT_EQ(mc_register_cache_strategy("test-c-release", &vt, probeCreate, &released,
                                         [](void*) { ++released; }),
              0);
    auto strategy = createCacheStrategyFromFactory("test-c-release", {});
    ASSERT_NE(strategy, nullptr);
    mc_unregister_cache_strategy("test-c-release");
    EXPECT_EQ(released.load(), 0) << "an instance still uses it";
    strategy.reset();
    EXPECT_EQ(released.load(), 1);
}

// ─── The handler, as a C strategy sees it ────────────────────────────────

TEST_F(CStrategy, SeesTheRequestAndTheEntryBeforeAndAfterStoring) {
    create(kType);
    const std::string url = "https://example.com/c-strategy/seen.bin";
    serve(url, "first body");

    mc_get_result_t first = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(first.error, nullptr) << first.error;
    EXPECT_EQ(gSeen.url, url);
    EXPECT_EQ(gSeen.cacheKey, first.cache_key);
    EXPECT_EQ(gSeen.freshness, MC_FRESHNESS_MISSING);
    EXPECT_FALSE(gSeen.hadEntry);

    mc_get_result_t second = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(second.error, nullptr) << second.error;
    EXPECT_EQ(gSeen.freshness, MC_FRESHNESS_FRESH);
    ASSERT_TRUE(gSeen.hadEntry);
    EXPECT_EQ(gSeen.entryUrl, url);
    EXPECT_EQ(gSeen.entry.cached_bytes, 10);
    EXPECT_EQ(gSeen.entry.complete, 1);
}

TEST_F(CStrategy, ServesFromCacheThroughCacheMatch) {
    create(kType);
    const std::string url = "https://example.com/c-strategy/match.bin";
    serve(url, "body");
    ASSERT_EQ(mc_get(cache_, url.c_str(), nullptr).error, nullptr);
    ASSERT_EQ(http_->getRequestCount(url), 1);

    gMode = Mode::CacheOrMiss;
    mc_get_result_t hit = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(hit.error, nullptr) << hit.error;
    EXPECT_EQ(hit.from_cache, 1);
    EXPECT_EQ(http_->getRequestCount(url), 1);
}

TEST_F(CStrategy, AMissCarriesTheStrategysMessage) {
    gMode = Mode::CacheOrMiss;
    create(kType);
    mc_get_result_t r = mc_get(cache_, "https://example.com/c-strategy/miss.bin", nullptr);
    ASSERT_NE(r.error, nullptr);
    EXPECT_STREQ(r.error, "test-c-probe: not cached");
}

TEST_F(CStrategy, FetchServesWithoutStoring) {
    gMode = Mode::Fetch;
    create(kType);
    const std::string url = "https://example.com/c-strategy/fetch.bin";
    serve(url, "not stored");
    mc_get_result_t r = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(r.from_cache, 0);
    mc_entry_t entry{};
    EXPECT_EQ(mc_get_entry(cache_, url.c_str(), &entry), 0);
    mc_body_release(r.body);
}

TEST_F(CStrategy, AResultNoBlockProducedIsInvalid) {
    create(kType);
    for (Mode mode : {Mode::ReturnNull, Mode::ReturnForged}) {
        gMode = mode;
        mc_get_result_t r = mc_get(cache_, "https://example.com/c-strategy/invalid.bin", nullptr);
        ASSERT_NE(r.error, nullptr);
        ASSERT_NE(r.error_code, nullptr);
        EXPECT_STREQ(r.error_code, MC_ERROR_STRATEGY_RESULT_INVALID);
    }
}

TEST_F(CStrategy, AFailedBlockFailsTheGetAsTheBuiltInWould) {
    gMode = Mode::ReportFailure;
    create(kType);
    const std::string url = "https://example.com/c-strategy/failed.bin";
    fail(url);
    mc_get_result_t viaC = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_NE(viaC.error, nullptr);
    EXPECT_EQ(gSeen.blockOk, 0);
    EXPECT_EQ(gSeen.blockError, viaC.error);
    const std::string cCode = viaC.error_code != nullptr ? viaC.error_code : "";

    const std::string other = "https://example.com/c-strategy/failed-builtin.bin";
    fail(other);
    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.strategy = "cache-first";
    mc_get_result_t builtIn = mc_get(cache_, other.c_str(), &opts);
    ASSERT_NE(builtIn.error, nullptr);
    EXPECT_EQ(cCode, builtIn.error_code != nullptr ? builtIn.error_code : "");
}

TEST_F(CStrategy, DescriptorOptionsReachCreateAsJson) {
    create(kType, R"([{"type":"test-c-probe","label":"listed","limit":3}])");
    ASSERT_EQ(gCreated.load(), 1);
    {
        std::lock_guard<std::mutex> lock(gMutex);
        ASSERT_EQ(gConfigs.size(), 1u);
        EXPECT_NE(gConfigs[0].find("\"label\":\"listed\""), std::string::npos) << gConfigs[0];
        EXPECT_NE(gConfigs[0].find("\"limit\":3"), std::string::npos) << gConfigs[0];
    }

    // A request with options of its own gets a one-off instance.
    const std::string url = "https://example.com/c-strategy/options.bin";
    serve(url, "body");
    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.strategy = kType;
    opts.strategy_config_json = R"({"label":"request"})";
    ASSERT_EQ(mc_get(cache_, url.c_str(), &opts).error, nullptr);
    EXPECT_EQ(gCreated.load(), 2);
    EXPECT_EQ(gDestroyed.load(), 1) << "the one-off instance is gone once its request is";
}

TEST_F(CStrategy, AttachHandsOverTheCachesLogger) {
    create(kType);
    ASSERT_EQ(gAttached.load(), 1);
    const mc_ext_host_t* host = nullptr;
    {
        std::lock_guard<std::mutex> lock(gMutex);
        host = gHost;
    }
    ASSERT_NE(host, nullptr);
    mc_ext_log(host, MC_LOG_INFO, "test_c_probe.hello", nullptr, 0);
    EXPECT_EQ(log_.named("test_c_probe.hello").size(), 1u);
}

TEST_F(CStrategy, TheInstanceIsDestroyedWithTheCache) {
    create(kType);
    ASSERT_EQ(gCreated.load(), 1);
    mc_destroy(cache_);
    cache_ = nullptr;
    EXPECT_EQ(gDestroyed.load(), 1);
}

// ─── The "c-stale-fallback" example ──────────────────────────────────────

class StaleFallbackExample : public CStrategy {
protected:
    void SetUp() override {
        CStrategy::SetUp();
        ASSERT_EQ(mc_stale_fallback_example_register(-1), 0);
    }
    void TearDown() override {
        CStrategy::TearDown();
        mc_unregister_cache_strategy("c-stale-fallback");
    }
};

TEST_F(StaleFallbackExample, AFreshCopyIsServedWithoutTheNetwork) {
    create("c-stale-fallback");
    const std::string url = "https://example.com/c-fallback/fresh.bin";
    serve(url, "body", "max-age=3600");
    ASSERT_EQ(mc_get(cache_, url.c_str(), nullptr).error, nullptr);
    mc_get_result_t again = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(again.error, nullptr) << again.error;
    EXPECT_EQ(again.from_cache, 1);
    EXPECT_EQ(http_->getRequestCount(url), 1);
}

TEST_F(StaleFallbackExample, AFailedRefreshFallsBackToTheCachedCopy) {
    create("c-stale-fallback");
    const std::string url = "https://example.com/c-fallback/stale.bin";
    serve(url, "kept");
    mc_get_result_t first = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(first.error, nullptr) << first.error;
    mc_invalidate_mode(cache_, first.cache_key, MC_INVALIDATE_SOFT);

    fail(url);
    mc_get_result_t r = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(r.from_cache, 1);
    EXPECT_EQ(http_->getRequestCount(url), 2);
    const auto served = log_.named("c_stale_fallback.served_cached_copy");
    ASSERT_EQ(served.size(), 1u);
    EXPECT_FALSE(served[0].at(MC_LOG_FIELD_ERROR).empty());
}

TEST_F(StaleFallbackExample, WithNoCopyAFailureStaysAFailure) {
    create("c-stale-fallback");
    const std::string url = "https://example.com/c-fallback/none.bin";
    fail(url);
    mc_get_result_t r = mc_get(cache_, url.c_str(), nullptr);
    ASSERT_NE(r.error, nullptr);
}

TEST_F(StaleFallbackExample, PastTheDeadlineTheCachedCopyAnswers) {
    create(nullptr, R"([{"type":"c-stale-fallback","deadlineMs":50}])");
    const std::string url = "https://example.com/c-fallback/slow.bin";
    serve(url, "kept");
    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.strategy = "c-stale-fallback";
    mc_get_result_t first = mc_get(cache_, url.c_str(), &opts);
    ASSERT_EQ(first.error, nullptr) << first.error;
    mc_invalidate_mode(cache_, first.cache_key, MC_INVALIDATE_SOFT);

    http_->setRequestDelay(url, 1000);
    const auto started = std::chrono::steady_clock::now();
    mc_get_result_t r = mc_get(cache_, url.c_str(), &opts);
    const auto tookMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            std::chrono::steady_clock::now() - started)
                            .count();
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(r.from_cache, 1);
    EXPECT_LT(tookMs, 800) << "answered from the cache, not after the download";
}

TEST_F(StaleFallbackExample, PastTheDeadlineWithNoCopyItWaitsTheDownloadOut) {
    create(nullptr, R"([{"type":"c-stale-fallback","deadlineMs":50}])");
    const std::string url = "https://example.com/c-fallback/slow-first.bin";
    serve(url, "eventually");
    http_->setRequestDelay(url, 300);
    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.strategy = "c-stale-fallback";
    mc_get_result_t r = mc_get(cache_, url.c_str(), &opts);
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(http_->getRequestCount(url), 1) << "the same download, not a second one";
}
