// Eviction policies implemented in C (mediacache_ext.h).
//
// The "c-largest-first" example ranks through the vtable three ways - wrapped
// directly, behind a deferring vtable that answers from another thread, and
// registered by name - and must evict the same entries each time. The rest
// covers what a policy is shown, the bookkeeping hook, the query descriptor,
// registration, selecting a policy through mc_config_t, and how a policy's
// failures are contained.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstring>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <mediacache/cache_index.h>
#include <mediacache/config_json.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>
#include <mediacache/log_events.h>
#include <mediacache/media_cache.h>
#include <mediacache/mediacache.h>
#include <mediacache/range_store.h>

#include "eviction_policy_example.h"

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

fs::path tmpDir(const std::string& tag) {
    auto p = fs::temp_directory_path() /
             ("mc_ext_policy_" + tag + "_" +
              std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(p);
    return p;
}

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

std::string text(mc_str_t s) { return s.ptr != nullptr ? std::string(s.ptr, s.len) : std::string(); }

const mc_eviction_policy_vtable_t& largestFirst() { return *mc_largest_first_example_vtable(); }

// The example behind a deferring vtable: each ranking is answered from a
// fresh thread after the method has returned.
mc_eviction_policy_vtable_t deferredLargestFirst() {
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 10'000;
    vt.eviction_candidates = [](void* self, const mc_policy_entry_t* const* entries, size_t n,
                                int count, mc_call_t* call) {
        std::thread([=] { largestFirst().eviction_candidates(self, entries, n, count, call); })
            .detach();
    };
    vt.query_descriptor = [](void* self, mc_call_t* call) {
        std::thread([=] { largestFirst().query_descriptor(self, call); }).detach();
    };
    return vt;
}

std::shared_ptr<IEvictionPolicy> wrapped(const mc_eviction_policy_vtable_t& vt, void* self = nullptr) {
    return ext::takeEvictionPolicy(mc_eviction_policy_wrap(&vt, self));
}

class ExtPolicyPass : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("pass");
        index_ = std::make_unique<CacheIndex>((dir_ / "index.json").string());
        store_ = std::make_unique<RangeStore>(dir_ / "data");
    }
    void TearDown() override {
        store_.reset();
        index_.reset();
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    CacheEntry& add(const std::string& key, int64_t bytes, int64_t lastAccessedAt) {
        CacheEntry e;
        e.cacheKey = key;
        e.url = "https://cdn.example.com/" + key;
        e.totalSize = bytes;
        e.cachedBytes = bytes;
        e.createdAt = 1000;
        e.lastAccessedAt = lastAccessedAt;
        e.complete = true;
        index_->put(e);
        std::vector<uint8_t> data(static_cast<size_t>(bytes), 0xAB);
        store_->writeRange(key, 0, data.data(), data.size());
        entries_[key] = e;
        return entries_[key];
    }

    int evict(std::shared_ptr<IEvictionPolicy> policy, int64_t maxSizeBytes) {
        EvictionConfig config;
        config.maxSizeBytes = maxSizeBytes;
        config.policy = std::move(policy);
        EvictionManager manager(*index_, *store_, config);
        return manager.evict();
    }

    fs::path dir_;
    std::unique_ptr<CacheIndex> index_;
    std::unique_ptr<RangeStore> store_;
    std::map<std::string, CacheEntry> entries_;
};

}  // namespace

// ─── The example ranks the same through every route ─────────────────────

namespace {

struct PolicyCase {
    const char* name;
    std::function<std::shared_ptr<IEvictionPolicy>()> make;
};

}  // namespace

class ExtPolicyRoutes : public ExtPolicyPass, public ::testing::WithParamInterface<PolicyCase> {};

