#include <gtest/gtest.h>
#include <algorithm>
#include <cstdint>
#include <mediacache/eviction_manager.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <filesystem>
#include <string>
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

    void addEntry(const std::string& cacheKey, int64_t cachedBytes,
                  int64_t lastAccessed, int64_t expiresAt = 0,
                  int64_t accessCount = 0, double score = 0.0,
                  int64_t createdAt = 1000) {
        CacheEntry e;
        e.cacheKey = cacheKey;
        e.url = "https://example.com/" + cacheKey;
        e.totalSize = cachedBytes;
        e.cachedBytes = cachedBytes;
        e.createdAt = createdAt;
        e.lastAccessedAt = lastAccessed;
        e.expiresAt = expiresAt;
        e.complete = true;
        e.accessCount = accessCount;
        e.score = score;
        index_->put(e);

        std::vector<uint8_t> data(static_cast<size_t>(cachedBytes), 0xAB);
        store_->writeRange(cacheKey, 0, data.data(), data.size());
    }

    void addParentEntry(const std::string& cacheKey,
                        int64_t totalSize,
                        int64_t cachedBytes = 0,
                        int64_t lastAccessedAt = 1000,
                        const std::string& evictionGranularity = "chunk",
                        const std::string& chunkType = "progressive",
                        bool pinned = false,
                        int64_t createdAt = 1000) {
        CacheEntry parent;
        parent.cacheKey = cacheKey;
        parent.url = "https://example.com/" + cacheKey;
        parent.totalSize = totalSize;
        parent.cachedBytes = cachedBytes;
        parent.createdAt = createdAt;
        parent.lastAccessedAt = lastAccessedAt;
        parent.evictionGranularity = evictionGranularity;
        parent.chunkType = chunkType;
        parent.pinned = pinned;
        index_->put(parent);
    }

    void addChunkEntry(const std::string& parentCacheKey,
                       int chunkIndex,
                       int64_t cachedBytes,
                       int64_t lastAccessedAt = 1000,
                       int64_t chunkStart = 0,
                       int64_t chunkEnd = 0,
                       int64_t accessCount = 0,
                       bool complete = false,
                       double score = 0.0,
                       int64_t createdAt = 1000) {
        CacheEntry chunk;
        chunk.cacheKey = parentCacheKey + "#chunk:" + std::to_string(chunkIndex);
        chunk.url = "https://example.com/" + parentCacheKey;
        chunk.parentCacheKey = parentCacheKey;
        chunk.chunkIndex = chunkIndex;
        chunk.chunkStart = chunkStart;
        chunk.chunkEnd = chunkEnd;
        chunk.cachedBytes = cachedBytes;
        chunk.totalSize = cachedBytes;
        chunk.createdAt = createdAt;
        chunk.lastAccessedAt = lastAccessedAt;
        chunk.accessCount = accessCount;
        chunk.complete = complete;
        chunk.score = score;
        chunk.filename = parentCacheKey;
        index_->put(chunk);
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
    cfg.maxSizeBytes = 100 * 1024 * 1024;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_EQ(evicted, 2);
    EXPECT_FALSE(index_->has("expired1"));
    EXPECT_FALSE(index_->has("expired2"));
    EXPECT_TRUE(index_->has("valid"));
    EXPECT_TRUE(index_->has("noexpiry"));
}

// enforceSizeLimit() is the size-only eviction path used by MediaCache::get()
// and MediaCache::put(). It must NOT reap expired entries - that would break
// the SWR 3-state model's unlimited-window backward-compat case, where an
// expired entry with no `stale-while-revalidate` directive has to stay in the
// index so a subsequent SWR request can serve it stale + background revalidate.
TEST_F(EvictionManagerTest, EnforceSizeLimitPreservesExpiredEntries) {
    int64_t now = nowMs();
    addEntry("expired-no-swr",  1000, 100, now - 5000);  // expired, no etag, no SWR window
    addEntry("expired-in-swr",  2000, 200, now - 1000);  // also expired, no revalidation tokens
    addEntry("fresh",           3000, 300, now + 60000);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 100 * 1024 * 1024; // well above current 6KB total
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.enforceSizeLimit();
    EXPECT_EQ(evicted, 0);
    // All entries (including expired ones) must still be present - the SWR
    // strategy engine is the sole authority for deciding whether an expired
    // entry should be served stale or re-fetched. Inline post-get eviction
    // must not make that decision for it.
    EXPECT_TRUE(index_->has("expired-no-swr"));
    EXPECT_TRUE(index_->has("expired-in-swr"));
    EXPECT_TRUE(index_->has("fresh"));
}

