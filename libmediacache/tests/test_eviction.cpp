#include <gtest/gtest.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <filesystem>
#include <thread>
#include <chrono>
#include <cmath>

namespace fs = std::filesystem;
using namespace mediacache;

class EvictionManagerTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::string indexPath_;
    std::unique_ptr<CacheIndex> index_;
    std::unique_ptr<RangeStore> store_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_eviction";
        fs::create_directories(testDir_);
        indexPath_ = (testDir_ / "index.json").string();
        index_ = std::make_unique<CacheIndex>(indexPath_);
        store_ = std::make_unique<RangeStore>(testDir_ / "data");
    }

    void TearDown() override {
        fs::remove_all(testDir_);
    }

    void addEntry(const std::string& key, int64_t cachedBytes,
                  int64_t lastAccessed, int64_t expiresAt = 0,
                  int64_t accessCount = 0, double score = 0.0,
                  int64_t createdAt = 1000) {
        CacheEntry e;
        e.key = key;
        e.url = "https://example.com/" + key;
        e.totalSize = cachedBytes;
        e.cachedBytes = cachedBytes;
        e.cachedPercent = 100.0;
        e.createdAt = createdAt;
        e.lastAccessedAt = lastAccessed;
        e.expiresAt = expiresAt;
        e.complete = true;
        e.accessCount = accessCount;
        e.score = score;
        index_->put(e);

        std::vector<uint8_t> data(static_cast<size_t>(cachedBytes), 0xAB);
        store_->writeRange(key, 0, data.data(), data.size());
    }

    static int64_t nowMs() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
    }
};

TEST_F(EvictionManagerTest, EvictExpiredEntries) {
    int64_t now = nowMs();
    addEntry("expired1", 1000, 100, now - 5000);
    addEntry("expired2", 2000, 200, now - 1000);
    addEntry("valid",    3000, 300, now + 60000);
    addEntry("noexpiry", 4000, 400, 0);

    EvictionConfig cfg;
    cfg.maxCacheSize = 100 * 1024 * 1024;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_EQ(evicted, 2);
    EXPECT_FALSE(index_->has("expired1"));
    EXPECT_FALSE(index_->has("expired2"));
    EXPECT_TRUE(index_->has("valid"));
    EXPECT_TRUE(index_->has("noexpiry"));
}

TEST_F(EvictionManagerTest, EvictLRUWhenOverBudget) {
    addEntry("oldest",  5000, 100);
    addEntry("middle",  3000, 200);
    addEntry("newest",  2000, 300);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_LE(index_->getTotalCachedSize(), 4000);
    EXPECT_FALSE(index_->has("oldest"));
}

TEST_F(EvictionManagerTest, CheckAndEvictExpiredReturnsTrue) {
    int64_t now = nowMs();
    addEntry("stale", 1000, 100, now - 1000);

    EvictionConfig cfg;
    cfg.lazyTTLCheck = true;
    EvictionManager mgr(*index_, *store_, cfg);

    EXPECT_TRUE(mgr.checkAndEvict("stale"));
    EXPECT_FALSE(index_->has("stale"));
}

TEST_F(EvictionManagerTest, CheckAndEvictValidReturnsFalse) {
    int64_t now = nowMs();
    addEntry("fresh", 1000, 100, now + 60000);

    EvictionConfig cfg;
    cfg.lazyTTLCheck = true;
    EvictionManager mgr(*index_, *store_, cfg);

    EXPECT_FALSE(mgr.checkAndEvict("fresh"));
    EXPECT_TRUE(index_->has("fresh"));
}

TEST_F(EvictionManagerTest, CheckAndEvictNoExpiryReturnsFalse) {
    addEntry("forever", 1000, 100, 0);

    EvictionConfig cfg;
    cfg.lazyTTLCheck = true;
    EvictionManager mgr(*index_, *store_, cfg);

    EXPECT_FALSE(mgr.checkAndEvict("forever"));
    EXPECT_TRUE(index_->has("forever"));
}

TEST_F(EvictionManagerTest, CheckAndEvictWithLazyDisabledReturnsFalse) {
    int64_t now = nowMs();
    addEntry("stale", 1000, 100, now - 1000);

    EvictionConfig cfg;
    cfg.lazyTTLCheck = false;
    EvictionManager mgr(*index_, *store_, cfg);

    EXPECT_FALSE(mgr.checkAndEvict("stale"));
    EXPECT_TRUE(index_->has("stale"));
}

