// Storage-pressure eviction (storage-pressure design §2):
//
// - Opt-in: disabled config is a no-op regardless of free bytes.
// - Threshold gate: above thresholdBytes nothing happens (and hysteresis
//   resets); `signalled = true` (OS broadcast) bypasses the gate.
// - Deficit math: evicts min(targetFreeBytes - free, aggressiveness cap),
//   never below minBudgetBytes, TTL-expired first, policy order after.
// - Pinned entries survive even Aggressive rounds.
// - Cooldown: at most one eviction round per cooldownMs.
// - config_json parsing + indexCoherence.shared gating at the MediaCache
//   config layer.
#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/eviction_manager.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/config_json.h>
#include <mediacache/media_cache.h>
#include <filesystem>
#include <string>
#include <chrono>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {
constexpr int64_t KB = 1024;
constexpr int64_t GB = 1024LL * 1024 * 1024;
}  // namespace

class StoragePressureTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<CacheIndex> index_;
    std::unique_ptr<RangeStore> store_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_storage_pressure";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        index_ = std::make_unique<CacheIndex>((testDir_ / "index.json").string());
        store_ = std::make_unique<RangeStore>(testDir_ / "data");
    }

    void TearDown() override { fs::remove_all(testDir_); }

    void addEntry(const std::string& cacheKey, int64_t bytes, int64_t lastAccessed,
                  bool pinned = false, int64_t expiresAt = 0) {
        CacheEntry e;
        e.cacheKey = cacheKey;
        e.url = "https://example.com/" + cacheKey;
        e.totalSize = bytes;
        e.cachedBytes = bytes;
        e.createdAt = 1000;
        e.lastAccessedAt = lastAccessed;
        e.expiresAt = expiresAt;
        e.complete = true;
        e.pinned = pinned;
        index_->put(e);
        std::vector<uint8_t> data(static_cast<size_t>(bytes), 0xAB);
        store_->writeRange(cacheKey, 0, data.data(), data.size());
    }

    EvictionManager makeManager(StoragePressureConfig sp,
                                int64_t maxSizeBytes = 100 * KB) {
        EvictionConfig cfg;
        cfg.maxSizeBytes = maxSizeBytes;
        cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
        cfg.storagePressure = sp;
        return EvictionManager(*index_, *store_, cfg);
    }

    static int64_t nowMs() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
    }
};

// ── Opt-in gate ─────────────────────────────────────────────────────────

TEST_F(StoragePressureTest, DisabledIsNoOpEvenAtZeroFree) {
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    StoragePressureConfig sp;  // enabled = false (default)
    auto em = makeManager(sp);

    EXPECT_EQ(em.checkStoragePressure(0), 0);
    EXPECT_EQ(em.checkStoragePressure(0, /*signalled=*/true), 0);
    EXPECT_EQ(index_->getTotalCachedSize(), 20 * KB);
}

// ── Threshold gate + signalled bypass ───────────────────────────────────

TEST_F(StoragePressureTest, AboveThresholdIsNoOp) {
    addEntry("a", 10 * KB, 100);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    auto em = makeManager(sp);

    EXPECT_EQ(em.checkStoragePressure(2 * GB), 0);
    EXPECT_EQ(index_->getTotalCachedSize(), 10 * KB);
}

TEST_F(StoragePressureTest, SignalledBypassesThresholdGate) {
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    StoragePressureConfig sp;
    sp.enabled = true;
    // Developer configured a LOWER threshold than the OS trigger level: an
    // OS-signalled check must still act even though free > thresholdBytes.
    sp.thresholdBytes = 100 * KB;
    sp.targetFreeBytes = 600 * KB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    EXPECT_EQ(em.checkStoragePressure(500 * KB), 0);  // gated: above threshold
    int64_t evicted = em.checkStoragePressure(500 * KB, /*signalled=*/true);
    EXPECT_GT(evicted, 0);  // OS signal is authoritative
}

// ── Deficit math, aggressiveness caps, minBudget floor ──────────────────

TEST_F(StoragePressureTest, EvictsLeastRecentlyUsedFirstUnderLru) {
    addEntry("cold", 10 * KB, 100);   // oldest access → first victim
    addEntry("warm", 10 * KB, 5000);
    addEntry("hot", 10 * KB, 9000);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    // Deficit is tiny: free 1GB-1KB, target 1GB+9KB → needToFree 10KB = one entry.
    sp.targetFreeBytes = 1 * GB + 9 * KB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    int64_t evicted = em.checkStoragePressure(1 * GB - 1 * KB);
    EXPECT_EQ(evicted, 10 * KB);
    EXPECT_FALSE(index_->has("cold"));
    EXPECT_TRUE(index_->has("warm"));
    EXPECT_TRUE(index_->has("hot"));
}