TEST_F(EvictionManagerTest, EnforceSizeLimitEvictsWhenOverBudget) {
    int64_t now = nowMs();
    // 3 × 100KB entries = 300KB. Budget is 200KB → one must be evicted.
    addEntry("oldest",   100 * 1024, 1000, now + 60000);
    addEntry("middle",   100 * 1024, 2000, now + 60000);
    addEntry("newest",   100 * 1024, 3000, now + 60000);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 200 * 1024;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.enforceSizeLimit();
    EXPECT_GE(evicted, 1);
    EXPECT_FALSE(index_->has("oldest")); // LRU (default policy) evicts least recently accessed
    EXPECT_TRUE(index_->has("newest"));
}

TEST_F(EvictionManagerTest, EvictLRUWhenOverBudget) {
    addEntry("oldest",  5000, 100);
    addEntry("middle",  3000, 200);
    addEntry("newest",  2000, 300);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 4000;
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
    cfg.maxSizeBytes = 42 * 1024 * 1024;
    EvictionManager mgr(*index_, *store_, cfg);

    EXPECT_EQ(mgr.maxSizeBytes(), 42 * 1024 * 1024);
}

TEST_F(EvictionManagerTest, UsagePercentCalculation) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    addEntry("half", 5000, 100);

    EvictionManager mgr(*index_, *store_, cfg);
    EXPECT_DOUBLE_EQ(mgr.usagePercent(), 50.0);
}

TEST_F(EvictionManagerTest, BackgroundCleanupStartsAndStops) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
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
    cfg.maxSizeBytes = 100 * 1024 * 1024;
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
    cfg.maxSizeBytes = 5000;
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
    cfg.maxSizeBytes = 4000;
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
    cfg.maxSizeBytes = 4000;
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
    cfg.maxSizeBytes = 4000;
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
    cfg.maxSizeBytes = 4000;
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
    cfg.maxSizeBytes = 4000;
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
        for (int i = 0; i < n; ++i) result.push_back(sorted[i]->cacheKey);
        return result;
    }
};
} // namespace

TEST_F(EvictionManagerTest, CustomFIFOPolicyEvictsOldestCreated) {
    addEntry("first",  5000, 300, 0, 0, 0.0, /*createdAt=*/100);
    addEntry("second", 3000, 100, 0, 0, 0.0, /*createdAt=*/200);
    addEntry("third",  2000, 200, 0, 0, 0.0, /*createdAt=*/300);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 4000;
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
    cfg.maxSizeBytes = 100 * 1024 * 1024;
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
    cfg.maxSizeBytes = 100 * 1024 * 1024;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LFU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_EQ(evicted, 1);
    EXPECT_FALSE(index_->has("expired1"));
    EXPECT_TRUE(index_->has("valid"));
}

// ─── Proactive Sweep Tests ──────────────────────────────────

TEST_F(EvictionManagerTest, ProactiveSweepEvictsWhenOverTarget) {
    addEntry("a", 3000, 100);
    addEntry("b", 4000, 200);
    addEntry("c", 3000, 300);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 20000;
    cfg.proactiveSweep.enabled = true;
    cfg.proactiveSweep.targetPercent = 40.0;  // target = 8000, total = 10000
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.runProactiveSweep();
    EXPECT_GE(evicted, 1);
    EXPECT_LE(index_->getTotalCachedSize(), 8000);
}

