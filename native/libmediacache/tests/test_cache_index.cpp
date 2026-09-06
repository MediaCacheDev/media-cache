#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/cache_index.h>
#include <filesystem>
#include <fstream>
#include <iterator>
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

    /// Per-entry record files currently on disk. Absent directory counts as 0,
    /// since a checkpoint reclaims the directory itself.
    int countEntryFiles() const { return countTailFiles(0); }

    /// Record files in the filesystem adapter's tail for `gen`. Generation 0's
    /// tail is `entries/`, the historical layout; a pack rolls it to `entries.N/`.
    int countTailFiles(uint64_t gen) const {
        const fs::path dir =
            gen == 0 ? testDir_ / "entries" : testDir_ / ("entries." + std::to_string(gen));
        int n = 0;
        std::error_code ec;
        for (auto it = fs::directory_iterator(dir, ec); !ec && it != fs::directory_iterator();
             it.increment(ec))
            if (it->path().extension() == ".json") ++n;
        return n;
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

// Progressive video keeps its bytes on BOTH the parent row (cachedBytes == full
// coverage) and the per-chunk child rows. getTotalCachedSize() must count those
// bytes once, not twice — otherwise the budget check is inflated and the
// proactive sweep can never drive stats().totalSizeBytes below maxSizeBytes (the
// v8_11 Android chunk-eviction plateau). Mirrors aggregateParent(): a parent
// with child rows is represented by its children.
TEST_F(CacheIndexTest, GetTotalCachedSizeDeDupsProgressiveParentAndChunks) {
    CacheIndex idx(indexPath_);

    // Parent carries full coverage (as set by the download-complete / range
    // paths) …
    auto parent = makeEntry("video", 3000);
    idx.put(parent);

    // … and three chunk child rows that together sum to the same 3000 bytes.
    for (int i = 0; i < 3; i++) {
        auto chunk = makeEntry("video#chunk:" + std::to_string(i), 1000);
        chunk.parentKey = "video";
        idx.put(chunk);
    }

    // 3000, not 6000: the parent's bytes are already represented by its chunks.
    EXPECT_EQ(idx.getTotalCachedSize(), 3000);

    // A plain leaf entry alongside is still counted in full.
    idx.put(makeEntry("image", 500));
    EXPECT_EQ(idx.getTotalCachedSize(), 3500);
}

// Composite parents (HLS/DASH/byte-range) carry a packed chunk table and NO
// child rows — their cachedBytes is authoritative and must be counted directly.
TEST_F(CacheIndexTest, GetTotalCachedSizeCountsCompositeParentWithoutChildRows) {
    CacheIndex idx(indexPath_);
    auto composite = makeEntry("hls", 4096);
    composite.evictionGranularity = "chunk";  // chunk-granular, but no child rows
    idx.put(composite);

    EXPECT_EQ(idx.getTotalCachedSize(), 4096);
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

// ── Coalesced persistence (design §9.6) ────────────────────────────────────

// schedulePersist() coalesces a burst of writes onto a debounced background
// flush instead of writing the whole index per call. After the debounce window
// the file lands on disk and round-trips.
TEST_F(CacheIndexTest, SchedulePersistCoalescedFlush) {
    {
        CacheIndex idx(indexPath_);
        IndexPersistConfig cfg;
        cfg.debounceMs = 20;
        cfg.maxDelayMs = 200;
        cfg.maxBatch = 1000;  // exercise the debounce path, not the batch cap
        idx.setPersistConfig(cfg);

        for (int i = 0; i < 50; ++i) {
            idx.put(makeEntry("k" + std::to_string(i), 100, i));
            idx.schedulePersist();
        }
        // Nothing forces a synchronous write; wait past the debounce window.
        std::this_thread::sleep_for(std::chrono::milliseconds(150));

        CacheIndex reader(indexPath_);
        reader.load();
        EXPECT_EQ(reader.getEntryCount(), 50);
    }
}

// maxBatch forces a flush even while writes keep arriving (no quiet window).
TEST_F(CacheIndexTest, SchedulePersistFlushesAtMaxBatch) {
    CacheIndex idx(indexPath_);
    IndexPersistConfig cfg;
    cfg.debounceMs = 100000;  // effectively never via debounce
    cfg.maxDelayMs = 100000;  // ...or via max delay
    cfg.maxBatch = 10;        // ...so only the batch cap can flush
    idx.setPersistConfig(cfg);

    for (int i = 0; i < 25; ++i) {
        idx.put(makeEntry("b" + std::to_string(i), 100, i));
        idx.schedulePersist();
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(100));

    CacheIndex reader(indexPath_);
    reader.load();
    // At least the first batch of 10 must have been written despite no quiet
    // period; the file exists and parses.
    EXPECT_GE(reader.getEntryCount(), 10);
}

// dispose()/destructor flushes any coalesced-but-unwritten changes so a clean
// shutdown is always durable, even if the debounce window never elapsed.
TEST_F(CacheIndexTest, DisposeFlushesPendingWrites) {
    {
        CacheIndex idx(indexPath_);
        IndexPersistConfig cfg;
        cfg.debounceMs = 100000;  // would never fire on its own
        cfg.maxDelayMs = 100000;
        cfg.maxBatch = 100000;
        idx.setPersistConfig(cfg);

        idx.put(makeEntry("pending", 1234, 1));
        idx.schedulePersist();
        // No sleep: rely on the destructor's final flush at scope exit.
    }

    CacheIndex reader(indexPath_);
    reader.load();
    auto e = reader.get("pending");
    ASSERT_TRUE(e.has_value());
    EXPECT_EQ(e->cachedBytes, 1234);
}

// An immediate persist() after scheduling must not be lost or duplicated, and
// it cancels the pending coalesced flush (the file reflects the latest state).
TEST_F(CacheIndexTest, PersistAfterScheduleIsConsistent) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("x", 1, 1));
    idx.schedulePersist();
    idx.put(makeEntry("x", 999, 2));
    idx.persist();  // immediate, supersedes the pending schedule

    CacheIndex reader(indexPath_);
    reader.load();
    auto e = reader.get("x");
    ASSERT_TRUE(e.has_value());
    EXPECT_EQ(e->cachedBytes, 999);
}

