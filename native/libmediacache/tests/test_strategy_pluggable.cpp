// Pluggable strategies: the `ICacheStrategy` / `StrategyHandler` surface, the
// type registry (factories, the `strategies` list, stored types) and how a
// strategy's streaming behaviour reaches member stores. Built-in semantics are
// covered by the shared conformance suite; this file covers what a host adds.

#include <gtest/gtest.h>
#include <mediacache/cache_index.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/config_json.h>
#include <mediacache/download_manager.h>
#include <mediacache/event_emitter.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/log_events.h>
#include <mediacache/logging.h>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>
#include <mediacache/platform_http.h>
#include <mediacache/range_store.h>
#include <mediacache/strategy_engine.h>
#include <mediacache/tee_buffer.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

constexpr const char* kCachedBody = "cached";
constexpr const char* kNetworkBody = "from the network";

std::vector<uint8_t> bytes(const std::string& s) { return {s.begin(), s.end()}; }

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

bool pollUntil(const std::function<bool()>& done, int timeoutMs) {
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (!done()) {
        if (std::chrono::steady_clock::now() > deadline) return false;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return true;
}

struct LogRecorder {
    struct Record {
        std::string event;
        std::vector<std::pair<std::string, std::string>> fields;
        std::string field(const std::string& key) const {
            for (const auto& f : fields) {
                if (f.first == key) return f.second;
            }
            return {};
        }
    };

    static void callback(int, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<LogRecorder*>(userData);
        Record r;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            std::string value;
            if (f.type == MC_FIELD_STR) value = f.s != nullptr ? f.s : "";
            if (f.type == MC_FIELD_I64) value = std::to_string(f.i);
            r.fields.emplace_back(f.key != nullptr ? f.key : "", value);
        }
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.push_back(std::move(r));
    }

    std::vector<Record> named(const std::string& event) {
        std::lock_guard<std::mutex> lock(mutex);
        std::vector<Record> out;
        for (const auto& r : records) {
            if (r.event == event) out.push_back(r);
        }
        return out;
    }

    std::mutex mutex;
    std::vector<Record> records;
};

// ── Test strategies ────────────────────────────────────────────────────

/** Network when online, otherwise whatever the cache has - stale included. */
std::atomic<bool> gOnline{true};

class OnlineGatedStrategy : public ICacheStrategy {
public:
    explicit OnlineGatedStrategy(std::string type) : type_(std::move(type)) {}
    std::string type() const override { return type_; }
    GetResult handle(StrategyHandler& h) override {
        if (gOnline.load()) return h.fetchAndCachePut();
        CacheMatchOptions match;
        match.acceptStale = true;
        if (auto hit = h.cacheMatch(match)) return *hit;
        return h.miss("offline and \"" + h.key() + "\" is not cached");
    }

private:
    std::string type_;
};

/** Returns a result no building block produced. */
class ForgingStrategy : public ICacheStrategy {
public:
    std::string type() const override { return "test-forging"; }
    GetResult handle(StrategyHandler& h) override {
        GetResult forged;
        forged.uri = "file:///etc/passwd";
        forged.key = h.key();
        forged.fromCache = true;
        forged.sizeBytes = 4;
        return forged;
    }
};

/** Cache-only for whole files and for streaming, so member stores never fetch. */
class OfflineStreamingStrategy : public ICacheStrategy {
public:
    std::string type() const override { return "test-offline-streaming"; }
    StreamingBehaviour streaming() const override { return StreamingBehaviour::CacheOnly; }
    GetResult handle(StrategyHandler& h) override {
        if (auto hit = h.cacheMatch()) return *hit;
        return h.miss("offline");
    }
};

/** Echoes its config so a test can tell which instance served. */
std::atomic<int64_t> gLastLabel{0};

class LabelledStrategy : public ICacheStrategy {
public:
    explicit LabelledStrategy(int64_t label) : label_(label) {}
    std::string type() const override { return "test-labelled"; }
    GetResult handle(StrategyHandler& h) override {
        gLastLabel = label_;
        return h.fetchAndCachePut();
    }

private:
    int64_t label_;
};