TEST_F(EvictionManagerTest, ProactiveSweepRunsOnDemandWhenDisabled) {
    // `enabled = false` gates only the automatic timer; a manual
    // runProactiveSweep() must still reclaim down to targetPercent.
    addEntry("a", 8000, 100);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.proactiveSweep.enabled = false;
    cfg.proactiveSweep.targetPercent = 50.0;  // target = 5000, total = 8000
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.runProactiveSweep();
    EXPECT_GE(evicted, 1);
    EXPECT_LE(index_->getTotalCachedSize(), 5000);
}

TEST_F(EvictionManagerTest, ProtectedKeyIsNotEvictedBySizeLimit) {
    // Simulates an in-flight download: the active key is protected, so a size
    // sweep must reclaim a different (older) entry instead of the one being
    // actively written - even though the protected entry is the LRU pick.
    addEntry("active", 6000, 100);   // oldest → LRU would evict this first
    addEntry("other", 6000, 200);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 8000;  // total 12000 → must drop one 6000 entry
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);
    mgr.setCacheKeyProtectedPredicate(
        [](const std::string& k) { return k == "active"; });

    mgr.enforceSizeLimit();

    EXPECT_TRUE(index_->has("active")) << "in-flight key must survive eviction";
    EXPECT_FALSE(index_->has("other"));
    EXPECT_LE(index_->getTotalCachedSize(), 8000);
}

TEST_F(EvictionManagerTest, ProtectedKeyEvictedOnceNoLongerInFlight) {
    // Once the download finishes (predicate returns false), the key is a
    // normal eviction candidate again.
    addEntry("active", 6000, 100);
    addEntry("other", 6000, 200);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 8000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);
    mgr.setCacheKeyProtectedPredicate(
        [](const std::string&) { return false; });  // nothing in flight

    mgr.enforceSizeLimit();

    EXPECT_FALSE(index_->has("active")) << "LRU pick evicted when not protected";
    EXPECT_TRUE(index_->has("other"));
}

TEST_F(EvictionManagerTest, BackgroundSweepSkipsProactiveWhenDisabled) {
    // The automatic aggregate path stays gated: with both sub-sweeps disabled,
    // runBackgroundSweep() must not proactively reclaim.
    addEntry("a", 8000, 100);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.proactiveSweep.enabled = false;
    cfg.proactiveSweep.targetPercent = 50.0;
    cfg.idleCacheDecay.enabled = false;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.runBackgroundSweep();
    EXPECT_EQ(evicted, 0);
    EXPECT_TRUE(index_->has("a"));
}

TEST_F(EvictionManagerTest, ProactiveSweepNoOpWhenUnderTarget) {
    addEntry("a", 2000, 100);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.proactiveSweep.enabled = true;
    cfg.proactiveSweep.targetPercent = 50.0;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.runProactiveSweep();
    EXPECT_EQ(evicted, 0);
    EXPECT_TRUE(index_->has("a"));
}

// ─── Idle Cache Decay Tests ─────────────────────────────────

TEST_F(EvictionManagerTest, IdleBudgetFullWhenJustActive) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 7.0;
    cfg.idleCacheDecay.minBudgetBytes = 0;
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.markActive();
    int64_t budget = mgr.computeIdleBudget();
    EXPECT_EQ(budget, 10000);
}

TEST_F(EvictionManagerTest, IdleBudgetHalvesAfterHalfLife) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 7.0;
    cfg.idleCacheDecay.minBudgetBytes = 0;
    EvictionManager mgr(*index_, *store_, cfg);

    // Simulate 7 days of inactivity by setting lastActiveAt in the past
    int64_t sevenDaysAgoMs = nowMs() - 7LL * 86400000LL;
    index_->setLastActiveAt(sevenDaysAgoMs);

    int64_t budget = mgr.computeIdleBudget();
    // After exactly one half-life, budget should be ~50% of max
    EXPECT_NEAR(budget, 5000, 100);
}

TEST_F(EvictionManagerTest, IdleBudgetRespectsMinBudgetFloor) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 1.0;
    cfg.idleCacheDecay.minBudgetBytes = 3000;
    EvictionManager mgr(*index_, *store_, cfg);

    // 30 days idle with 1-day half-life would reduce to ~0, but floor is 3000
    int64_t thirtyDaysAgoMs = nowMs() - 30LL * 86400000LL;
    index_->setLastActiveAt(thirtyDaysAgoMs);

    int64_t budget = mgr.computeIdleBudget();
    EXPECT_EQ(budget, 3000);
}