TEST_P(ExtPolicyRoutes, EvictsTheBiggestEntryFirst) {
    add("small", 100, 1);
    add("big", 500, 3);
    add("medium", 300, 2);
    evict(GetParam().make(), 450);
    EXPECT_FALSE(index_->has("big"));
    EXPECT_TRUE(index_->has("small"));
    EXPECT_TRUE(index_->has("medium"));
}

TEST_P(ExtPolicyRoutes, ATieGoesToTheLeastRecentlyUsed) {
    add("older", 200, 1);
    add("newer", 200, 2);
    add("small", 50, 0);
    evict(GetParam().make(), 300);
    EXPECT_FALSE(index_->has("older"));
    EXPECT_TRUE(index_->has("newer"));
    EXPECT_TRUE(index_->has("small"));
}

TEST_P(ExtPolicyRoutes, KeepsGoingUntilUnderBudget) {
    for (int i = 0; i < 25; ++i) add("e" + std::to_string(i), 100 + i, i);
    evict(GetParam().make(), 1000);
    EXPECT_LE(index_->getTotalCachedSize(), 1000);
    EXPECT_TRUE(index_->has("e0")) << "the smallest stays";
    EXPECT_FALSE(index_->has("e24")) << "the largest goes";
}

INSTANTIATE_TEST_SUITE_P(
    Routes, ExtPolicyRoutes,
    ::testing::Values(
        PolicyCase{"Wrapped", [] { return wrapped(largestFirst()); }},
        PolicyCase{"Deferred",
                   [] {
                       static const mc_eviction_policy_vtable_t vt = deferredLargestFirst();
                       return wrapped(vt);
                   }},
        PolicyCase{"Registered",
                   [] {
                       EXPECT_EQ(mc_largest_first_example_register(), 0);
                       return createEvictionPolicyFromFactory("c-largest-first", {});
                   }}),
    [](const ::testing::TestParamInfo<PolicyCase>& info) { return std::string(info.param.name); });

// ─── What a policy is shown ─────────────────────────────────────────────

namespace {

struct SeenEntry {
    std::string key, url, parentKey;
    std::vector<std::string> tags;
    int64_t totalSize, cachedBytes, createdAt, lastAccessedAt, expiresAt, accessCount;
    double score;
    int pinned, complete, stale;
};

std::mutex g_seenMutex;
std::vector<SeenEntry> g_seen;
int g_seenCount = 0;

SeenEntry seen(const mc_policy_entry_t& e) {
    SeenEntry s{text(e.key), text(e.url), text(e.parent_key), {}, e.total_size, e.cached_bytes,
                e.created_at, e.last_accessed_at, e.expires_at, e.access_count, e.score,
                e.pinned, e.complete, e.stale};
    for (size_t i = 0; i < e.tag_count; ++i) s.tags.push_back(text(e.tags[i]));
    return s;
}

mc_eviction_policy_vtable_t recordingPolicy() {
    mc_eviction_policy_vtable_t vt{};
    vt.struct_size = sizeof vt;
    vt.eviction_candidates = [](void*, const mc_policy_entry_t* const* entries, size_t n, int count,
                                mc_call_t* call) {
        std::lock_guard<std::mutex> lock(g_seenMutex);
        g_seen.clear();
        g_seenCount = count;
        for (size_t i = 0; i < n; ++i) g_seen.push_back(seen(*entries[i]));
        mc_call_complete(call, MC_CALL_OK);
    };
    return vt;
}

const SeenEntry* seenEntry(const std::string& key) {
    for (const auto& s : g_seen) {
        if (s.key == key) return &s;
    }
    return nullptr;
}

}  // namespace