void registerTestFactories() {
    static std::once_flag once;
    std::call_once(once, [] {
        registerCacheStrategyFactory("test-online-gated", [](const ScalarConfig&) {
            return std::shared_ptr<ICacheStrategy>(
                std::make_shared<OnlineGatedStrategy>("test-online-gated"));
        });
        registerCacheStrategyFactory("test-forging", [](const ScalarConfig&) {
            return std::shared_ptr<ICacheStrategy>(std::make_shared<ForgingStrategy>());
        });
        registerCacheStrategyFactory("test-offline-streaming", [](const ScalarConfig&) {
            return std::shared_ptr<ICacheStrategy>(std::make_shared<OfflineStreamingStrategy>());
        });
        registerCacheStrategyFactory("test-labelled", [](const ScalarConfig& cfg) {
            return std::shared_ptr<ICacheStrategy>(
                std::make_shared<LabelledStrategy>(configInt(cfg, "label", 0)));
        });
    });
}

}  // namespace

// ── Pure helpers ───────────────────────────────────────────────────────

TEST(StrategyTypes, StreamingFlagsTable) {
    constexpr auto cf = streamingFlags(StreamingBehaviour::CacheFirst);
    static_assert(cf.readCache && cf.writeCache && cf.network && !cf.fallbackToCacheOnError);
    constexpr auto nf = streamingFlags(StreamingBehaviour::NetworkFirst);
    static_assert(!nf.readCache && nf.writeCache && nf.network && nf.fallbackToCacheOnError);
    constexpr auto co = streamingFlags(StreamingBehaviour::CacheOnly);
    static_assert(co.readCache && !co.writeCache && !co.network && !co.fallbackToCacheOnError);
    constexpr auto no = streamingFlags(StreamingBehaviour::NetworkOnly);
    static_assert(!no.readCache && !no.writeCache && no.network && !no.fallbackToCacheOnError);
    SUCCEED();
}

TEST(StrategyTypes, BuiltInStreamingBehaviourFollowsTheType) {
    EXPECT_EQ(builtInStreamingBehaviour(CacheStrategy::NetworkFirst), StreamingBehaviour::NetworkFirst);
    EXPECT_EQ(builtInStreamingBehaviour(CacheStrategy::CacheOnly), StreamingBehaviour::CacheOnly);
    EXPECT_EQ(builtInStreamingBehaviour(CacheStrategy::NetworkOnly), StreamingBehaviour::NetworkOnly);
    // SWR streams like cache-first; so does anything the core does not know.
    EXPECT_EQ(builtInStreamingBehaviour(CacheStrategy::StaleWhileRevalidate),
              StreamingBehaviour::CacheFirst);
    EXPECT_EQ(builtInStreamingBehaviour("wifi-only"), StreamingBehaviour::CacheFirst);
}

TEST(StrategyTypes, LegacyIntsRoundTripAndUnknownsAreUnset) {
    for (int i = 0; i <= 4; ++i) {
        const std::string type = strategyTypeFromLegacyInt(i);
        EXPECT_TRUE(isBuiltInStrategyType(type)) << i;
        EXPECT_EQ(legacyIntFromStrategyType(type), i);
    }
    EXPECT_STREQ(strategyTypeFromLegacyInt(7), "");
    EXPECT_STREQ(strategyTypeFromLegacyInt(-1), "");
    EXPECT_EQ(legacyIntFromStrategyType(""), -1);
    EXPECT_EQ(legacyIntFromStrategyType("wifi-only"), -1);
}

TEST(StrategyFactories, BuiltInTypesAreReserved) {
    auto factory = [](const ScalarConfig&) {
        return std::shared_ptr<ICacheStrategy>(std::make_shared<CacheFirstStrategy>());
    };
    EXPECT_FALSE(registerCacheStrategyFactory(CacheStrategy::CacheFirst, factory));
    EXPECT_FALSE(registerCacheStrategyFactory(CacheStrategy::NetworkOnly, factory));
    EXPECT_FALSE(registerCacheStrategyFactory("", factory));
    EXPECT_FALSE(registerCacheStrategyFactory("test-null-factory", nullptr));
    EXPECT_FALSE(hasCacheStrategyFactory(CacheStrategy::CacheFirst));
}