TEST_F(EvictionManagerTest, MarkActiveResetsIdleBudget) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 7.0;
    cfg.idleCacheDecay.minBudgetBytes = 0;
    EvictionManager mgr(*index_, *store_, cfg);

    // Set lastActiveAt in the past
    int64_t sevenDaysAgoMs = nowMs() - 7LL * 86400000LL;
    index_->setLastActiveAt(sevenDaysAgoMs);
    EXPECT_NEAR(mgr.computeIdleBudget(), 5000, 100);

    // Mark active should reset to full budget
    mgr.markActive();
    EXPECT_EQ(mgr.computeIdleBudget(), 10000);
}

TEST_F(EvictionManagerTest, IdleSweepEvictsOverBudget) {
    addEntry("a", 3000, 100);
    addEntry("b", 4000, 200);
    addEntry("c", 3000, 300);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 20000;
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 1.0;
    cfg.idleCacheDecay.minBudgetBytes = 0;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    // Simulate 3 days idle (3 half-lives): budget = 20000 * (1/8) = 2500
    int64_t threeDaysAgoMs = nowMs() - 3LL * 86400000LL;
    index_->setLastActiveAt(threeDaysAgoMs);

    int evicted = mgr.runIdleSweep();
    EXPECT_GE(evicted, 2);
    EXPECT_LE(index_->getTotalCachedSize(), 2500);
}

TEST_F(EvictionManagerTest, IdleBudgetEqualsMaxWhenDisabled) {
    EvictionConfig cfg;
    cfg.maxSizeBytes = 50000;
    cfg.idleCacheDecay.enabled = false;
    EvictionManager mgr(*index_, *store_, cfg);

    // Even after simulating long idle time, budget should equal maxSizeBytes
    int64_t thirtyDaysAgoMs = nowMs() - 30LL * 86400000LL;
    index_->setLastActiveAt(thirtyDaysAgoMs);

    int64_t budget = mgr.computeIdleBudget();
    EXPECT_EQ(budget, 50000);
}

TEST_F(EvictionManagerTest, IdleSweepNoOpWhenDisabled) {
    addEntry("a", 8000, 100);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 10000;
    cfg.idleCacheDecay.enabled = false;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.runIdleSweep();
    EXPECT_EQ(evicted, 0);
}

TEST_F(EvictionManagerTest, BackgroundSweepRunsBoth) {
    addEntry("a", 3000, 100);
    addEntry("b", 4000, 200);
    addEntry("c", 3000, 300);

    EvictionConfig cfg;
    cfg.maxSizeBytes = 20000;
    cfg.proactiveSweep.enabled = true;
    cfg.proactiveSweep.targetPercent = 30.0;  // 6000 target
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 1.0;
    cfg.idleCacheDecay.minBudgetBytes = 0;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    int64_t twoDaysAgoMs = nowMs() - 2LL * 86400000LL;
    index_->setLastActiveAt(twoDaysAgoMs);

    int evicted = mgr.runBackgroundSweep();
    EXPECT_GE(evicted, 1);
}

TEST_F(EvictionManagerTest, LastActiveAtPersistedAndLoaded) {
    int64_t now = nowMs();
    index_->setLastActiveAt(now);
    index_->persist();

    auto index2 = std::make_unique<CacheIndex>(indexPath_);
    index2->load();
    EXPECT_EQ(index2->lastActiveAt(), now);
}

// ─── Pinned Entry Tests ─────────────────────────────────────

TEST_F(EvictionManagerTest, PinnedEntrySurvivesEviction) {
    addEntry("pinned_item", 5000, 100);
    addEntry("normal_item", 5000, 200);
    index_->pin("pinned_item");

    EvictionConfig cfg;
    cfg.maxSizeBytes = 6000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.evict();
    EXPECT_TRUE(index_->has("pinned_item"));
    EXPECT_FALSE(index_->has("normal_item"));
}