TEST_F(ExtPolicyPass, ACandidateCarriesItsEntry) {
    CacheEntry e;
    e.cacheKey = "tagged";
    e.url = "https://cdn.example.com/tagged";
    e.totalSize = 900;
    e.cachedBytes = 400;
    e.createdAt = 11;
    e.lastAccessedAt = 22;
    e.expiresAt = nowMs() + 3'600'000;
    e.accessCount = 7;
    e.score = 2.5;
    e.stale = true;
    e.tags = {"feed", "ü"};
    index_->put(e);
    std::vector<uint8_t> data(400, 1);
    store_->writeRange("tagged", 0, data.data(), data.size());
    CacheEntry& pinned = add("pinned", 100, 1);
    pinned.pinned = true;
    index_->put(pinned);

    static const mc_eviction_policy_vtable_t vt = recordingPolicy();
    evict(wrapped(vt), 10);

    std::lock_guard<std::mutex> lock(g_seenMutex);
    EXPECT_EQ(g_seenCount, 10);
    EXPECT_EQ(seenEntry("pinned"), nullptr) << "a pinned entry is never a candidate";
    const SeenEntry* s = seenEntry("tagged");
    ASSERT_NE(s, nullptr);
    EXPECT_EQ(s->url, "https://cdn.example.com/tagged");
    EXPECT_EQ(s->parentKey, "");
    EXPECT_EQ(s->tags, (std::vector<std::string>{"feed", "ü"}));
    EXPECT_EQ(s->totalSize, 900);
    EXPECT_EQ(s->cachedBytes, 400);
    EXPECT_EQ(s->createdAt, 11);
    EXPECT_EQ(s->lastAccessedAt, 22);
    EXPECT_EQ(s->expiresAt, e.expiresAt);
    EXPECT_EQ(s->accessCount, 7);
    EXPECT_DOUBLE_EQ(s->score, 2.5);
    EXPECT_EQ(s->pinned, 0);
    EXPECT_EQ(s->complete, 0);
    EXPECT_EQ(s->stale, 1);
}

TEST_F(ExtPolicyPass, AChunkCandidateNamesItsParent) {
    CacheEntry parent;
    parent.cacheKey = "video";
    parent.url = "https://cdn.example.com/video";
    parent.totalSize = 400;
    parent.cachedBytes = 400;
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    index_->put(parent);
    for (int i = 0; i < 2; ++i) {
        CacheEntry chunk;
        chunk.cacheKey = "video#chunk:" + std::to_string(i);
        chunk.url = parent.url;
        chunk.parentCacheKey = "video";
        chunk.chunkIndex = i;
        chunk.chunkStart = i * 200;
        chunk.chunkEnd = (i + 1) * 200;
        chunk.cachedBytes = 200;
        chunk.totalSize = 200;
        index_->put(chunk);
    }
    std::vector<uint8_t> data(400, 1);
    store_->writeRange("video", 0, data.data(), data.size());

    static const mc_eviction_policy_vtable_t vt = recordingPolicy();
    evict(wrapped(vt), 10);

    std::lock_guard<std::mutex> lock(g_seenMutex);
    const SeenEntry* chunk = seenEntry("video#chunk:0");
    ASSERT_NE(chunk, nullptr);
    EXPECT_EQ(chunk->parentKey, "video");
    EXPECT_EQ(seenEntry("video"), nullptr) << "a chunk-evicted parent is ranked by its chunks";
}

// ─── Bookkeeping ────────────────────────────────────────────────────────

TEST_F(ExtPolicyPass, OnAccessKeepsTheBookkeepingItReturns) {
    static std::atomic<int> calls{0};
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.on_access = [](void*, const mc_policy_entry_t* entry, mc_policy_access_t* access,
                      int64_t now) {
        calls.fetch_add(1);
        EXPECT_EQ(text(entry->key), "k");
        EXPECT_EQ(access->access_count, 3) << "starts at the entry's values";
        access->score = 42.0;
        access->access_count += 10;
        access->last_accessed_at = now + 1;
    };
    CacheEntry& e = add("k", 10, 5);
    e.accessCount = 3;
    index_->put(e);

    EvictionConfig config;
    config.policy = wrapped(vt);
    EvictionManager manager(*index_, *store_, config);
    const int64_t before = nowMs();
    manager.touch("k");

    EXPECT_EQ(calls.load(), 1);
    const auto after = index_->get("k").value();
    EXPECT_DOUBLE_EQ(after.score, 42.0);
    EXPECT_EQ(after.accessCount, 13);
    EXPECT_GT(after.lastAccessedAt, before);
}