TEST_F(EvictionManagerTest, CurrentCacheSizeReflectsIndex) {
    addEntry("a", 1000, 100);
    addEntry("b", 2000, 200);

    EvictionManager mgr(*index_, *store_);
    EXPECT_EQ(mgr.currentCacheSize(), 3000);
}

TEST_F(EvictionManagerTest, MaxCacheSizeReturnsConfigValue) {
    EvictionConfig cfg;
    cfg.maxCacheSize = 42 * 1024 * 1024;
    EvictionManager mgr(*index_, *store_, cfg);

    EXPECT_EQ(mgr.maxCacheSize(), 42 * 1024 * 1024);
}

TEST_F(EvictionManagerTest, UsagePercentCalculation) {
    EvictionConfig cfg;
    cfg.maxCacheSize = 10000;
    addEntry("half", 5000, 100);

    EvictionManager mgr(*index_, *store_, cfg);
    EXPECT_DOUBLE_EQ(mgr.usagePercent(), 50.0);
}

TEST_F(EvictionManagerTest, BackgroundCleanupStartsAndStops) {
    EvictionConfig cfg;
    cfg.maxCacheSize = 10000;
    cfg.cleanupIntervalMs = 50;
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.startBackgroundCleanup();
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    mgr.stopBackgroundCleanup();
}

TEST_F(EvictionManagerTest, BackgroundCleanupEvictsExpired) {
    int64_t now = nowMs();
    addEntry("willexpire", 1000, 100, now + 50);

    EvictionConfig cfg;
    cfg.maxCacheSize = 100 * 1024 * 1024;
    cfg.cleanupIntervalMs = 30;
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.startBackgroundCleanup();
    std::this_thread::sleep_for(std::chrono::milliseconds(150));
    mgr.stopBackgroundCleanup();

    EXPECT_FALSE(index_->has("willexpire"));
}

TEST_F(EvictionManagerTest, EvictOnEmptyIndexReturnsZero) {
    EvictionManager mgr(*index_, *store_);
    EXPECT_EQ(mgr.evict(), 0);
}

TEST_F(EvictionManagerTest, EvictCombinedExpiredAndLRU) {
    int64_t now = nowMs();
    addEntry("expired", 3000, 50, now - 1000);
    addEntry("old",     4000, 100);
    addEntry("new",     2000, 300);

    EvictionConfig cfg;
    cfg.maxCacheSize = 5000;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("expired"));
    EXPECT_LE(index_->getTotalCachedSize(), 5000);
}

// ─── LFU Policy Tests ───────────────────────────────────────

TEST_F(EvictionManagerTest, LFUEvictsLeastAccessedFirst) {
    int64_t now = nowMs();
    // "rare" has 1 access, "popular" has 100 accesses
    addEntry("rare",    5000, now, 0, /*accessCount=*/1);
    addEntry("popular", 3000, now, 0, /*accessCount=*/100);
    addEntry("medium",  2000, now, 0, /*accessCount=*/10);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LFU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("rare"));
    EXPECT_LE(index_->getTotalCachedSize(), 4000);
}

// ─── Decay Policy Tests ─────────────────────────────────────

TEST_F(EvictionManagerTest, DecayEvictsLowestScoreFirst) {
    int64_t now = nowMs();
    addEntry("low",  5000, now, 0, /*accessCount=*/1, /*score=*/0.5);
    addEntry("high", 3000, now, 0, /*accessCount=*/10, /*score=*/50.0);
    addEntry("mid",  2000, now, 0, /*accessCount=*/5, /*score=*/5.0);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::Decay);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("low"));
    EXPECT_LE(index_->getTotalCachedSize(), 4000);
}

TEST_F(EvictionManagerTest, DecayPenalizesOldLastAccess) {
    int64_t now = nowMs();
    addEntry("stale",  5000, now - 604800000, 0, /*accessCount=*/10, /*score=*/5.0);
    addEntry("fresh",  3000, now,             0, /*accessCount=*/10, /*score=*/5.0);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::Decay);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("stale"));
    EXPECT_TRUE(index_->has("fresh"));
}

