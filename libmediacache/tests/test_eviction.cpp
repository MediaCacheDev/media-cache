#include <gtest/gtest.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <filesystem>
#include <thread>
#include <chrono>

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
                  int64_t lastAccessed, int64_t expiresAt = 0) {
        CacheEntry e;
        e.key = key;
        e.url = "https://example.com/" + key;
        e.totalSize = cachedBytes;
        e.cachedBytes = cachedBytes;
        e.cachedPercent = 100.0;
        e.createdAt = 1000;
        e.lastAccessedAt = lastAccessed;
        e.expiresAt = expiresAt;
        e.complete = true;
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