TEST_F(ExtPolicyPass, ANullOnAccessKeepsTheBuiltInBookkeeping) {
    add("k", 10, 5);
    EvictionConfig config;
    config.policy = wrapped(largestFirst());
    EvictionManager manager(*index_, *store_, config);
    const int64_t before = nowMs();
    manager.touch("k");
    const auto after = index_->get("k").value();
    EXPECT_EQ(after.accessCount, 1);
    EXPECT_GE(after.lastAccessedAt, before);
    EXPECT_GT(after.score, 0.0);
}

// ─── The query descriptor ───────────────────────────────────────────────

namespace {

std::shared_ptr<IEvictionPolicy> describing(const char* json) {
    static std::mutex mutex;
    static std::string g_json;
    {
        std::lock_guard<std::mutex> lock(mutex);
        g_json = json != nullptr ? json : "";
    }
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.query_descriptor = [](void*, mc_call_t* call) {
        std::lock_guard<std::mutex> lock(mutex);
        if (g_json.empty()) {
            mc_call_complete(call, MC_CALL_NOT_FOUND);
            return;
        }
        mc_call_set_bytes(call, g_json.data(), g_json.size());
        mc_call_complete(call, MC_CALL_OK);
    };
    return wrapped(vt);
}

}  // namespace

TEST(ExtPolicyDescriptor, ReadsTheHostsDescriptor) {
    auto descriptor = wrapped(largestFirst())->queryDescriptor();
    ASSERT_TRUE(descriptor.has_value());
    EXPECT_EQ(descriptor->orderBy, "cachedBytes");
    EXPECT_FALSE(descriptor->ascending);

    descriptor = describing("{\"orderBy\":\"decayRank\",\"params\":{\"lambda\":0.5}}")->queryDescriptor();
    ASSERT_TRUE(descriptor.has_value());
    EXPECT_TRUE(descriptor->ascending) << "ascending defaults to true";
    EXPECT_DOUBLE_EQ(configDouble(descriptor->params, "lambda"), 0.5);
}

TEST(ExtPolicyDescriptor, NoDescriptorMeansRankInMemory) {
    EXPECT_FALSE(describing(nullptr)->queryDescriptor().has_value());
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.query_descriptor = nullptr;
    EXPECT_FALSE(wrapped(vt)->queryDescriptor().has_value());
}

TEST(ExtPolicyDescriptor, AMalformedDescriptorIsAFailure) {
    for (const char* bad : {"not json", "[]", "{}", "{\"orderBy\":\"\"}", "{\"orderBy\":1}",
                            "{\"orderBy\":\"x\",\"ascending\":\"yes\"}",
                            "{\"orderBy\":\"x\",\"params\":[1]}"}) {
        EXPECT_THROW(describing(bad)->queryDescriptor(), ExtensionError) << bad;
    }
}

// ─── Registration ───────────────────────────────────────────────────────

namespace {

int createNothing(void*, const char*, void** out) {
    *out = nullptr;
    return 0;
}

std::string lastError() { return mc_last_error(); }

}  // namespace