TEST_F(EvictionManagerTest, PinnedEntrySurvivesProactiveSweep) {
    addEntry("pinned_item", 5000, 100);
    addEntry("normal_item", 5000, 200);
    index_->pin("pinned_item");

    EvictionConfig cfg;
    cfg.maxSizeBytes = 20000;
    cfg.proactiveSweep.enabled = true;
    cfg.proactiveSweep.targetPercent = 30.0;  // target = 6000
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.runProactiveSweep();
    EXPECT_TRUE(index_->has("pinned_item"));
    EXPECT_FALSE(index_->has("normal_item"));
}

TEST_F(EvictionManagerTest, PinnedEntrySurvivesIdleSweep) {
    addEntry("pinned_item", 5000, 100);
    addEntry("normal_item", 5000, 200);
    index_->pin("pinned_item");

    EvictionConfig cfg;
    cfg.maxSizeBytes = 20000;
    cfg.idleCacheDecay.enabled = true;
    cfg.idleCacheDecay.halfLifeDays = 1.0;
    cfg.idleCacheDecay.minBudgetBytes = 0;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    // 3 days idle: budget = 20000 * 2^(-3) = 2500
    index_->setLastActiveAt(nowMs() - 3LL * 86400000LL);

    mgr.runIdleSweep();
    EXPECT_TRUE(index_->has("pinned_item"));
    EXPECT_FALSE(index_->has("normal_item"));
}

TEST_F(EvictionManagerTest, PinnedEntryStillRemovedByTTL) {
    int64_t now = nowMs();
    addEntry("pinned_expired", 1000, 100, now - 5000);
    index_->pin("pinned_expired");

    EvictionConfig cfg;
    cfg.maxSizeBytes = 100 * 1024 * 1024;
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    EXPECT_EQ(evicted, 1);
    EXPECT_FALSE(index_->has("pinned_expired"));
}

TEST_F(EvictionManagerTest, UnpinAllowsEviction) {
    addEntry("was_pinned", 5000, 100);
    addEntry("normal",     5000, 200);
    index_->pin("was_pinned");

    EvictionConfig cfg;
    cfg.maxSizeBytes = 6000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    mgr.evict();
    EXPECT_TRUE(index_->has("was_pinned"));

    index_->unpin("was_pinned");
    addEntry("normal2", 5000, 300);
    mgr.evict();
    EXPECT_FALSE(index_->has("was_pinned"));
}

TEST_F(EvictionManagerTest, PinnedPersistedAndLoaded) {
    addEntry("item", 1000, 100);
    index_->pin("item");
    index_->persist();

    auto index2 = std::make_unique<CacheIndex>(indexPath_);
    index2->load();
    auto entry = index2->get("item");
    ASSERT_TRUE(entry.has_value());
    EXPECT_TRUE(entry->pinned);
}

TEST_F(EvictionManagerTest, AllPinnedPreventsFurtherEviction) {
    addEntry("a", 5000, 100);
    addEntry("b", 5000, 200);
    index_->pin("a");
    index_->pin("b");

    EvictionConfig cfg;
    cfg.maxSizeBytes = 4000;
    cfg.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager mgr(*index_, *store_, cfg);

    int evicted = mgr.evict();
    // Expired = 0 removed, policy eviction = 0 (all pinned)
    EXPECT_EQ(evicted, 0);
    EXPECT_TRUE(index_->has("a"));
    EXPECT_TRUE(index_->has("b"));
}

// ─── Chunk-Level Video Eviction ───────────────────────────────