TEST_F(StoragePressureTest, GentleCapsRoundAtQuarterOfCache) {
    for (int i = 0; i < 10; i++) addEntry("e" + std::to_string(i), 10 * KB, 100 + i);
    ASSERT_EQ(index_->getTotalCachedSize(), 100 * KB);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 10 * GB;  // huge deficit - the cap must bind
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Gentle;
    auto em = makeManager(sp);

    int64_t evicted = em.checkStoragePressure(100 * KB);
    // Entries are indivisible: the round stops at-or-below the 25% target, so
    // it may overshoot the cap by strictly less than one entry (10 KB here).
    EXPECT_LE(evicted, 25 * KB + 10 * KB);
    EXPECT_GT(evicted, 0);
    EXPECT_GE(index_->getTotalCachedSize(), 65 * KB);
    EXPECT_LT(index_->getTotalCachedSize(), 80 * KB);  // the cap did bind
}

TEST_F(StoragePressureTest, ModerateCapsRoundAtHalfOfCache) {
    for (int i = 0; i < 10; i++) addEntry("e" + std::to_string(i), 10 * KB, 100 + i);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 10 * GB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Moderate;
    auto em = makeManager(sp);

    int64_t evicted = em.checkStoragePressure(100 * KB);
    EXPECT_LE(evicted, 50 * KB);
    EXPECT_GT(evicted, 25 * KB);  // more than gentle would allow
    EXPECT_GE(index_->getTotalCachedSize(), 50 * KB);
}

TEST_F(StoragePressureTest, AggressiveEmptiesDownToMinBudget) {
    for (int i = 0; i < 10; i++) addEntry("e" + std::to_string(i), 10 * KB, 100 + i);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 10 * GB;
    sp.minBudgetBytes = 30 * KB;   // floor protects the last 3 entries
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    em.checkStoragePressure(100 * KB);
    EXPECT_GE(index_->getTotalCachedSize(), 30 * KB);
    EXPECT_LE(index_->getTotalCachedSize(), 40 * KB);  // one candidate batch granularity
}

TEST_F(StoragePressureTest, PinnedSurvivesAggressiveRound) {
    addEntry("pinned", 10 * KB, 100, /*pinned=*/true);  // oldest AND pinned
    addEntry("plain", 10 * KB, 5000);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 10 * GB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    em.checkStoragePressure(0);
    EXPECT_TRUE(index_->has("pinned"));
    EXPECT_FALSE(index_->has("plain"));
}

TEST_F(StoragePressureTest, TtlExpiredRemovedFirst) {
    int64_t now = nowMs();
    addEntry("expired", 10 * KB, 9000, false, /*expiresAt=*/now - 1000);
    addEntry("fresh", 10 * KB, 100);  // colder than "expired" but not expired
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    // Deficit only needs ~10KB: the expired entry should cover it in phase 1.
    sp.targetFreeBytes = 1 * GB + 9 * KB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    em.checkStoragePressure(1 * GB - 1 * KB);
    EXPECT_FALSE(index_->has("expired"));
    EXPECT_TRUE(index_->has("fresh"));
}

// ── Self-measure convention (deviceFreeBytes < 0 → ask the provider) ─────

TEST_F(StoragePressureTest, NegativeFreeBytesDelegatesToProvider) {
    addEntry("a", 10 * KB, 100);
    addEntry("b", 10 * KB, 200);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 1 * GB + 9 * KB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    // No provider installed: nothing to measure with, so no-op.
    EXPECT_EQ(em.checkStoragePressure(-1), 0);

    em.setDeviceFreeBytesProvider([]() { return 1 * GB - 1 * KB; });
    EXPECT_GT(em.checkStoragePressure(-1), 0);
    EXPECT_FALSE(index_->has("a"));  // LRU-coldest went first
}

TEST_F(StoragePressureTest, AProviderThatCannotTellIsNoPressure) {
    addEntry("a", 10 * KB, 100);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 2 * GB;
    sp.minBudgetBytes = 0;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    em.setDeviceFreeBytesProvider([]() -> int64_t { return -1; });
    EXPECT_EQ(em.checkStoragePressure(-1), 0);
    EXPECT_EQ(em.checkStoragePressure(-1, /*signalled=*/true), 0);
    EXPECT_TRUE(index_->has("a"));
}

// ── Cooldown / hysteresis ────────────────────────────────────────────────

TEST_F(StoragePressureTest, CooldownSuppressesImmediateSecondRound) {
    for (int i = 0; i < 4; i++) addEntry("e" + std::to_string(i), 10 * KB, 100 + i);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 1 * GB + 9 * KB;  // ~one entry per round
    sp.minBudgetBytes = 0;
    sp.cooldownMs = 60'000;
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    EXPECT_GT(em.checkStoragePressure(1 * GB - 1 * KB), 0);
    // Same distress signal a moment later: cooldown eats it.
    EXPECT_EQ(em.checkStoragePressure(1 * GB - 1 * KB), 0);
    EXPECT_EQ(em.checkStoragePressure(1 * GB - 1 * KB, /*signalled=*/true), 0);
}