TEST(ExtPolicyRegistration, RejectsAnUnusableVtable) {
    auto expectRejected = [](const mc_eviction_policy_vtable_t* vt, const char* reason) {
        EXPECT_EQ(mc_register_eviction_policy("rejected", vt, createNothing, nullptr, nullptr), -1);
        EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
        EXPECT_NE(lastError().find(reason), std::string::npos) << lastError();
        EXPECT_EQ(mc_eviction_policy_wrap(vt, nullptr), nullptr);
    };
    mc_eviction_policy_vtable_t vt = largestFirst();
    expectRejected(nullptr, "null-vtable");
    vt.struct_size = offsetof(mc_eviction_policy_vtable_t, eviction_candidates);
    expectRejected(&vt, "struct-too-small");
    vt = largestFirst();
    vt.flags = 0x40;
    expectRejected(&vt, "unknown-flags");
    vt = largestFirst();
    vt.eviction_candidates = nullptr;
    expectRejected(&vt, "missing-method");
    vt = largestFirst();
    vt.flags = MC_EXT_DEFERS;
    vt.on_access = [](void*, const mc_policy_entry_t*, mc_policy_access_t*, int64_t) {};
    expectRejected(&vt, "sync-only-method");
    EXPECT_NE(lastError().find("on_access"), std::string::npos);
    EXPECT_EQ(mc_has_eviction_policy_factory("rejected"), 0);
}

TEST(ExtPolicyRegistration, BuiltInsAreRegisteredNames) {
    for (const char* name : {"lru", "lfu", "decay"}) {
        EXPECT_EQ(mc_has_eviction_policy_factory(name), 1) << name;
        auto policy = ext::takeEvictionPolicy(mc_eviction_policy_create(name, nullptr));
        ASSERT_NE(policy, nullptr) << name;
        EXPECT_EQ(policy->type(), name);
    }
    EXPECT_EQ(mc_unregister_eviction_policy("lru"), 0) << "a built-in cannot be removed";
}

TEST(ExtPolicyRegistration, CreateReadsDecayParameters) {
    auto pushable = ext::takeEvictionPolicy(mc_eviction_policy_create("decay", "{}"));
    EXPECT_TRUE(pushable->queryDescriptor().has_value());
    auto weighted =
        ext::takeEvictionPolicy(mc_eviction_policy_create("decay", "{\"sizeWeight\":0.5}"));
    EXPECT_FALSE(weighted->queryDescriptor().has_value()) << "a weighted decay cannot push down";
}

TEST(ExtPolicyRegistration, CreateRefusesAnUnknownName) {
    EXPECT_EQ(mc_eviction_policy_create("no-such-policy", nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(lastError().find("no-such-policy"), std::string::npos);
    EXPECT_EQ(mc_eviction_policy_create(nullptr, nullptr), nullptr);
    EXPECT_EQ(mc_eviction_policy_create("", nullptr), nullptr);
    mc_eviction_policy_release(nullptr);
}

TEST(ExtPolicyRegistration, RegisteringOverABuiltInReplacesItEverywhere) {
    ASSERT_EQ(mc_register_eviction_policy("lru", &largestFirst(), createNothing, nullptr, nullptr), 0);
    EXPECT_EQ(createEvictionPolicyFromFactory("lru")->type(), "lru");
    EXPECT_FALSE(createEvictionPolicyFromFactory("lru")->queryDescriptor()->ascending)
        << "the override's descriptor, not the built-in's";

    MediaCacheConfig parsed;
    ASSERT_TRUE(parseMediaCacheConfigJson("{\"evictionPolicy\":\"lru\"}", parsed));
    EXPECT_EQ(parsed.evictionPolicy->queryDescriptor()->orderBy, "cachedBytes")
        << "the JSON config resolves names through the registry too";

    EXPECT_EQ(mc_unregister_eviction_policy("lru"), 1);
    EXPECT_EQ(createEvictionPolicyFromFactory("lru")->queryDescriptor()->orderBy, "lastAccessedAt");
}

TEST(ExtPolicyRegistration, TheJsonConfigKeepsItsDecayParameters) {
    MediaCacheConfig parsed;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        "{\"evictionPolicy\":\"decay\",\"decayHalfLifeMs\":1000,\"sizeWeight\":0.25}", parsed));
    EXPECT_EQ(parsed.evictionPolicy->type(), "decay");
    EXPECT_FALSE(parsed.evictionPolicy->queryDescriptor().has_value())
        << "the top-level sizeWeight reached the decay policy";
}