TEST_F(EvictionManagerTest, ChunkFieldsPersistAndLoad) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.totalSize = 10 * 1024 * 1024;
    parent.cachedBytes = 0;
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    index_->put(parent);

    CacheEntry chunk;
    chunk.cacheKey = "video.mp4#chunk:0";
    chunk.url = "https://example.com/video.mp4";
    chunk.parentCacheKey = "video.mp4";
    chunk.chunkIndex = 0;
    chunk.chunkStart = 0;
    chunk.chunkEnd = 2 * 1024 * 1024;
    chunk.cachedBytes = 2 * 1024 * 1024;
    chunk.totalSize = 2 * 1024 * 1024;
    chunk.createdAt = 1000;
    chunk.lastAccessedAt = 1000;
    chunk.filename = "video.mp4";
    index_->put(chunk);

    index_->persist();

    CacheIndex reloaded(indexPath_);
    reloaded.load();

    auto p = reloaded.get("video.mp4");
    ASSERT_TRUE(p.has_value());
    EXPECT_EQ(p->evictionGranularity, "chunk");
    EXPECT_EQ(p->chunkType, "progressive");

    auto c = reloaded.get("video.mp4#chunk:0");
    ASSERT_TRUE(c.has_value());
    EXPECT_EQ(c->parentCacheKey, "video.mp4");
    EXPECT_EQ(c->chunkIndex, 0);
    EXPECT_EQ(c->chunkStart, 0);
    EXPECT_EQ(c->chunkEnd, 2 * 1024 * 1024);
    EXPECT_EQ(c->filename, "video.mp4");
}

TEST_F(EvictionManagerTest, GetAllTopLevelExcludesChunks) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.totalSize = 10 * 1024 * 1024;
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    index_->put(parent);

    for (int i = 0; i < 5; i++) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.url = "https://example.com/video.mp4";
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.cachedBytes = 2 * 1024 * 1024;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 1000;
        index_->put(chunk);
    }

    CacheEntry image;
    image.cacheKey = "image.jpg";
    image.url = "https://example.com/image.jpg";
    image.cachedBytes = 50000;
    image.createdAt = 1000;
    image.lastAccessedAt = 1000;
    index_->put(image);

    auto topLevel = index_->getAllTopLevel();
    EXPECT_EQ(topLevel.size(), 2);  // video.mp4 parent + image.jpg

    EXPECT_EQ(index_->getEntryCountTopLevel(), 2);
    EXPECT_EQ(index_->getEntryCount(), 7);  // 1 parent + 5 chunks + 1 image
}

TEST_F(EvictionManagerTest, GetChunksReturnsSortedByIndex) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    index_->put(parent);

    // Add in reverse order
    for (int i = 4; i >= 0; i--) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.url = "https://example.com/video.mp4";
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.cachedBytes = 2 * 1024 * 1024;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 1000;
        index_->put(chunk);
    }

    auto chunks = index_->getChunks("video.mp4");
    EXPECT_EQ(chunks.size(), 5);
    for (int i = 0; i < 5; i++) {
        EXPECT_EQ(chunks[i].chunkIndex, i);
    }
}

TEST_F(EvictionManagerTest, ChunkLevelEvictionRemovesLowValueChunks) {
    // Set up: 5 chunks, each 200KB. Max cache 500KB. Chunk eviction.
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.totalSize = 1000 * 1024;
    parent.cachedBytes = 0;
    parent.createdAt = 1000;
    parent.lastAccessedAt = 5000;
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    index_->put(parent);

    int64_t chunkSize = 200 * 1024;
    for (int i = 0; i < 5; i++) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.url = "https://example.com/video.mp4";
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.chunkStart = i * chunkSize;
        chunk.chunkEnd = (i + 1) * chunkSize;
        chunk.cachedBytes = chunkSize;
        chunk.totalSize = chunkSize;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 1000 + i * 100;  // chunk 0 oldest, chunk 4 newest
        chunk.accessCount = i;
        chunk.complete = true;
        index_->put(chunk);

        // Write some data to store so cachedBytes is tracked
        std::vector<uint8_t> data(static_cast<size_t>(chunkSize), 0xAB);
        store_->writeRange("video.mp4", chunk.chunkStart, data.data(), data.size());
    }

    EvictionConfig config;
    config.maxSizeBytes = 500 * 1024;  // 500KB < 5 * 200KB = 1000KB
    config.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager em(*index_, *store_, config);

    int evicted = em.evict();
    EXPECT_GT(evicted, 0);

    // Oldest chunks (0, 1, 2) should be evicted first
    EXPECT_FALSE(index_->has("video.mp4#chunk:0"));
    // Most recently accessed chunks should survive
    EXPECT_TRUE(index_->has("video.mp4#chunk:4"));
    // Parent should still exist (has remaining chunks)
    EXPECT_TRUE(index_->has("video.mp4"));
}

