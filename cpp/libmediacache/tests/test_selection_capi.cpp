// Selecting C++ eviction policies, cache plugins and strategies by name
// through the C API (mediacache_ext.h): the has_* queries, the create/release
// handles, and the mc_config_t fields that take a name or a handle.
//
// The policy and plugin here are registered the way an app's C++ would be,
// then reached only through the C functions a binding calls.

#include <gtest/gtest.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/cache_plugin.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/config_json.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/ext_instances.h>
#include <mediacache/log_events.h>
#include <mediacache/mediacache.h>
#include <mediacache/mediacache_ext.h>
#include <mediacache/scalar_config.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_selection_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

std::string lastError() { return mc_last_error(); }

std::vector<uint8_t> bytes(const std::string& s) { return {s.begin(), s.end()}; }

struct LogRecord {
    std::string event;
    std::map<std::string, std::string> fields;
};

struct Recorder {
    std::mutex mutex;
    std::vector<LogRecord> records;

    static void callback(int, const char* event, const mc_log_field_t* fields, int count, void* data) {
        auto* self = static_cast<Recorder*>(data);
        LogRecord r{event, {}};
        for (int i = 0; i < count; ++i) {
            if (fields[i].type == MC_FIELD_STR) r.fields[fields[i].key] = fields[i].s;
        }
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.push_back(std::move(r));
    }

    std::vector<LogRecord> named(const char* event) {
        std::lock_guard<std::mutex> lock(mutex);
        std::vector<LogRecord> out;
        for (const auto& r : records) {
            if (r.event == event) out.push_back(r);
        }
        return out;
    }
};

// ─── A C++ policy: the biggest entry goes first ─────────────────────────

std::atomic<int> g_policiesDestroyed{0};

class LargestFirst : public IEvictionPolicy {
public:
    ~LargestFirst() override { g_policiesDestroyed.fetch_add(1); }

    std::string type() const override { return "test-largest-first"; }

    void attachLog(const log::Logger& log) override {
        log.emit(MC_LOG_INFO, "example.policy_said_hello", {});
    }

    void onAccess(CacheEntry& entry, int64_t nowMs) override {
        entry.accessCount++;
        entry.lastAccessedAt = nowMs;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries, int count) override {
        std::vector<const CacheEntry*> ranked;
        for (const auto& [key, entry] : entries) ranked.push_back(&entry);
        std::sort(ranked.begin(), ranked.end(), [](const CacheEntry* a, const CacheEntry* b) {
            if (a->cachedBytes != b->cachedBytes) return a->cachedBytes > b->cachedBytes;
            return a->lastAccessedAt < b->lastAccessedAt;
        });
        std::vector<std::string> keys;
        for (const CacheEntry* entry : ranked) {
            if (static_cast<int>(keys.size()) >= count) break;
            keys.push_back(entry->cacheKey);
        }
        return keys;
    }

    std::optional<IndexQueryDescriptor> queryDescriptor() const override {
        IndexQueryDescriptor descriptor;
        descriptor.orderBy = "cachedBytes";
        descriptor.ascending = false;
        return descriptor;
    }
};

std::shared_ptr<IEvictionPolicy> makeLargestFirst(const ScalarConfig&) {
    return std::make_shared<LargestFirst>();
}

// ─── A C++ plugin: refuses a host, answers failures with a stored entry ─

class RefuseAndFallback : public CachePlugin {
public:
    explicit RefuseAndFallback(const ScalarConfig& config)
        : blockedHost_(configString(config, "blocked_host", "")),
          fallbackKey_(configString(config, "fallback_key", "")) {}

    std::string name() const override { return "test-refuse-and-fallback"; }

    void requestWillStart(const PluginContext& ctx) override {
        if (!blockedHost_.empty() && ctx.url.find(blockedHost_) != std::string::npos) {
            throw std::runtime_error(blockedHost_ + " is blocked");
        }
    }

    std::optional<GetResult> handlerDidError(const PluginContext& ctx, const std::string&) override {
        if (fallbackKey_.empty() || !ctx.cacheMatch) return std::nullopt;
        return ctx.cacheMatch(fallbackKey_);
    }

private:
    std::string blockedHost_;
    std::string fallbackKey_;
};

std::atomic<int> g_pluginsDestroyed{0};

class Counted : public CachePlugin {
public:
    ~Counted() override { g_pluginsDestroyed.fetch_add(1); }
    std::string name() const override { return "test-counted"; }
};

class Registered : public ::testing::Environment {
public:
    void SetUp() override {
        registerEvictionPolicyFactory("test-largest-first", makeLargestFirst);
        registerCachePluginFactory("test-refuse-and-fallback", [](const ScalarConfig& config) {
            return std::shared_ptr<CachePlugin>(std::make_shared<RefuseAndFallback>(config));
        });
        registerCachePluginFactory("test-counted", [](const ScalarConfig&) {
            return std::shared_ptr<CachePlugin>(std::make_shared<Counted>());
        });
    }
};