// ── Granular per-entry on-disk layout (design §9.4/§6.5) ───────────────────

// persist() writes one file per entry under `entries/`, and the index path
// itself holds only a small meta doc (not a fat `entries` array).
TEST_F(CacheIndexTest, GranularWritesOneFilePerChangedEntry) {
    CacheIndex idx(indexPath_);
    IndexPersistConfig cfg;
    cfg.mode = IndexPersistMode::Through;  // so the delta below lands without a timer
    idx.setPersistConfig(cfg);

    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.put(makeEntry("c"));
    idx.persist();

    // `persist()` hands the adapter the whole set, and the filesystem adapter
    // answers by packing it — so nothing is left in the generation-0 directory
    // this counts, and the meta doc describes the index rather than its
    // contents. Where records actually live is covered in test_index_layout.cpp.
    EXPECT_EQ(countEntryFiles(), 0);
    std::ifstream in(indexPath_);
    std::string meta((std::istreambuf_iterator<char>(in)),
                     std::istreambuf_iterator<char>());
    EXPECT_EQ(meta.find("\"entries\""), std::string::npos);
    EXPECT_NE(meta.find("lastActiveAt"), std::string::npos);

    // And the property the granular layout exists for: changing one of three
    // entries writes one record, not a rewrite of all three.
    idx.put(makeEntry("b", 4242));
    idx.schedulePersist();
    EXPECT_EQ(countTailFiles(1), 1);

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.getAll().size(), 3u);
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("b")->cachedBytes, 4242);
}

// A removed entry must leave nothing behind that could bring it back.
TEST_F(CacheIndexTest, GranularPersistDropsRemovedEntryEverywhere) {
    CacheIndex idx(indexPath_);
    IndexPersistConfig cfg;
    cfg.mode = IndexPersistMode::Through;
    idx.setPersistConfig(cfg);

    idx.put(makeEntry("keep"));
    idx.put(makeEntry("drop"));
    idx.schedulePersist();
    EXPECT_EQ(countEntryFiles(), 2);

    idx.remove("drop");
    idx.schedulePersist();

    // Nothing here is packed yet (these were delta flushes at generation 0), so
    // deleting the record is enough to say "gone".
    EXPECT_EQ(countEntryFiles(), 1);

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_TRUE(reader.has("keep"));
    EXPECT_FALSE(reader.has("drop"));
}

// A coalesced (delta) flush deletes a removed entry's file too.
TEST_F(CacheIndexTest, GranularCoalescedFlushDeletesRemovedFile) {
    CacheIndex idx(indexPath_);
    IndexPersistConfig cfg;
    cfg.debounceMs = 10;
    cfg.maxDelayMs = 100;
    cfg.maxBatch = 1000;
    idx.setPersistConfig(cfg);

    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.persist();  // both on disk

    idx.remove("a");
    idx.schedulePersist();
    std::this_thread::sleep_for(std::chrono::milliseconds(120));

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_FALSE(reader.has("a"));
    EXPECT_TRUE(reader.has("b"));
}

// update() applies an in-place mutation, marks the entry dirty, and the change
// is persisted by a coalesced flush without an explicit persist().
TEST_F(CacheIndexTest, UpdateMarksDirtyAndCoalescedFlushPersists) {
    CacheIndex idx(indexPath_);
    IndexPersistConfig cfg;
    cfg.debounceMs = 10;
    cfg.maxDelayMs = 100;
    cfg.maxBatch = 1000;
    idx.setPersistConfig(cfg);

    idx.put(makeEntry("u", 100, 1));
    idx.persist();

    bool ok = idx.update("u", [](CacheEntry& e) { e.cachedBytes = 4242; });
    EXPECT_TRUE(ok);
    EXPECT_FALSE(idx.update("missing", [](CacheEntry&) {}));
    idx.schedulePersist();
    std::this_thread::sleep_for(std::chrono::milliseconds(120));

    CacheIndex reader(indexPath_);
    reader.load();
    auto e = reader.get("u");
    ASSERT_TRUE(e.has_value());
    EXPECT_EQ(e->cachedBytes, 4242);
}

// Larger round-trip exercising the directory-scan load() path.
TEST_F(CacheIndexTest, GranularManyEntriesRoundtrip) {
    {
        CacheIndex idx(indexPath_);
        for (int i = 0; i < 200; ++i)
            idx.put(makeEntry("key" + std::to_string(i), 100 + i, i));
        idx.persist();
    }
    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.getEntryCount(), 200);
    auto e = reader.get("key150");
    ASSERT_TRUE(e.has_value());
    EXPECT_EQ(e->cachedBytes, 250);
}