TEST_F(EvictionManagerTest, VideoLevelEvictionRemovesAllChunks) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.totalSize = 600 * 1024;
    parent.cachedBytes = 600 * 1024;
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    parent.evictionGranularity = "video";
    parent.chunkType = "progressive";
    index_->put(parent);

    int64_t chunkSize = 200 * 1024;
    for (int i = 0; i < 3; i++) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.url = "https://example.com/video.mp4";
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.cachedBytes = chunkSize;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 1000;
        index_->put(chunk);
    }

    // Another entry to survive
    addEntry("keep.jpg", 100 * 1024, 5000);

    EvictionConfig config;
    config.maxSizeBytes = 300 * 1024;
    config.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager em(*index_, *store_, config);

    em.evict();

    // Video-level eviction: parent + all chunks removed together
    EXPECT_FALSE(index_->has("video.mp4"));
    EXPECT_FALSE(index_->has("video.mp4#chunk:0"));
    EXPECT_FALSE(index_->has("video.mp4#chunk:1"));
    EXPECT_FALSE(index_->has("video.mp4#chunk:2"));
    // Non-video entry survives
    EXPECT_TRUE(index_->has("keep.jpg"));
}

TEST_F(EvictionManagerTest, PinnedParentProtectsChunksFromEviction) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.totalSize = 600 * 1024;
    parent.cachedBytes = 0;
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    parent.pinned = true;
    index_->put(parent);

    int64_t chunkSize = 200 * 1024;
    for (int i = 0; i < 3; i++) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.url = "https://example.com/video.mp4";
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.cachedBytes = chunkSize;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 1000;
        index_->put(chunk);
    }

    EvictionConfig config;
    config.maxSizeBytes = 100 * 1024;  // Very small -- would evict everything if not pinned
    config.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager em(*index_, *store_, config);

    em.evict();

    // All chunks survive because parent is pinned
    EXPECT_TRUE(index_->has("video.mp4"));
    EXPECT_TRUE(index_->has("video.mp4#chunk:0"));
    EXPECT_TRUE(index_->has("video.mp4#chunk:1"));
    EXPECT_TRUE(index_->has("video.mp4#chunk:2"));
}

TEST_F(EvictionManagerTest, AggregateParentComputesFromChunks) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.totalSize = 10 * 1024 * 1024;
    parent.cachedBytes = 0;
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    parent.evictionGranularity = "chunk";
    parent.chunkType = "progressive";
    index_->put(parent);

    for (int i = 0; i < 3; i++) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.url = "https://example.com/video.mp4";
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.cachedBytes = 2 * 1024 * 1024;
        chunk.totalSize = 2 * 1024 * 1024;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 2000 + i * 1000;  // 2000, 3000, 4000
        chunk.accessCount = 10 + i;
        chunk.score = 1.0 + i;
        index_->put(chunk);
    }

    auto agg = index_->aggregateParent("video.mp4");
    EXPECT_EQ(agg.cachedBytes, 6 * 1024 * 1024);  // 3 * 2MB
    EXPECT_EQ(agg.lastAccessedAt, 4000);  // max of chunk access times
    EXPECT_EQ(agg.accessCount, 33);  // 10+11+12
    EXPECT_NEAR(agg.score, 6.0, 0.01);  // 1+2+3
    EXPECT_FALSE(agg.complete);  // 6MB < 10MB
}