const auto* const kRegistered = ::testing::AddGlobalTestEnvironment(new Registered);

}  // namespace

// ─── Eviction policies by name ──────────────────────────────────────────

TEST(SelectPolicy, BuiltInsAreRegisteredNames) {
    for (const char* name : {"lru", "lfu", "decay"}) {
        EXPECT_EQ(mc_has_eviction_policy_factory(name), 1) << name;
        auto policy = ext::takeEvictionPolicy(mc_eviction_policy_create(name, nullptr));
        ASSERT_NE(policy, nullptr) << name;
        EXPECT_EQ(policy->type(), name);
    }
    EXPECT_FALSE(unregisterEvictionPolicyFactory("lru")) << "a built-in cannot be removed";
    EXPECT_EQ(mc_has_eviction_policy_factory("test-largest-first"), 1);
    EXPECT_EQ(mc_has_eviction_policy_factory("no-such-policy"), 0);
    EXPECT_EQ(mc_has_eviction_policy_factory(nullptr), 0);
}

TEST(SelectPolicy, CreateReadsDecayParameters) {
    auto pushable = ext::takeEvictionPolicy(mc_eviction_policy_create("decay", "{}"));
    EXPECT_TRUE(pushable->queryDescriptor().has_value());
    auto weighted =
        ext::takeEvictionPolicy(mc_eviction_policy_create("decay", "{\"sizeWeight\":0.5}"));
    EXPECT_FALSE(weighted->queryDescriptor().has_value()) << "a weighted decay cannot push down";
}

TEST(SelectPolicy, CreateRefusesAnUnknownName) {
    EXPECT_EQ(mc_eviction_policy_create("no-such-policy", nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(lastError().find("no-such-policy"), std::string::npos);
    EXPECT_EQ(mc_eviction_policy_create(nullptr, nullptr), nullptr);
    EXPECT_EQ(mc_eviction_policy_create("", nullptr), nullptr);
    mc_eviction_policy_release(nullptr);
}

TEST(SelectPolicy, RegisteringOverABuiltInReplacesItEverywhere) {
    registerEvictionPolicyFactory("lru", makeLargestFirst);
    auto viaC = ext::takeEvictionPolicy(mc_eviction_policy_create("lru", nullptr));
    EXPECT_EQ(viaC->type(), "test-largest-first");

    MediaCacheConfig parsed;
    ASSERT_TRUE(parseMediaCacheConfigJson("{\"evictionPolicy\":\"lru\"}", parsed));
    EXPECT_EQ(parsed.evictionPolicy->queryDescriptor()->orderBy, "cachedBytes")
        << "the JSON config resolves names through the registry too";

    EXPECT_TRUE(unregisterEvictionPolicyFactory("lru"));
    EXPECT_EQ(createEvictionPolicyFromFactory("lru")->queryDescriptor()->orderBy, "lastAccessedAt");
}

TEST(SelectPolicy, TheJsonConfigKeepsItsDecayParameters) {
    MediaCacheConfig parsed;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        "{\"evictionPolicy\":\"decay\",\"decayHalfLifeMs\":1000,\"sizeWeight\":0.25}", parsed));
    EXPECT_EQ(parsed.evictionPolicy->type(), "decay");
    EXPECT_FALSE(parsed.evictionPolicy->queryDescriptor().has_value())
        << "the top-level sizeWeight reached the decay policy";
}

namespace {

class SelectPolicyConfig : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("policy");
        base_ = dir_.string();
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        config_.max_size_bytes = 100;
        config_.eviction_policy = MC_EVICTION_LRU;
    }
    void TearDown() override {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    // Puts 20, 60 and 30 bytes into a 100-byte cache: the last put goes over,
    // and LRU would take "first" where largest-first takes "biggest".
    std::map<std::string, bool> fill() {
        mc_cache_t cache = mc_create(&config_);
        EXPECT_NE(cache, nullptr) << mc_last_error();
        if (cache == nullptr) return {};
        std::map<std::string, std::string> keys;
        for (const auto& [name, size] : std::vector<std::pair<std::string, int>>{
                 {"first", 20}, {"biggest", 60}, {"last", 30}}) {
            std::vector<uint8_t> body(static_cast<size_t>(size), 7);
            char key[256] = {};
            EXPECT_EQ(mc_put(cache, ("https://cdn.example.com/" + name).c_str(), body.data(), size,
                             nullptr, key, sizeof key),
                      0);
            keys[name] = key;
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }
        std::map<std::string, bool> kept;
        for (const auto& [name, key] : keys) kept[name] = mc_has(cache, key.c_str()) == 1;
        mc_destroy(cache);
        return kept;
    }

    fs::path dir_;
    std::string base_;
    mc_config_t config_{};
};

}  // namespace

