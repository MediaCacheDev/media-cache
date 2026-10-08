// Phase 2 (event-emission plan §4): the widened, struct-based C ABI event
// surface - `mc_on_event` / `mc_on_event_for_cache_key` deliver the full `mc_event_t`
// payload, `mc_remove_event` detaches, and per-cache listeners are dropped on
// `mc_destroy` (no use-after-free).

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/mediacache.h>
#include <atomic>
#include <cstring>
#include <filesystem>
#include <numeric>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace {

// EventType numeric taxonomy (mirrors mediacache/event_emitter.h).
constexpr int kCacheStored = 8;
constexpr int kCacheProgress = 17;

// ProgressKind taxonomy for mc_set_progress_cadence (mirrors the C ABI doc).
constexpr int kKindDownload = 0;
constexpr int kKindCache = 1;

struct Capture {
    std::atomic<int> count{0};
    int lastType = -1;
    std::string lastKey;
    int64_t lastSize = 0;
    int64_t lastBytesReceived = 0;
    int64_t lastTotalBytes = 0;
    std::string lastReason;
};

void onEvent(const mc_event_t* ev, void* user) {
    auto* c = static_cast<Capture*>(user);
    c->count++;
    c->lastType = ev->event_type;
    c->lastKey = ev->cache_key ? ev->cache_key : "";
    c->lastSize = ev->size_bytes;
    c->lastBytesReceived = ev->bytes_received;
    c->lastTotalBytes = ev->total_bytes;
    c->lastReason = ev->reason ? ev->reason : "";
}

// Owned-delivery callback: mirrors the async consumer contract - copy out the
// fields, then release the heap-owned event via mc_event_free. `mc_on_event`'s
// borrowed struct must NOT be freed; only the owned variant's may (and must).
void onEventOwned(const mc_event_t* ev, void* user) {
    auto* c = static_cast<Capture*>(user);
    c->count++;
    c->lastType = ev->event_type;
    c->lastKey = ev->cache_key ? ev->cache_key : "";
    c->lastSize = ev->size_bytes;
    c->lastBytesReceived = ev->bytes_received;
    c->lastTotalBytes = ev->total_bytes;
    c->lastReason = ev->reason ? ev->reason : "";
    mc_event_free(const_cast<mc_event_t*>(ev));
}

class CapiEventsTest : public ::testing::Test {
protected:
    fs::path testDir_;
    mc_cache_t cache_ = nullptr;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_capi_events";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        mc_config_t cfg;
        std::memset(&cfg, 0, sizeof(cfg));
        std::string base = testDir_.string();
        cfg.base_path = base.c_str();
        cfg.ttl = MC_TTL_UNSET;
        cache_ = mc_create(&cfg);
        ASSERT_NE(cache_, nullptr);
    }
    void TearDown() override {
        if (cache_) mc_destroy(cache_);
        fs::remove_all(testDir_);
    }

    static std::vector<uint8_t> makeData(size_t n, uint8_t start = 0) {
        std::vector<uint8_t> v(n);
        std::iota(v.begin(), v.end(), start);
        return v;
    }
};

// mc_put emits CacheStored with the full struct payload.
TEST_F(CapiEventsTest, OnEventDeliversFullStructOnPut) {
    Capture cap;
    int id = mc_on_event(cache_, kCacheStored, onEvent, &cap);
    ASSERT_GT(id, 0);

    auto data = makeData(256, 3);
    char cacheKeyOut[256];
    ASSERT_EQ(mc_put(cache_, "https://ex.com/a.bin", data.data(),
                     static_cast<int64_t>(data.size()), nullptr, cacheKeyOut, sizeof(cacheKeyOut)),
              0);

    EXPECT_GE(cap.count.load(), 1);
    EXPECT_EQ(cap.lastType, kCacheStored);
    EXPECT_EQ(cap.lastKey, "https://ex.com/a.bin");
    EXPECT_EQ(cap.lastSize, 256);

    mc_remove_event(cache_, id);
}

// mc_remove_event detaches - no further deliveries.
TEST_F(CapiEventsTest, RemoveEventStopsDelivery) {
    Capture cap;
    int id = mc_on_event(cache_, kCacheStored, onEvent, &cap);
    ASSERT_GT(id, 0);
    mc_remove_event(cache_, id);

    auto data = makeData(64, 1);
    char cacheKeyOut[256];
    mc_put(cache_, "https://ex.com/b.bin", data.data(), data.size(), nullptr,
           cacheKeyOut, sizeof(cacheKeyOut));

    EXPECT_EQ(cap.count.load(), 0);
}

// Per-key subscription only fires for the matching key, and CacheProgress
// carries cachedBytes/totalBytes as composite coverage grows.
TEST_F(CapiEventsTest, OnEventForKeyScopesToKeyAndCarriesProgress) {
    Capture cap;
    int id = mc_on_event_for_cache_key(cache_, kCacheProgress, "vid", onEvent, &cap);
    ASSERT_GT(id, 0);

    // Writing composite members grows parent coverage → CacheProgress("vid").
    auto a = makeData(1000, 1);
    auto b = makeData(1000, 2);
    mc_composite_write_member(cache_, "vid", "s0", a.data(), a.size(), MC_TTL_UNSET);
    mc_composite_write_member(cache_, "vid", "s1", b.data(), b.size(), MC_TTL_UNSET);
    // A different parent must not reach the "vid" per-key listener.
    mc_composite_write_member(cache_, "other", "s0", a.data(), a.size(), MC_TTL_UNSET);

    EXPECT_GE(cap.count.load(), 1);
    EXPECT_EQ(cap.lastType, kCacheProgress);
    EXPECT_EQ(cap.lastKey, "vid");
    EXPECT_GT(cap.lastBytesReceived, 0);

    mc_remove_event(cache_, id);
}

