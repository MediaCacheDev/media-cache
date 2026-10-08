// C-ABI coverage for mc_prefetch. Deep fetch/merge semantics (idempotency,
// per-item cacheKey resolution, shared+item merge, tags union, low priority)
// are proven against a mock HTTP transport in test_strategy.cpp. The C ABI
// creates a *real* platform HTTP with no injectable mock, so these tests focus
// on what the ABI layer alone owns: null/empty safety, the struct → GetOptions
// marshalling reaching the core, and idempotency over an already-cached entry
// (a cache-first hit needs no server).
#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/mediacache.h>
#include <filesystem>
#include <vector>
#include <string>
#include <cstring>
#include <thread>
#include <chrono>

namespace fs = std::filesystem;

class PrefetchCapiTest : public ::testing::Test {
protected:
    fs::path testDir_;
    mc_cache_t cache_ = nullptr;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_prefetch_capi";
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

    // A zeroed options struct with a server-driven (non-expiring) TTL, so a
    // put()-ed entry is treated as fresh by a later cache-first prefetch.
    static mc_get_options_t freshOpts() {
        mc_get_options_t o;
        std::memset(&o, 0, sizeof(o));
        o.ttl = MC_TTL_UNSET;
        return o;
    }
};

TEST_F(PrefetchCapiTest, NullAndEmptyAreSafe) {
    mc_prefetch_item_t item;
    std::memset(&item, 0, sizeof(item));
    const char* url = "https://example.com/x.bin";
    item.url = url;

    // None of these should crash or touch the cache.
    EXPECT_NO_FATAL_FAILURE(mc_prefetch(nullptr, &item, 1, nullptr));
    EXPECT_NO_FATAL_FAILURE(mc_prefetch(cache_, nullptr, 0, nullptr));
    EXPECT_NO_FATAL_FAILURE(mc_prefetch(cache_, &item, 0, nullptr));
}

TEST_F(PrefetchCapiTest, SkipsMalformedItemsWithoutCrash) {
    // An item with a NULL url must be skipped, not dereferenced.
    mc_prefetch_item_t items[2];
    std::memset(items, 0, sizeof(items));
    items[0].url = nullptr;
    items[1].url = "";
    EXPECT_NO_FATAL_FAILURE(mc_prefetch(cache_, items, 2, nullptr));
}

TEST_F(PrefetchCapiTest, PerItemCacheKeyMarshalledAndIdempotent) {
    // Pre-populate an entry under a custom key via put() (synchronous).
    const char* url = "https://example.com/warm.bin";
    std::vector<uint8_t> data = {1, 2, 3, 4, 5};
    mc_get_options_t putOpts = freshOpts();
    putOpts.cache_key = "custom-key";

    char cacheKeyOut[256] = {0};
    ASSERT_EQ(mc_put(cache_, url, data.data(),
                     static_cast<int64_t>(data.size()), &putOpts,
                     cacheKeyOut, sizeof(cacheKeyOut)), 0);
    EXPECT_STREQ(cacheKeyOut, "custom-key");
    ASSERT_EQ(mc_has(cache_, "custom-key"), 1);

    // Prefetch the same URL with the same per-item cacheKey. The ABI must
    // marshal `options` (incl. cache_key) through to the core, which resolves
    // to the existing key and - cache-first - leaves it untouched (idempotent,
    // no server needed).
    mc_get_options_t itemOpts = freshOpts();
    itemOpts.cache_key = "custom-key";
    mc_prefetch_item_t item;
    std::memset(&item, 0, sizeof(item));
    item.url = url;
    item.options = &itemOpts;

    mc_prefetch(cache_, &item, 1, nullptr);
    std::this_thread::sleep_for(std::chrono::milliseconds(300));

    EXPECT_EQ(mc_has(cache_, "custom-key"), 1)
        << "prefetch must be idempotent over a fresh entry";
}

TEST_F(PrefetchCapiTest, SharedCacheKeyNeverCreatesCollisionEntry) {
    // A cacheKey on the shared layer must be dropped (would collide across the
    // batch). Even with unreachable URLs, no entry may appear under it.
    mc_get_options_t shared = freshOpts();
    shared.cache_key = "shared-collision-key";

    mc_prefetch_item_t items[2];
    std::memset(items, 0, sizeof(items));
    items[0].url = "https://example.com/c1.bin";
    items[1].url = "https://example.com/c2.bin";

    mc_prefetch(cache_, items, 2, &shared);
    std::this_thread::sleep_for(std::chrono::milliseconds(200));

    EXPECT_EQ(mc_has(cache_, "shared-collision-key"), 0)
        << "shared cacheKey must never be applied";
}
