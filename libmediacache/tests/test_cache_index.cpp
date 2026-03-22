#include <gtest/gtest.h>
#include <mediacache/cache_index.h>
#include <filesystem>
#include <thread>
#include <vector>
#include <algorithm>

namespace fs = std::filesystem;
using namespace mediacache;

class CacheIndexTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::string indexPath_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_cache_index";
        fs::create_directories(testDir_);
        indexPath_ = (testDir_ / "index.json").string();
    }

    void TearDown() override {
        fs::remove_all(testDir_);
    }

    static CacheEntry makeEntry(const std::string& key,
                                int64_t cachedBytes = 1000,
                                int64_t lastAccessed = 0,
                                int64_t expiresAt = 0,
                                std::vector<std::string> tags = {}) {
        CacheEntry e;
        e.key = key;
        e.url = "https://example.com/" + key;
        e.totalSize = 5000;
        e.cachedBytes = cachedBytes;
        e.cachedPercent = static_cast<double>(cachedBytes) / 5000.0 * 100.0;
        e.createdAt = 1000000;
        e.lastAccessedAt = lastAccessed;
        e.expiresAt = expiresAt;
        e.tags = std::move(tags);
        e.complete = (cachedBytes == 5000);
        return e;
    }
};

TEST_F(CacheIndexTest, PutAndGetRoundtrip) {
    CacheIndex idx(indexPath_);
    auto entry = makeEntry("a");
    idx.put(entry);

    auto got = idx.get("a");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->key, "a");
    EXPECT_EQ(got->url, "https://example.com/a");
    EXPECT_EQ(got->totalSize, 5000);
    EXPECT_EQ(got->cachedBytes, 1000);
    EXPECT_DOUBLE_EQ(got->cachedPercent, 20.0);
    EXPECT_EQ(got->createdAt, 1000000);
    EXPECT_FALSE(got->complete);
}

TEST_F(CacheIndexTest, PutOverwritesExisting) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("a", 1000));
    idx.put(makeEntry("a", 3000));

    auto got = idx.get("a");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->cachedBytes, 3000);
}

TEST_F(CacheIndexTest, GetNonExistentReturnsEmpty) {
    CacheIndex idx(indexPath_);
    EXPECT_FALSE(idx.get("missing").has_value());
}

TEST_F(CacheIndexTest, RemoveDeletesEntry) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("a"));
    ASSERT_TRUE(idx.has("a"));

    idx.remove("a");
    EXPECT_FALSE(idx.has("a"));
    EXPECT_FALSE(idx.get("a").has_value());
}

TEST_F(CacheIndexTest, RemoveNonExistentIsNoOp) {
    CacheIndex idx(indexPath_);
    idx.remove("ghost");
    EXPECT_EQ(idx.getEntryCount(), 0);
}

TEST_F(CacheIndexTest, HasReturnsCorrectBoolean) {
    CacheIndex idx(indexPath_);
    EXPECT_FALSE(idx.has("a"));
    idx.put(makeEntry("a"));
    EXPECT_TRUE(idx.has("a"));
}

TEST_F(CacheIndexTest, TouchUpdatesLastAccessedAt) {
    CacheIndex idx(indexPath_);
    auto entry = makeEntry("a", 1000, 100);
    idx.put(entry);
    EXPECT_EQ(idx.get("a")->lastAccessedAt, 100);

    idx.touch("a");
    auto got = idx.get("a");
    ASSERT_TRUE(got.has_value());
    EXPECT_GT(got->lastAccessedAt, 100);
}

TEST_F(CacheIndexTest, TouchNonExistentIsNoOp) {
    CacheIndex idx(indexPath_);
    idx.touch("ghost");
    EXPECT_EQ(idx.getEntryCount(), 0);
}

TEST_F(CacheIndexTest, GetAllReturnsAllEntries) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.put(makeEntry("c"));

    auto all = idx.getAll();
    EXPECT_EQ(all.size(), 3u);

    std::vector<std::string> keys;
    for (const auto& e : all) keys.push_back(e.key);
    std::sort(keys.begin(), keys.end());
    EXPECT_EQ(keys, (std::vector<std::string>{"a", "b", "c"}));
}

TEST_F(CacheIndexTest, GetByTagFiltersCorrectly) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("a", 1000, 0, 0, {"video", "hls"}));
    idx.put(makeEntry("b", 1000, 0, 0, {"audio"}));
    idx.put(makeEntry("c", 1000, 0, 0, {"video"}));

    auto videos = idx.getByTag("video");
    EXPECT_EQ(videos.size(), 2u);

    auto audio = idx.getByTag("audio");
    EXPECT_EQ(audio.size(), 1u);
    EXPECT_EQ(audio[0].key, "b");

    auto none = idx.getByTag("nonexistent");
    EXPECT_TRUE(none.empty());
}

TEST_F(CacheIndexTest, GetExpiredReturnsOnlyExpired) {
    CacheIndex idx(indexPath_);
    int64_t now = 5000;
    idx.put(makeEntry("expired1", 1000, 0, 3000));  // expiresAt < now
    idx.put(makeEntry("expired2", 1000, 0, 4999));  // expiresAt < now
    idx.put(makeEntry("valid",    1000, 0, 6000));   // expiresAt > now
    idx.put(makeEntry("noexpiry", 1000, 0, 0));      // no expiry

    auto expired = idx.getExpired(now);
    std::sort(expired.begin(), expired.end());
    EXPECT_EQ(expired, (std::vector<std::string>{"expired1", "expired2"}));
}