TEST_F(StoragePressureTest, CooldownExpiryAllowsNextRound) {
    for (int i = 0; i < 4; i++) addEntry("e" + std::to_string(i), 10 * KB, 100 + i);
    StoragePressureConfig sp;
    sp.enabled = true;
    sp.thresholdBytes = 1 * GB;
    sp.targetFreeBytes = 1 * GB + 9 * KB;
    sp.minBudgetBytes = 0;
    sp.cooldownMs = 50;  // short for the test
    sp.aggressiveness = StoragePressureAggressiveness::Aggressive;
    auto em = makeManager(sp);

    EXPECT_GT(em.checkStoragePressure(1 * GB - 1 * KB), 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(80));
    EXPECT_GT(em.checkStoragePressure(1 * GB - 1 * KB), 0);
}

// ── Config plumbing ──────────────────────────────────────────────────────

TEST(StoragePressureConfigJson, ParsesObjectShape) {
    MediaCacheConfig cfg;
    std::string err;
    bool ok = parseMediaCacheConfigJson(R"({
        "storagePressure": {
            "enabled": true,
            "thresholdBytes": 536870912,
            "targetFreeBytes": 1073741824,
            "minBudgetBytes": 0,
            "aggressiveness": "aggressive",
            "cooldownMs": 5000
        }
    })", cfg, &err);
    ASSERT_TRUE(ok) << err;
    EXPECT_TRUE(cfg.storagePressure.enabled);
    EXPECT_EQ(cfg.storagePressure.thresholdBytes, 536870912);
    EXPECT_EQ(cfg.storagePressure.targetFreeBytes, 1073741824);
    EXPECT_EQ(cfg.storagePressure.minBudgetBytes, 0);
    EXPECT_EQ(cfg.storagePressure.aggressiveness,
              StoragePressureAggressiveness::Aggressive);
    EXPECT_EQ(cfg.storagePressure.cooldownMs, 5000);
}

TEST(StoragePressureConfigJson, DefaultsWhenAbsent) {
    MediaCacheConfig cfg;
    std::string err;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"maxSizeBytes": 1000})", cfg, &err));
    EXPECT_FALSE(cfg.storagePressure.enabled);
    EXPECT_EQ(cfg.storagePressure.thresholdBytes, 1 * GB);
    EXPECT_EQ(cfg.storagePressure.targetFreeBytes, 2 * GB);
    EXPECT_EQ(cfg.storagePressure.minBudgetBytes, 10 * 1024 * 1024);
    EXPECT_EQ(cfg.storagePressure.aggressiveness,
              StoragePressureAggressiveness::Moderate);
}

// ── End-to-end through MediaCache (incl. shared-index gating) ────────────

TEST(StoragePressureMediaCache, PushCheckEvictsAndPersistsIndex) {
    fs::path dir = fs::temp_directory_path() / "mediacache_test_sp_mc";
    fs::remove_all(dir);

    {
        MediaCacheConfig cfg;
        cfg.basePath = dir.string();
        cfg.maxSizeBytes = 100 * KB;
        cfg.storagePressure.enabled = true;
        cfg.storagePressure.thresholdBytes = 1 * GB;
        cfg.storagePressure.targetFreeBytes = 10 * GB;
        cfg.storagePressure.minBudgetBytes = 0;
        cfg.storagePressure.aggressiveness = StoragePressureAggressiveness::Aggressive;
        MediaCache cache(cfg);

        std::vector<uint8_t> data(10 * KB, 0x42);
        cache.put("https://example.com/sp-a", data.data(), data.size(), {});
        cache.put("https://example.com/sp-b", data.data(), data.size(), {});
        ASSERT_TRUE(cache.has("https://example.com/sp-a"));

        int64_t evicted = cache.checkStoragePressure(0);
        EXPECT_GT(evicted, 0);
        EXPECT_FALSE(cache.has("https://example.com/sp-a"));
        EXPECT_FALSE(cache.has("https://example.com/sp-b"));
    }

    // The pressure round persists the index immediately - a fresh instance
    // must see the trimmed truth, not phantom entries.
    {
        MediaCacheConfig cfg;
        cfg.basePath = dir.string();
        MediaCache reopened(cfg);
        EXPECT_FALSE(reopened.has("https://example.com/sp-a"));
        EXPECT_FALSE(reopened.has("https://example.com/sp-b"));
    }
    fs::remove_all(dir);
}

TEST(StoragePressureMediaCache, SharedIndexRealmDisablesPressureEviction) {
    fs::path dir = fs::temp_directory_path() / "mediacache_test_sp_shared";
    fs::remove_all(dir);

    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.storagePressure.enabled = true;
    cfg.storagePressure.thresholdBytes = 1 * GB;
    cfg.storagePressure.targetFreeBytes = 10 * GB;
    cfg.storagePressure.minBudgetBytes = 0;
    cfg.storagePressure.aggressiveness = StoragePressureAggressiveness::Aggressive;
    cfg.indexCoherence.shared = true;  // secondary realm - eviction owner elsewhere
    MediaCache cache(cfg);

    std::vector<uint8_t> data(10 * KB, 0x42);
    cache.put("https://example.com/sp-shared", data.data(), data.size(), {});

    EXPECT_EQ(cache.checkStoragePressure(0, /*signalled=*/true), 0);
    EXPECT_TRUE(cache.has("https://example.com/sp-shared"));
    fs::remove_all(dir);
}