TEST_F(EvictionManagerTest, TouchChunkUpdatesParentLastAccessed) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    parent.evictionGranularity = "chunk";
    index_->put(parent);

    CacheEntry chunk;
    chunk.cacheKey = "video.mp4#chunk:0";
    chunk.url = "https://example.com/video.mp4";
    chunk.parentCacheKey = "video.mp4";
    chunk.chunkIndex = 0;
    chunk.cachedBytes = 1024;
    chunk.createdAt = 1000;
    chunk.lastAccessedAt = 1000;
    index_->put(chunk);

    EvictionConfig config;
    config.policy = createEvictionPolicy(EvictionPolicyType::LRU);
    EvictionManager em(*index_, *store_, config);

    em.touch("video.mp4#chunk:0");

    auto p = index_->get("video.mp4");
    auto c = index_->get("video.mp4#chunk:0");
    EXPECT_GT(c->lastAccessedAt, 1000);
    EXPECT_GT(p->lastAccessedAt, 1000);
}

TEST_F(EvictionManagerTest, RangeStoreRealFilenames) {
    store_->setFilename("video-key", "episode42.mp4");
    EXPECT_EQ(store_->getFilename("video-key"), "episode42.mp4");

    // Write some data
    std::vector<uint8_t> data(1024, 0x42);
    store_->writeRange("video-key", 0, data.data(), data.size());

    // Verify file path uses real filename
    auto filePath = store_->getFilePath("video-key");
    EXPECT_TRUE(filePath.filename() == "episode42.mp4");

    // Read back
    auto readData = store_->readRange("video-key", 0, 1024);
    ASSERT_TRUE(readData.has_value());
    EXPECT_EQ(readData->size(), 1024);
    EXPECT_EQ((*readData)[0], 0x42);

    // Persist and reload
    store_->persistIndex("video-key");

    RangeStore reloaded(testDir_ / "data");
    reloaded.loadIndex("video-key");
    EXPECT_EQ(reloaded.getFilename("video-key"), "episode42.mp4");
}

TEST_F(EvictionManagerTest, RangeStoreFallbackToDataBin) {
    // `getFilename` keeps returning "data.bin" as the metadata default
    // when nothing has been set explicitly - that contract is unchanged.
    EXPECT_EQ(store_->getFilename("unknown-key"), "data.bin");

    std::vector<uint8_t> data(512, 0xFF);
    store_->writeRange("unknown-key", 0, data.data(), data.size());

    // Under the default Mirror layout the on-disk filename is derived from
    // the cacheKey's last path segment ("unknown-key" here) rather than the
    // legacy `data.bin` fallback. The legacy fallback now applies only
    // when the key has no path segments at all (URL-less custom keys with
    // empty content).
    auto filePath = store_->getFilePath("unknown-key");
    EXPECT_EQ(filePath.filename().string(), "unknown-key");

    // Hashed layout preserves the original `<hash>/data.bin` fallback for
    // callers that opted into the legacy on-disk shape.
    fs::path hashedDir = testDir_ / "hashed-data";
    fs::remove_all(hashedDir);
    RangeStore hashed(hashedDir, StorageLayout::Hashed);
    hashed.writeRange("unknown-key", 0, data.data(), data.size());
    EXPECT_EQ(hashed.getFilePath("unknown-key").filename().string(), "data.bin");
}

TEST_F(EvictionManagerTest, RemoveChunksDeletesAllChunks) {
    CacheEntry parent;
    parent.cacheKey = "video.mp4";
    parent.url = "https://example.com/video.mp4";
    parent.evictionGranularity = "chunk";
    parent.createdAt = 1000;
    parent.lastAccessedAt = 1000;
    index_->put(parent);

    for (int i = 0; i < 5; i++) {
        CacheEntry chunk;
        chunk.cacheKey = "video.mp4#chunk:" + std::to_string(i);
        chunk.parentCacheKey = "video.mp4";
        chunk.chunkIndex = i;
        chunk.cachedBytes = 1024;
        chunk.createdAt = 1000;
        chunk.lastAccessedAt = 1000;
        index_->put(chunk);
    }

    EXPECT_EQ(index_->getEntryCount(), 6);  // 1 parent + 5 chunks
    index_->removeChunks("video.mp4");
    EXPECT_EQ(index_->getEntryCount(), 1);  // only parent remains
    EXPECT_TRUE(index_->has("video.mp4"));
    EXPECT_FALSE(index_->has("video.mp4#chunk:0"));
}