// ─── Selecting a policy through mc_config_t ─────────────────────────────

namespace {

class ExtPolicyConfig : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = tmpDir("capi");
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

std::atomic<int> g_destroyed{0};

mc_eviction_policy_vtable_t countedLargestFirst() {
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.destroy = [](void*) { g_destroyed.fetch_add(1); };
    return vt;
}

}  // namespace

TEST_F(ExtPolicyConfig, TheEnumStillSelectsABuiltIn) {
    const auto kept = fill();
    EXPECT_FALSE(kept.at("first"));
    EXPECT_TRUE(kept.at("biggest"));
}

TEST_F(ExtPolicyConfig, ATypeNameWinsOverTheEnum) {
    ASSERT_EQ(mc_largest_first_example_register(), 0);
    config_.eviction_policy_type = "c-largest-first";
    const auto kept = fill();
    EXPECT_TRUE(kept.at("first"));
    EXPECT_FALSE(kept.at("biggest"));
    EXPECT_TRUE(kept.at("last"));
}

TEST_F(ExtPolicyConfig, AnInstanceWinsOverBoth) {
    config_.eviction_policy_type = "definitely-not-registered";
    config_.eviction_policy_instance = mc_eviction_policy_wrap(&largestFirst(), nullptr);
    const auto kept = fill();
    EXPECT_FALSE(kept.at("biggest"));
}

TEST_F(ExtPolicyConfig, AnUnknownTypeNameFailsCreate) {
    config_.eviction_policy_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_NE(lastError().find("definitely-not-registered"), std::string::npos) << lastError();
}

TEST_F(ExtPolicyConfig, AnInstanceIsConsumedWhenCreateFails) {
    static const mc_eviction_policy_vtable_t vt = countedLargestFirst();
    const int before = g_destroyed.load();
    config_.eviction_policy_instance = mc_eviction_policy_wrap(&vt, nullptr);
    config_.index_adapter_type = "definitely-not-registered";
    EXPECT_EQ(mc_create(&config_), nullptr);
    EXPECT_EQ(g_destroyed.load(), before + 1);
}

TEST_F(ExtPolicyConfig, AFactoryInstanceIsDestroyedWithItsCache) {
    static const mc_eviction_policy_vtable_t vt = countedLargestFirst();
    ASSERT_EQ(mc_register_eviction_policy("ext-counted", &vt, createNothing, nullptr, nullptr), 0);
    const int before = g_destroyed.load();
    config_.eviction_policy_type = "ext-counted";
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    EXPECT_EQ(g_destroyed.load(), before);
    mc_destroy(cache);
    EXPECT_EQ(g_destroyed.load(), before + 1);
    mc_unregister_eviction_policy("ext-counted");
}

TEST_F(ExtPolicyConfig, TheDecayTypeReadsItsConfigAndTheDecayFields) {
    config_.eviction_policy_type = "decay";
    config_.size_weight = 0.5;
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    mc_destroy(cache);
    config_.eviction_policy_config_json = "{\"decayHalfLifeMs\":60000}";
    cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    mc_destroy(cache);
}

namespace {

std::atomic<const mc_ext_host_t*> g_host{nullptr};

struct Recorder {
    std::mutex mutex;
    std::vector<std::map<std::string, std::string>> records;
    static void callback(int, const char* event, const mc_log_field_t* fields, int count, void* data) {
        if (std::strcmp(event, "example.policy_said_hello") != 0) return;
        auto* self = static_cast<Recorder*>(data);
        std::map<std::string, std::string> r;
        for (int i = 0; i < count; ++i) {
            if (fields[i].type == MC_FIELD_STR) r[fields[i].key] = fields[i].s;
        }
        std::lock_guard<std::mutex> lock(self->mutex);
        self->records.push_back(std::move(r));
    }
};

}  // namespace