// ── Registry ───────────────────────────────────────────────────────────

TEST(StrategyRegistryTest, BareTypePicksUpOptionsFromTheList) {
    registerTestFactories();
    StrategyRegistry registry({"test-labelled", {}}, {{"test-labelled", {{"label", int64_t{7}}}}});
    EXPECT_EQ(registry.cacheLevelType(), "test-labelled");
    ASSERT_NE(registry.forRequest("test-labelled", {}), nullptr);
    EXPECT_EQ(registry.forRequest("test-labelled", {}), registry.cacheLevel());
}

TEST(StrategyRegistryTest, DuplicateTypesKeepTheFirstAndWarn) {
    registerTestFactories();
    LogRecorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&LogRecorder::callback, &recorder);
    target->setLevel(MC_LOG_TRACE);

    StrategyRegistry registry({}, {{"test-labelled", {{"label", int64_t{1}}}},
                                   {"test-labelled", {{"label", int64_t{2}}}}},
                              log::Logger(target));
    auto warnings = recorder.named(MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED);
    ASSERT_EQ(warnings.size(), 1u);
    EXPECT_EQ(warnings[0].field(MC_LOG_FIELD_ERROR_CODE), MC_ERROR_STRATEGY_TYPE_CONFLICT);
    EXPECT_EQ(registry.cacheLevelType(), CacheStrategy::CacheFirst);
}

TEST(StrategyRegistryTest, UnknownCacheLevelTypeFallsBackToCacheFirst) {
    LogRecorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&LogRecorder::callback, &recorder);
    target->setLevel(MC_LOG_TRACE);

    StrategyRegistry registry({"test-never-registered", {}}, {}, log::Logger(target));
    EXPECT_EQ(registry.cacheLevelType(), CacheStrategy::CacheFirst);
    auto warnings = recorder.named(MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED);
    ASSERT_EQ(warnings.size(), 1u);
    EXPECT_EQ(warnings[0].field(MC_LOG_FIELD_ERROR_CODE), MC_ERROR_UNKNOWN_STRATEGY);
}

TEST(StrategyRegistryTest, UnknownListEntryIsDroppedWithAWarning) {
    LogRecorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&LogRecorder::callback, &recorder);
    target->setLevel(MC_LOG_TRACE);

    StrategyRegistry registry({}, {{"test-never-registered", {}}}, log::Logger(target));
    EXPECT_EQ(registry.forRequest("test-never-registered", {}), nullptr);
    auto warnings = recorder.named(MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED);
    ASSERT_EQ(warnings.size(), 1u);
    EXPECT_EQ(warnings[0].field(MC_LOG_FIELD_ERROR_CODE), MC_ERROR_UNKNOWN_STRATEGY);
}

// ── Engine ─────────────────────────────────────────────────────────────

class PluggableStrategyTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<EventEmitter> emitter;
    std::unique_ptr<StrategyEngine> engine;
    std::shared_ptr<log::LogTarget> logTarget = std::make_shared<log::LogTarget>();
    LogRecorder recorder;
    std::mutex eventsMutex;
    std::vector<CacheEvent> events;

    void SetUp() override {
        registerTestFactories();
        gOnline = true;
        tmpDir = fs::temp_directory_path() / ("mc_strategy_pluggable_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        emitter = std::make_unique<EventEmitter>();
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction, emitter.get());

        logTarget->setSink(&LogRecorder::callback, &recorder);
        logTarget->setLevel(MC_LOG_TRACE);
        engine->setLog(log::Logger(logTarget));

        RetryPolicy noRetry;
        noRetry.transport.enabled = false;
        noRetry.http.enabled = false;
        engine->setRetryPolicy(noRetry);

        emitter->on(EventType::CacheMiss, [this](const CacheEvent& e) {
            std::lock_guard<std::mutex> lock(eventsMutex);
            events.push_back(e);
        });
        downloads->start();
    }

    void TearDown() override {
        engine->stopAsync();
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    void seed(const std::string& url, const std::string& state, const std::string& strategy = {}) {
        auto data = bytes(kCachedBody);
        store->writeRange(url, 0, data.data(), data.size());
        CacheEntry entry;
        entry.key = url;
        entry.url = url;
        entry.totalSize = static_cast<int64_t>(data.size());
        entry.cachedBytes = entry.totalSize;
        entry.createdAt = nowMs();
        entry.lastAccessedAt = nowMs();
        entry.complete = true;
        entry.strategy = strategy;
        if (state == "expired") entry.expiresAt = nowMs() - 5000;
        index->put(entry);
    }

    void online(const std::string& url, int delayMs = 0) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = bytes(kNetworkBody);
        mockHttp->setResponse(url, resp);
        if (delayMs > 0) mockHttp->setRequestDelay(url, delayMs);
    }

    size_t missesFor(const std::string& key) {
        std::lock_guard<std::mutex> lock(eventsMutex);
        size_t n = 0;
        for (const auto& e : events) {
            if (e.key == key) ++n;
        }
        return n;
    }
};

TEST_F(PluggableStrategyTest, CustomStrategyRunsPerRequestAndPersistsItsType) {
    const std::string url = "https://example.com/custom/a.bin";
    online(url);

    GetOptions opts;
    opts.strategy = "test-online-gated";
    GetResult r = engine->get(url, opts);
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_FALSE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, static_cast<int64_t>(std::string(kNetworkBody).size()));
    ASSERT_TRUE(index->get(url).has_value());
    EXPECT_EQ(index->get(url)->strategy, "test-online-gated");

    // The stored type governs a later request that names none.
    gOnline = false;
    const int before = mockHttp->getRequestCount(url);
    GetResult again = engine->get(url, GetOptions{});
    ASSERT_TRUE(again.error.empty()) << again.error;
    EXPECT_TRUE(again.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), before);
}

TEST_F(PluggableStrategyTest, CustomStrategyServesStaleOfflineAndMissesWhenEmpty) {
    const std::string cached = "https://example.com/custom/stale.bin";
    const std::string empty = "https://example.com/custom/empty.bin";
    seed(cached, "expired");
    gOnline = false;

    GetOptions opts;
    opts.strategy = "test-online-gated";
    GetResult hit = engine->get(cached, opts);
    ASSERT_TRUE(hit.error.empty()) << hit.error;
    EXPECT_TRUE(hit.fromCache);

    GetResult miss = engine->get(empty, opts);
    EXPECT_FALSE(miss.error.empty());
    EXPECT_EQ(missesFor(empty), 1u);
    EXPECT_EQ(mockHttp->getRequestCount(empty), 0);
}

TEST_F(PluggableStrategyTest, CacheLevelCustomStrategyFromTheList) {
    const std::string url = "https://example.com/custom/level.bin";
    online(url);
    engine->setStrategies({"test-labelled", {}}, {{"test-labelled", {{"label", int64_t{42}}}}});
    EXPECT_EQ(engine->strategy(), "test-labelled");

    gLastLabel = 0;
    GetResult r = engine->get(url, GetOptions{});
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(gLastLabel.load(), 42);

    // Per-request options build a fresh instance and leave the registered one alone.
    const std::string other = "https://example.com/custom/level-other.bin";
    online(other);
    GetOptions opts;
    opts.strategy = "test-labelled";
    opts.strategyConfig = {{"label", int64_t{9}}};
    ASSERT_TRUE(engine->get(other, opts).error.empty());
    EXPECT_EQ(gLastLabel.load(), 9);

    const std::string third = "https://example.com/custom/level-third.bin";
    online(third);
    ASSERT_TRUE(engine->get(third, GetOptions{}).error.empty());
    EXPECT_EQ(gLastLabel.load(), 42);
}