TEST_F(SelectPolicyConfig, TheEnumStillSelectsABuiltIn) {
    const auto kept = fill();
    EXPECT_FALSE(kept.at("first"));
    EXPECT_TRUE(kept.at("biggest"));
}

TEST_F(SelectPolicyConfig, ATypeNameWinsOverTheEnum) {
    config_.eviction_policy_type = "test-largest-first";
    const auto kept = fill();
    EXPECT_TRUE(kept.at("first"));
    EXPECT_FALSE(kept.at("biggest"));
    EXPECT_TRUE(kept.at("last"));
}

TEST_F(SelectPolicyConfig, AHandleWinsOverBoth) {
    config_.eviction_policy_type = "definitely-not-registered";
    config_.eviction_policy_instance = mc_eviction_policy_create("test-largest-first", nullptr);
    ASSERT_NE(config_.eviction_policy_instance, nullptr) << lastError();
    const auto kept = fill();
    EXPECT_FALSE(kept.at("biggest"));
}

TEST_F(SelectPolicyConfig, AnUnknownTypeNameFailsCreate) {
    config_.eviction_policy_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(lastError().find("definitely-not-registered"), std::string::npos) << lastError();
}

TEST_F(SelectPolicyConfig, AHandleIsConsumedWhenCreateFails) {
    const int before = g_policiesDestroyed.load();
    config_.eviction_policy_instance = mc_eviction_policy_create("test-largest-first", nullptr);
    config_.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_EQ(g_policiesDestroyed.load(), before + 1);
}

TEST_F(SelectPolicyConfig, ANamedPolicyIsDestroyedWithItsCache) {
    const int before = g_policiesDestroyed.load();
    config_.eviction_policy_type = "test-largest-first";
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();
    EXPECT_EQ(g_policiesDestroyed.load(), before);
    mc_destroy(cache);
    EXPECT_EQ(g_policiesDestroyed.load(), before + 1);
}

TEST_F(SelectPolicyConfig, TheDecayTypeReadsItsConfigAndTheDecayFields) {
    config_.eviction_policy_type = "decay";
    config_.size_weight = 0.5;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();
    mc_destroy(cache);
    config_.eviction_policy_config_json = "{\"decayHalfLifeMs\":60000}";
    cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();
    mc_destroy(cache);
}

TEST_F(SelectPolicyConfig, APolicyLogsThroughTheOwningCache) {
    Recorder recorder;
    config_.name = "policy-host";
    config_.log_callback = &Recorder::callback;
    config_.log_user_data = &recorder;
    config_.log_level = MC_LOG_INFO;
    config_.eviction_policy_type = "test-largest-first";
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();
    mc_destroy(cache);

    const auto hello = recorder.named("example.policy_said_hello");
    ASSERT_EQ(hello.size(), 1u);
    EXPECT_EQ(hello[0].fields.at("cacheId"), "policy-host");
}

// ─── Cache plugins by name ──────────────────────────────────────────────

TEST(SelectPlugin, CreateFindsARegisteredName) {
    EXPECT_EQ(mc_has_cache_plugin_factory("test-refuse-and-fallback"), 1);
    auto plugin = ext::takeCachePlugin(
        mc_cache_plugin_create("test-refuse-and-fallback", "{\"blocked_host\":\"blocked.example\"}"));
    ASSERT_NE(plugin, nullptr) << lastError();
    EXPECT_EQ(plugin->name(), "test-refuse-and-fallback");

    PluginContext ctx;
    ctx.url = "https://blocked.example/a";
    EXPECT_THROW(plugin->requestWillStart(ctx), std::runtime_error) << "the config reached the factory";
}