TEST_F(ExtPolicyConfig, LogsGoThroughTheOwningCache) {
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.attach = [](void*, const mc_ext_host_t* host) { g_host = host; };
    Recorder recorder;
    config_.name = "policy-host";
    config_.log_callback = &Recorder::callback;
    config_.log_user_data = &recorder;
    config_.log_level = MC_LOG_INFO;
    config_.eviction_policy_instance = mc_eviction_policy_wrap(&vt, nullptr);
    mc_cache_t cache = mc_create(&config_);
    ASSERT_NE(cache, nullptr) << mc_last_error();
    ASSERT_NE(g_host.load(), nullptr);
    mc_ext_log(g_host.load(), MC_LOG_INFO, "example.policy_said_hello", nullptr, 0);
    mc_destroy(cache);
    ASSERT_EQ(recorder.records.size(), 1u);
    EXPECT_EQ(recorder.records[0].at("cacheId"), "policy-host");
}

// ─── How a policy's failures are contained ──────────────────────────────

TEST_F(ExtPolicyPass, AFailingRankingEndsThePassAndKeepsEverything) {
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.eviction_candidates = [](void*, const mc_policy_entry_t* const*, size_t, int, mc_call_t* call) {
        mc_call_fail(call, nullptr, "ranking backend is down");
    };
    add("a", 100, 1);
    add("b", 100, 2);
    EXPECT_EQ(evict(wrapped(vt), 50), 0);
    EXPECT_TRUE(index_->has("a"));
    EXPECT_TRUE(index_->has("b"));
}

TEST_F(ExtPolicyPass, MalformedRankingsAreFailures) {
    add("a", 100, 1);
    std::unordered_map<std::string, CacheEntry> entries{{"a", index_->get("a").value()}};

    mc_eviction_policy_vtable_t tooMany = largestFirst();
    tooMany.eviction_candidates = [](void*, const mc_policy_entry_t* const*, size_t, int count,
                                     mc_call_t* call) {
        for (int i = 0; i <= count; ++i) mc_call_push_str(call, mc_str_t{"a", 1});
        mc_call_complete(call, MC_CALL_OK);
    };
    EXPECT_THROW(wrapped(tooMany)->getEvictionCandidates(entries, 2), ExtensionError);

    mc_eviction_policy_vtable_t pairs = largestFirst();
    pairs.eviction_candidates = [](void*, const mc_policy_entry_t* const*, size_t, int,
                                   mc_call_t* call) {
        mc_call_push_pair(call, mc_str_t{"a", 1}, mc_str_t{"b", 1});
        mc_call_complete(call, MC_CALL_OK);
    };
    EXPECT_THROW(wrapped(pairs)->getEvictionCandidates(entries, 2), ExtensionError);
}

TEST_F(ExtPolicyPass, ARankingThatNeverAnswersTimesOut) {
    static std::mutex mutex;
    static std::vector<mc_call_t*> pending;
    mc_eviction_policy_vtable_t vt = largestFirst();
    vt.flags = MC_EXT_DEFERS;
    vt.call_timeout_ms = 50;
    vt.query_descriptor = nullptr;
    vt.eviction_candidates = [](void*, const mc_policy_entry_t* const*, size_t, int, mc_call_t* call) {
        std::lock_guard<std::mutex> lock(mutex);
        pending.push_back(call);
    };
    add("a", 100, 1);
    const int64_t callsBefore = ext::liveCalls();
    EXPECT_EQ(evict(wrapped(vt), 50), 0);
    EXPECT_TRUE(index_->has("a"));

    std::lock_guard<std::mutex> lock(mutex);
    ASSERT_EQ(pending.size(), 1u);
    mc_call_complete(pending.front(), MC_CALL_OK);
    pending.clear();
    EXPECT_EQ(ext::liveCalls(), callsBefore);
}