TEST_F(PluggableStrategyTest, UnknownRequestTypeIsAnError) {
    const std::string url = "https://example.com/custom/unknown.bin";
    online(url);
    GetOptions opts;
    opts.strategy = "test-never-registered";
    GetResult r = engine->get(url, opts);
    EXPECT_EQ(r.errorCode, MC_ERROR_UNKNOWN_STRATEGY);
    EXPECT_NE(r.error.find("test-never-registered"), std::string::npos);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);
}

TEST_F(PluggableStrategyTest, UnregisteredStoredTypeFallsBackAndWarnsOnce) {
    const std::string a = "https://example.com/custom/stored-a.bin";
    const std::string b = "https://example.com/custom/stored-b.bin";
    seed(a, "fresh", "test-gone-away");
    seed(b, "fresh", "test-gone-away");

    // Cache-level cache-first serves the fresh entries.
    GetResult ra = engine->get(a, GetOptions{});
    GetResult rb = engine->get(b, GetOptions{});
    ASSERT_TRUE(ra.error.empty()) << ra.error;
    ASSERT_TRUE(rb.error.empty()) << rb.error;
    EXPECT_TRUE(ra.fromCache);
    EXPECT_TRUE(rb.fromCache);

    auto warnings = recorder.named(MC_LOG_EVENT_STRATEGY_UNREGISTERED);
    ASSERT_EQ(warnings.size(), 1u);
    EXPECT_EQ(warnings[0].field(MC_LOG_FIELD_STRATEGY), "test-gone-away");
}

TEST_F(PluggableStrategyTest, ForgedResultIsRejected) {
    const std::string url = "https://example.com/custom/forged.bin";
    GetOptions opts;
    opts.strategy = "test-forging";
    GetResult r = engine->get(url, opts);
    EXPECT_EQ(r.errorCode, MC_ERROR_STRATEGY_RESULT_INVALID);
    EXPECT_TRUE(r.uri.empty());
}

TEST_F(PluggableStrategyTest, NetworkFirstFallsBackAfterDeadlineAndStillFillsTheCache) {
    const std::string url = "https://example.com/custom/nf-warm.bin";
    seed(url, "fresh");
    online(url, 500);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.strategyConfig = {{"fallbackAfterMs", int64_t{50}}};
    const auto started = std::chrono::steady_clock::now();
    GetResult r = engine->get(url, opts);
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - started).count();

    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, static_cast<int64_t>(std::string(kCachedBody).size()));
    EXPECT_LT(elapsed, 400);

    const auto networkSize = static_cast<int64_t>(std::string(kNetworkBody).size());
    EXPECT_TRUE(pollUntil([&] {
        auto e = index->get(url);
        return e && e->complete && e->totalSize == networkSize;
    }, 3000));
}

TEST_F(PluggableStrategyTest, NetworkFirstDeadlineWaitsWhenThereIsNothingToFallBackTo) {
    const std::string url = "https://example.com/custom/nf-cold.bin";
    online(url, 200);

    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.strategyConfig = {{"fallbackAfterMs", int64_t{20}}};
    GetResult r = engine->get(url, opts);

    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_FALSE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, static_cast<int64_t>(std::string(kNetworkBody).size()));
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(PluggableStrategyTest, StreamingBehaviourComesFromTheStrategy) {
    EXPECT_EQ(engine->streamingBehaviourFor("test-offline-streaming"), StreamingBehaviour::CacheOnly);
    EXPECT_EQ(engine->streamingBehaviourFor(CacheStrategy::NetworkFirst),
              StreamingBehaviour::NetworkFirst);
    // Empty means the cache level.
    EXPECT_EQ(engine->streamingBehaviourFor(""), StreamingBehaviour::CacheFirst);
    engine->setStrategies({"test-offline-streaming", {}});
    EXPECT_EQ(engine->streamingBehaviourFor(""), StreamingBehaviour::CacheOnly);
}

// ── Index ──────────────────────────────────────────────────────────────