TEST(SelectPlugin, CreateRefusesAnUnknownName) {
    EXPECT_EQ(mc_has_cache_plugin_factory("no-such-plugin"), 0);
    EXPECT_EQ(mc_cache_plugin_create("no-such-plugin", nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(lastError().find("no-such-plugin"), std::string::npos);
    EXPECT_EQ(mc_cache_plugin_create(nullptr, nullptr), nullptr);
    EXPECT_EQ(mc_cache_plugin_create("", nullptr), nullptr);
    mc_cache_plugin_release(nullptr);
}

TEST(SelectPlugin, AReleasedHandleDestroysItsPlugin) {
    const int before = g_pluginsDestroyed.load();
    mc_cache_plugin_release(mc_cache_plugin_create("test-counted", nullptr));
    EXPECT_EQ(g_pluginsDestroyed.load(), before + 1);
}

namespace {

class SelectPluginConfig : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("plugin");
        base_ = dir_.string();
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        config_.name = "c-plugin-host";
        config_.log_callback = &Recorder::callback;
        config_.log_user_data = &log_;
        config_.log_level = MC_LOG_DEBUG;
    }
    void TearDown() override {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    fs::path dir_;
    std::string base_;
    mc_config_t config_{};
    Recorder log_;
};

}  // namespace

TEST_F(SelectPluginConfig, AFallbackReachesTheCResult) {
    mc_cache_plugin_t plugins[] = {mc_cache_plugin_create(
        "test-refuse-and-fallback",
        "{\"blocked_host\":\"blocked.example\",\"fallback_key\":\"https://cdn.example.com/placeholder\"}")};
    ASSERT_NE(plugins[0], nullptr) << lastError();
    config_.plugins = plugins;
    config_.plugin_count = 1;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();

    const std::vector<uint8_t> body = bytes("placeholder");
    char key[256] = {};
    ASSERT_EQ(mc_put(cache, "https://cdn.example.com/placeholder", body.data(), body.size(), nullptr,
                     key, sizeof key),
              0);

    mc_get_result_t r = mc_get(cache, "https://blocked.example/a.jpg", nullptr);
    EXPECT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(r.from_fallback, 1);
    EXPECT_EQ(r.from_cache, 1);
    EXPECT_STREQ(r.cache_key, key);
    mc_body_release(r.body);

    mc_get_result_t plain = mc_get(cache, "https://cdn.example.com/placeholder", nullptr);
    EXPECT_EQ(plain.from_fallback, 0);
    mc_body_release(plain.body);
    mc_destroy(cache);

    const auto served = log_.named(MC_LOG_EVENT_PLUGIN_FALLBACK_SERVED);
    ASSERT_EQ(served.size(), 1u);
    EXPECT_EQ(served[0].fields.at("cacheId"), "c-plugin-host");
    EXPECT_NE(served[0].fields.at("error").find("blocked.example is blocked"), std::string::npos);
}

TEST_F(SelectPluginConfig, ARefusalWithoutAFallbackIsAPluginError) {
    mc_cache_plugin_t plugins[] = {
        mc_cache_plugin_create("test-refuse-and-fallback", "{\"blocked_host\":\"blocked.example\"}")};
    config_.plugins = plugins;
    config_.plugin_count = 1;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();

    mc_get_result_t r = mc_get(cache, "https://blocked.example/a.jpg", nullptr);
    ASSERT_NE(r.error, nullptr);
    EXPECT_STREQ(r.error_code, MC_ERROR_PLUGIN_ERROR);
    EXPECT_NE(std::string(r.error).find("blocked.example is blocked"), std::string::npos) << r.error;
    mc_body_release(r.body);
    mc_destroy(cache);
}

TEST_F(SelectPluginConfig, PluginsAreConsumedWhenCreateFails) {
    const int before = g_pluginsDestroyed.load();
    mc_cache_plugin_t plugins[] = {mc_cache_plugin_create("test-counted", nullptr),
                                   mc_cache_plugin_create("test-counted", nullptr)};
    config_.plugins = plugins;
    config_.plugin_count = 2;
    config_.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_EQ(g_pluginsDestroyed.load(), before + 2);
}

TEST_F(SelectPluginConfig, PluginsAreDestroyedWithTheirCache) {
    const int before = g_pluginsDestroyed.load();
    mc_cache_plugin_t plugins[] = {mc_cache_plugin_create("test-counted", nullptr)};
    config_.plugins = plugins;
    config_.plugin_count = 1;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << lastError();
    EXPECT_EQ(g_pluginsDestroyed.load(), before);
    mc_destroy(cache);
    EXPECT_EQ(g_pluginsDestroyed.load(), before + 1);
}

// ─── Strategies by name ─────────────────────────────────────────────────

TEST(SelectStrategy, HasReportsRegistrationsOnly) {
    EXPECT_EQ(mc_has_cache_strategy_factory("cache-first"), 0)
        << "the built-ins are always there and are not registrations";
    EXPECT_EQ(mc_has_cache_strategy_factory("test-unregistered"), 0);
    EXPECT_EQ(mc_has_cache_strategy_factory(nullptr), 0);

    auto nothing = [](const ScalarConfig&) -> std::shared_ptr<ICacheStrategy> { return nullptr; };
    ASSERT_TRUE(registerCacheStrategyFactory("test-selectable", nothing));
    EXPECT_EQ(mc_has_cache_strategy_factory("test-selectable"), 1);
    EXPECT_TRUE(unregisterCacheStrategyFactory("test-selectable"));
    EXPECT_EQ(mc_has_cache_strategy_factory("test-selectable"), 0);
}