// mc_set_progress_cadence retunes the CacheProgress producer per key: a fine
// (per-write) override emits on every coverage growth, while a coarse override
// on a sibling key collapses the same burst - proving the C ABI routes to the
// right kind + key and the core honours it (design §10).
TEST_F(CapiEventsTest, ProgressCadenceCabiRetunesCacheProgressPerKey) {
    Capture fine, coarse;
    int idF = mc_on_event_for_cache_key(cache_, kCacheProgress, "fineK", onEvent, &fine);
    int idC = mc_on_event_for_cache_key(cache_, kCacheProgress, "coarseK", onEvent, &coarse);
    ASSERT_GT(idF, 0);
    ASSERT_GT(idC, 0);

    mc_set_progress_cadence(cache_, kKindCache, "fineK", 0, 0);        // per write
    mc_set_progress_cadence(cache_, kKindCache, "coarseK", 100000, 0); // collapse burst

    for (int i = 0; i < 4; ++i) {
        auto d = makeData(1000, static_cast<uint8_t>(i + 1));
        std::string member = "s" + std::to_string(i);
        mc_composite_write_member(cache_, "fineK", member.c_str(), d.data(), d.size(), MC_TTL_UNSET);
        mc_composite_write_member(cache_, "coarseK", member.c_str(), d.data(), d.size(), MC_TTL_UNSET);
    }

    EXPECT_GT(fine.count.load(), coarse.count.load());
    EXPECT_GE(fine.count.load(), 4);

    // Clearing relaxes the override; a NULL/bad cache and the download kind are
    // safe no-ops (no download in flight here).
    mc_clear_progress_cadence(cache_, kKindCache, "fineK");
    mc_set_progress_cadence(nullptr, kKindCache, "x", 0, 0);
    mc_set_progress_cadence(cache_, kKindDownload, "x", 50, 0);

    mc_remove_event(cache_, idF);
    mc_remove_event(cache_, idC);
}

// mc_on_event_owned hands the callback a heap-owned, deep-copied event (struct
// + strings) that outlives the emit; the callback frees it with mc_event_free.
// Run under ASAN this asserts there's no leak and no use-after-free.
TEST_F(CapiEventsTest, OnEventOwnedDeliversHeapCopyForAsyncConsumers) {
    Capture cap;
    int id = mc_on_event_owned(cache_, kCacheStored, onEventOwned, &cap);
    ASSERT_GT(id, 0);

    auto data = makeData(128, 7);
    char cacheKeyOut[256];
    ASSERT_EQ(mc_put(cache_, "https://ex.com/owned.bin", data.data(),
                     static_cast<int64_t>(data.size()), nullptr, cacheKeyOut, sizeof(cacheKeyOut)),
              0);

    EXPECT_GE(cap.count.load(), 1);
    EXPECT_EQ(cap.lastType, kCacheStored);
    EXPECT_EQ(cap.lastKey, "https://ex.com/owned.bin");
    EXPECT_EQ(cap.lastSize, 128);

    mc_remove_event(cache_, id);
}

// mc_event_free is NULL-safe.
TEST_F(CapiEventsTest, EventFreeNullIsSafe) {
    mc_event_free(nullptr);
    SUCCEED();
}

// A late mc_remove_event after mc_destroy must not crash (per-cache registry
// erased on destroy - the id no longer resolves against freed state).
TEST_F(CapiEventsTest, RemoveAfterDestroyIsSafe) {
    Capture cap;
    int id = mc_on_event(cache_, kCacheStored, onEvent, &cap);
    ASSERT_GT(id, 0);

    mc_destroy(cache_);
    cache_ = nullptr;

    // No-op, must not touch freed emitter state.
    mc_remove_event(reinterpret_cast<mc_cache_t>(0x1), id);
    SUCCEED();
}

// mc_get_fetch_ahead_ms exposes the cache-level fetch-ahead default so platform
// players (iOS preferredForwardBufferDuration, Android MediaCacheDataSource window)
// can inherit it when a per-session override isn't supplied. Built-in = 10s.
TEST(CapiFetchAheadTest, DefaultIsTenSeconds) {
    fs::path dir = fs::temp_directory_path() / "mc_capi_fetch_ahead_default";
    fs::remove_all(dir);
    fs::create_directories(dir);
    mc_config_t cfg;
    std::memset(&cfg, 0, sizeof(cfg));
    std::string base = dir.string();
    cfg.base_path = base.c_str();
    cfg.ttl = MC_TTL_UNSET;
    mc_cache_t cache = mc_create(&cfg);
    ASSERT_NE(cache, nullptr);
    EXPECT_EQ(mc_get_fetch_ahead_ms(cache), 10000);
    mc_destroy(cache);
    fs::remove_all(dir);
}

// A configured cache-level fetch_ahead_seconds is surfaced (seconds → ms).
TEST(CapiFetchAheadTest, ReflectsConfiguredValue) {
    fs::path dir = fs::temp_directory_path() / "mc_capi_fetch_ahead_configured";
    fs::remove_all(dir);
    fs::create_directories(dir);
    mc_config_t cfg;
    std::memset(&cfg, 0, sizeof(cfg));
    std::string base = dir.string();
    cfg.base_path = base.c_str();
    cfg.ttl = MC_TTL_UNSET;
    cfg.fetch_ahead_seconds = 25;
    mc_cache_t cache = mc_create(&cfg);
    ASSERT_NE(cache, nullptr);
    EXPECT_EQ(mc_get_fetch_ahead_ms(cache), 25000);
    mc_destroy(cache);
    fs::remove_all(dir);
}

}  // namespace