TEST(StrategyIndex, TypeRoundTripsAndLegacyIntsReadAsUnset) {
    const fs::path dir = fs::temp_directory_path() / "mc_strategy_index_test";
    fs::remove_all(dir);
    fs::create_directories(dir);
    const std::string path = (dir / "index.json").string();
    {
        CacheIndex index(path);
        CacheEntry custom;
        custom.key = custom.url = "https://example.com/a";
        custom.strategy = "wifi-only";
        index.put(custom);
        CacheEntry unset;
        unset.key = unset.url = "https://example.com/b";
        index.put(unset);
        index.persist();
    }
    {
        CacheIndex index(path);
        index.load();
        ASSERT_TRUE(index.get("https://example.com/a").has_value());
        EXPECT_EQ(index.get("https://example.com/a")->strategy, "wifi-only");
        EXPECT_EQ(index.get("https://example.com/b")->strategy, "");
    }

    // An index written before strategy types were strings. Records may sit
    // inside an adapter's own JSON as escaped strings, so rewrite the text.
    bool rewrote = false;
    auto replaceAll = [](std::string& s, const std::string& from, const std::string& to) {
        bool any = false;
        for (size_t at = s.find(from); at != std::string::npos; at = s.find(from, at + to.size())) {
            s.replace(at, from.size(), to);
            any = true;
        }
        return any;
    };
    for (const auto& file : fs::recursive_directory_iterator(dir)) {
        if (!file.is_regular_file()) continue;
        std::ifstream in(file.path(), std::ios::binary);
        std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        in.close();
        const bool raw = replaceAll(text, R"("strategy":"wifi-only")", R"("strategy":3)");
        const bool escaped = replaceAll(text, R"(\"strategy\":\"wifi-only\")", R"(\"strategy\":3)");
        if (raw || escaped) {
            std::ofstream(file.path(), std::ios::binary | std::ios::trunc) << text;
            rewrote = true;
        }
    }
    ASSERT_TRUE(rewrote);
    {
        CacheIndex index(path);
        index.load();
        ASSERT_TRUE(index.get("https://example.com/a").has_value());
        EXPECT_EQ(index.get("https://example.com/a")->strategy, "");
    }
    fs::remove_all(dir);
}

// ── Config JSON ────────────────────────────────────────────────────────

TEST(StrategyConfigJson, AcceptsStringObjectLegacyIntAndList) {
    {
        MediaCacheConfig cfg;
        ASSERT_TRUE(parseMediaCacheConfigJson(R"({"strategy":"stale-while-revalidate"})", cfg, nullptr));
        EXPECT_EQ(cfg.strategy, CacheStrategy::StaleWhileRevalidate);
        EXPECT_TRUE(cfg.strategyConfig.empty());
    }
    {
        MediaCacheConfig cfg;
        ASSERT_TRUE(parseMediaCacheConfigJson(
            R"({"strategy":{"type":"network-first","fallbackAfterMs":250}})", cfg, nullptr));
        EXPECT_EQ(cfg.strategy, CacheStrategy::NetworkFirst);
        EXPECT_EQ(configInt(cfg.strategyConfig, "fallbackAfterMs", -1), 250);
        EXPECT_EQ(configString(cfg.strategyConfig, "type", ""), "");
    }
    {
        MediaCacheConfig cfg;
        ASSERT_TRUE(parseMediaCacheConfigJson(R"({"strategy":3})", cfg, nullptr));
        EXPECT_EQ(cfg.strategy, CacheStrategy::CacheOnly);
    }
    {
        MediaCacheConfig cfg;
        ASSERT_TRUE(parseMediaCacheConfigJson(
            R"({"strategy":"wifi-only","strategies":[{"type":"wifi-only","allowCellular":false},{"type":"metered"}]})",
            cfg, nullptr));
        EXPECT_EQ(cfg.strategy, "wifi-only");
        ASSERT_EQ(cfg.strategies.size(), 2u);
        EXPECT_EQ(cfg.strategies[0].type, "wifi-only");
        EXPECT_FALSE(configBool(cfg.strategies[0].config, "allowCellular", true));
        EXPECT_EQ(cfg.strategies[1].type, "metered");
        EXPECT_TRUE(cfg.strategies[1].config.empty());
    }
}