TEST_F(EvictionManagerTest, DecayDefaultIsUsedWhenPolicyNotSet) {
    int64_t now = nowMs();
    addEntry("a", 5000, now, 0, 1, 0.5);
    addEntry("b", 3000, now, 0, 10, 50.0);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    // policy defaults to Decay
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.evict();
    EXPECT_FALSE(index_->has("a"));
    EXPECT_TRUE(index_->has("b"));
}

TEST_F(EvictionManagerTest, TouchWithDecayUpdatesScoreAndAccessCount) {
    int64_t now = nowMs();
    addEntry("item", 1000, now - 1000, 0, 0, 0.0);

    double lambda = std::log(2.0) / 604800000.0;
    index_->touchWithDecay("item", lambda);

    auto entry = index_->get("item");
    ASSERT_TRUE(entry.has_value());
    EXPECT_GT(entry->score, 0.0);
    EXPECT_EQ(entry->accessCount, 1);
    EXPECT_GE(entry->lastAccessedAt, now);
}

TEST_F(EvictionManagerTest, LRUPolicyStillWorks) {
    addEntry("oldest",  5000, 100);
    addEntry("middle",  3000, 200);
    addEntry("newest",  2000, 300);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("oldest"));
    EXPECT_LE(index_->getTotalCachedSize(), 4000);
}

// ─── Custom Policy Tests ─────────────────────────────────────

namespace {
class FIFOEvictionPolicy : public IEvictionPolicy {
public:
    std::string type() const override { return "fifo"; }

    void onAccess(CacheEntry& entry, int64_t now) override {
        entry.accessCount++;
        entry.lastAccessedAt = now;
    }

    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>& entries,
        int count) override
    {
        std::vector<const CacheEntry*> sorted;
        sorted.reserve(entries.size());
        for (auto& [k, e] : entries) sorted.push_back(&e);

        std::sort(sorted.begin(), sorted.end(),
                  [](const CacheEntry* a, const CacheEntry* b) {
                      return a->createdAt < b->createdAt;
                  });

        std::vector<std::string> result;
        int n = std::min(count, static_cast<int>(sorted.size()));
        for (int i = 0; i < n; ++i) result.push_back(sorted[i]->key);
        return result;
    }
};
} // namespace

TEST_F(EvictionManagerTest, CustomFIFOPolicyEvictsOldestCreated) {
    addEntry("first",  5000, 300, 0, 0, 0.0, /*createdAt=*/100);
    addEntry("second", 3000, 100, 0, 0, 0.0, /*createdAt=*/200);
    addEntry("third",  2000, 200, 0, 0, 0.0, /*createdAt=*/300);

    EvictionConfig cfg;
    cfg.maxCacheSize = 4000;
    cfg.policy = std::make_shared<FIFOEvictionPolicy>();
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("first"));
    EXPECT_LE(index_->getTotalCachedSize(), 4000);
}

TEST_F(EvictionManagerTest, CustomPolicyTypeStringIsUsed) {
    auto policy = std::make_shared<FIFOEvictionPolicy>();
    EXPECT_EQ(policy->type(), "fifo");
}

TEST_F(EvictionManagerTest, CustomPolicyOnAccessUpdatesEntry) {
    addEntry("item", 1000, 1000, 0, 0, 0.0);

    EvictionConfig cfg;
    cfg.maxCacheSize = 100 * 1024 * 1024;
    auto policy = std::make_shared<FIFOEvictionPolicy>();
    cfg.policy = policy;
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.touch("item");
    auto entry = index_->get("item");
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->accessCount, 1);
    EXPECT_GE(entry->lastAccessedAt, 1000);
}

TEST_F(EvictionManagerTest, ExpiredAlwaysRemovedRegardlessOfPolicy) {
    int64_t now = nowMs();
    // Use LFU policy, but expired entries should still be removed
    addEntry("expired1", 1000, 100, now - 5000, /*accessCount=*/999, /*score=*/999.0);
    addEntry("valid",    3000, 300, now + 60000);

    EvictionConfig cfg;
    cfg.maxCacheSize = 100 * 1024 * 1024;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LFU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_EQ(evicted, 1);
    EXPECT_FALSE(index_->has("expired1"));
    EXPECT_TRUE(index_->has("valid"));
}