TEST_F(CacheIndexTest, GetLRUKeysReturnsCorrectOrder) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("c", 1000, 300));
    idx.put(makeEntry("a", 1000, 100));
    idx.put(makeEntry("b", 1000, 200));

    auto lru = idx.getLRUKeys(2);
    ASSERT_EQ(lru.size(), 2u);
    EXPECT_EQ(lru[0], "a");
    EXPECT_EQ(lru[1], "b");

    auto all = idx.getLRUKeys(10);
    ASSERT_EQ(all.size(), 3u);
    EXPECT_EQ(all[0], "a");
    EXPECT_EQ(all[1], "b");
    EXPECT_EQ(all[2], "c");
}

TEST_F(CacheIndexTest, GetTotalCachedSizeSumsCorrectly) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("a", 1000));
    idx.put(makeEntry("b", 2500));
    idx.put(makeEntry("c", 500));

    EXPECT_EQ(idx.getTotalCachedSize(), 4000);
}

TEST_F(CacheIndexTest, GetEntryCountCorrect) {
    CacheIndex idx(indexPath_);
    EXPECT_EQ(idx.getEntryCount(), 0);

    idx.put(makeEntry("a"));
    EXPECT_EQ(idx.getEntryCount(), 1);

    idx.put(makeEntry("b"));
    EXPECT_EQ(idx.getEntryCount(), 2);

    idx.remove("a");
    EXPECT_EQ(idx.getEntryCount(), 1);
}

TEST_F(CacheIndexTest, PersistAndLoadRoundtrip) {
    {
        CacheIndex idx(indexPath_);
        idx.put(makeEntry("a", 1000, 100, 9999, {"video"}));
        idx.put(makeEntry("b", 5000, 200, 0, {"audio", "hls"}));
        idx.persist();
    }

    {
        CacheIndex idx(indexPath_);
        EXPECT_EQ(idx.getEntryCount(), 0);
        idx.load();
        EXPECT_EQ(idx.getEntryCount(), 2);

        auto a = idx.get("a");
        ASSERT_TRUE(a.has_value());
        EXPECT_EQ(a->url, "https://example.com/a");
        EXPECT_EQ(a->totalSize, 5000);
        EXPECT_EQ(a->cachedBytes, 1000);
        EXPECT_DOUBLE_EQ(a->cachedPercent, 20.0);
        EXPECT_EQ(a->createdAt, 1000000);
        EXPECT_EQ(a->lastAccessedAt, 100);
        EXPECT_EQ(a->expiresAt, 9999);
        EXPECT_EQ(a->tags, (std::vector<std::string>{"video"}));
        EXPECT_FALSE(a->complete);

        auto b = idx.get("b");
        ASSERT_TRUE(b.has_value());
        EXPECT_EQ(b->cachedBytes, 5000);
        EXPECT_TRUE(b->complete);
        EXPECT_EQ(b->tags, (std::vector<std::string>{"audio", "hls"}));
    }
}

TEST_F(CacheIndexTest, LoadNonExistentFileReturnsEmpty) {
    std::string missing = (testDir_ / "does_not_exist.json").string();
    CacheIndex idx(missing);
    idx.load();
    EXPECT_EQ(idx.getEntryCount(), 0);
}

TEST_F(CacheIndexTest, PersistCreatesParentDirectories) {
    std::string deepPath = (testDir_ / "a" / "b" / "c" / "index.json").string();
    CacheIndex idx(deepPath);
    idx.put(makeEntry("x"));
    idx.persist();
    EXPECT_TRUE(fs::exists(deepPath));
}

TEST_F(CacheIndexTest, EmptyIndexBehavior) {
    CacheIndex idx(indexPath_);
    EXPECT_EQ(idx.getEntryCount(), 0);
    EXPECT_EQ(idx.getTotalCachedSize(), 0);
    EXPECT_TRUE(idx.getAll().empty());
    EXPECT_TRUE(idx.getByTag("any").empty());
    EXPECT_TRUE(idx.getExpired(99999).empty());
    EXPECT_TRUE(idx.getLRUKeys(5).empty());
    EXPECT_FALSE(idx.has("anything"));
    EXPECT_FALSE(idx.get("anything").has_value());
}

TEST_F(CacheIndexTest, ThreadSafeConcurrentAccess) {
    CacheIndex idx(indexPath_);
    constexpr int numThreads = 8;
    constexpr int opsPerThread = 200;

    std::vector<std::thread> threads;
    for (int t = 0; t < numThreads; ++t) {
        threads.emplace_back([&idx, t]() {
            for (int i = 0; i < opsPerThread; ++i) {
                std::string key = "t" + std::to_string(t) + "_" + std::to_string(i);
                idx.put(makeEntry(key, 100, i));
                idx.has(key);
                idx.get(key);
                idx.touch(key);
                idx.getAll();
                idx.getTotalCachedSize();
                idx.getEntryCount();
            }
        });
    }

    for (auto& th : threads) th.join();

    EXPECT_EQ(idx.getEntryCount(), numThreads * opsPerThread);
}