// ── C ABI ──────────────────────────────────────────────────────────────

class StrategyCapiTest : public ::testing::Test {
protected:
    fs::path dir;
    std::string base;
    std::shared_ptr<MockPlatformHttp> mock = std::make_shared<MockPlatformHttp>();
    std::shared_ptr<PlatformHttp> http = mock;
    mc_cache_t cache = nullptr;

    void SetUp() override {
        registerTestFactories();
        dir = fs::temp_directory_path() / "mc_strategy_capi";
        fs::remove_all(dir);
        fs::create_directories(dir);
        base = dir.string();
    }

    void TearDown() override {
        if (cache) mc_destroy(cache);
        fs::remove_all(dir);
    }

    void create(const char* strategy, const char* strategiesJson) {
        mc_config_t cfg;
        mc_config_init(&cfg);
        cfg.base_path = base.c_str();
        cfg.http = &http;
        cfg.strategy = strategy;
        cfg.strategies_json = strategiesJson;
        cache = mc_create(&cfg);
        ASSERT_NE(cache, nullptr);
    }

    void online(const std::string& url) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = bytes(kNetworkBody);
        mock->setResponse(url, resp);
    }
};

TEST_F(StrategyCapiTest, CacheLevelTypeTakesItsOptionsFromTheList) {
    create("test-labelled", R"([{"type":"test-labelled","label":42}])");
    const std::string url = "https://example.com/capi/level.bin";
    online(url);

    gLastLabel = 0;
    mc_get_result_t r = mc_get(cache, url.c_str(), nullptr);
    ASSERT_EQ(r.error, nullptr) << (r.error ? r.error : "");
    EXPECT_EQ(gLastLabel.load(), 42);

    mc_entry_t entry{};
    ASSERT_EQ(mc_get_entry(cache, url.c_str(), &entry), 1);
    EXPECT_EQ(entry.strategy, nullptr) << "no request type, so nothing is stored";
}

TEST_F(StrategyCapiTest, RequestTypeAndOptionsAreHonouredAndStored) {
    create(nullptr, nullptr);
    const std::string url = "https://example.com/capi/request.bin";
    online(url);

    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.strategy = "test-labelled";
    opts.strategy_config_json = R"({"label":9})";
    gLastLabel = 0;
    mc_get_result_t r = mc_get(cache, url.c_str(), &opts);
    ASSERT_EQ(r.error, nullptr) << (r.error ? r.error : "");
    EXPECT_EQ(gLastLabel.load(), 9);

    mc_entry_t entry{};
    ASSERT_EQ(mc_get_entry(cache, url.c_str(), &entry), 1);
    ASSERT_NE(entry.strategy, nullptr);
    EXPECT_STREQ(entry.strategy, "test-labelled");
}

TEST_F(StrategyCapiTest, UnknownRequestTypeCarriesItsCode) {
    create(nullptr, nullptr);
    mc_get_options_t opts;
    mc_get_options_init(&opts);
    opts.strategy = "test-never-registered";
    mc_get_result_t r = mc_get(cache, "https://example.com/capi/unknown.bin", &opts);
    ASSERT_NE(r.error_code, nullptr);
    EXPECT_STREQ(r.error_code, MC_ERROR_UNKNOWN_STRATEGY);
}

TEST_F(StrategyCapiTest, ReportsTheResolvedCacheLevelType) {
    create("test-labelled", nullptr);
    char buf[64];
    EXPECT_EQ(mc_get_strategy(cache, buf, sizeof(buf)), 13);
    EXPECT_STREQ(buf, "test-labelled");

    char small[5];
    EXPECT_EQ(mc_get_strategy(cache, small, sizeof(small)), 13);
    EXPECT_STREQ(small, "test");
    EXPECT_EQ(mc_get_strategy(nullptr, buf, sizeof(buf)), 0);
}

TEST_F(StrategyCapiTest, ReportsAnUnknownCacheLevelTypeAsCacheFirst) {
    create("test-never-registered", nullptr);
    char buf[64];
    mc_get_strategy(cache, buf, sizeof(buf));
    EXPECT_STREQ(buf, "cache-first");
}

TEST(StrategyCapi, KnownTypes) {
    registerTestFactories();
    EXPECT_EQ(mc_is_known_strategy_type("cache-first"), 1);
    EXPECT_EQ(mc_is_known_strategy_type("network-only"), 1);
    EXPECT_EQ(mc_is_known_strategy_type("test-labelled"), 1);
    EXPECT_EQ(mc_is_known_strategy_type("test-never-registered"), 0);
    EXPECT_EQ(mc_is_known_strategy_type(""), 0);
    EXPECT_EQ(mc_is_known_strategy_type(nullptr), 0);
}

// ── Member stores ──────────────────────────────────────────────────────

class PluggableStreamingTest : public ::testing::Test {
protected:
    fs::path dir;
    std::shared_ptr<MockPlatformHttp> http;

    void SetUp() override {
        registerTestFactories();
        dir = fs::temp_directory_path() / "mc_strategy_pluggable_streaming";
        fs::remove_all(dir);
        fs::create_directories(dir);
        http = std::make_shared<MockPlatformHttp>();
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = bytes(kNetworkBody);
        http->setResponse("https://cdn.example.com/seg0.ts", resp);
    }

    void TearDown() override { fs::remove_all(dir); }

    std::unique_ptr<MediaCache> makeCache(const std::string& strategy) {
        MediaCacheConfig cfg;
        cfg.basePath = dir.string();
        cfg.ttl = -1;
        cfg.http = http;
        cfg.strategy = strategy;
        return std::make_unique<MediaCache>(cfg);
    }
};

TEST_F(PluggableStreamingTest, CacheReportsTheResolvedCacheLevelType) {
    EXPECT_EQ(makeCache("test-offline-streaming")->strategy(), "test-offline-streaming");
    EXPECT_EQ(makeCache("no-such-strategy")->strategy(), CacheStrategy::CacheFirst);
}

TEST_F(PluggableStreamingTest, MemberStoreFollowsTheCacheLevelCustomStrategy) {
    auto cache = makeCache("test-offline-streaming");
    auto store = cache->createVideoMemberStore(VideoMemberStoreConfig{});
    EXPECT_TRUE(store->shouldReadCache());
    EXPECT_FALSE(store->shouldWriteCache());
    EXPECT_ANY_THROW(store->fetchThrough("https://cdn.example.com/seg0.ts", MemberKind::Segment));
    EXPECT_EQ(http->getRequestCount("https://cdn.example.com/seg0.ts"), 0);
}

TEST_F(PluggableStreamingTest, MemberStoreFollowsAnExplicitCustomStrategy) {
    auto cache = makeCache(CacheStrategy::CacheFirst);
    VideoMemberStoreConfig c;
    c.strategy = "test-offline-streaming";
    auto store = cache->createVideoMemberStore(std::move(c));
    EXPECT_FALSE(store->shouldWriteCache());
    EXPECT_ANY_THROW(store->fetchThrough("https://cdn.example.com/seg0.ts", MemberKind::Segment));
    EXPECT_EQ(http->getRequestCount("https://cdn.example.com/seg0.ts"), 0);
}

TEST_F(PluggableStreamingTest, MemberStoreDefaultsToCacheFirst) {
    auto cache = makeCache(CacheStrategy::CacheFirst);
    auto store = cache->createVideoMemberStore(VideoMemberStoreConfig{});
    EXPECT_TRUE(store->shouldReadCache());
    EXPECT_TRUE(store->shouldWriteCache());
    auto body = store->fetchThrough("https://cdn.example.com/seg0.ts", MemberKind::Segment);
    EXPECT_EQ(std::string(body.begin(), body.end()), kNetworkBody);
}
