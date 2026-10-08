#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/cache_sync.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/event_emitter.h>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <vector>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

class CacheSyncEventsTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<EventEmitter> emitter;
    std::unique_ptr<CacheSyncEngine> syncEngine;

    std::mutex eventsMutex;
    std::vector<CacheEvent> capturedEvents;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_sync_events_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        emitter = std::make_unique<EventEmitter>();
        syncEngine = std::make_unique<CacheSyncEngine>(*index, *store, *emitter);
    }

    void TearDown() override {
        fs::remove_all(tmpDir);
    }

    void captureAll() {
        for (int i = 0; i <= static_cast<int>(EventType::Error); i++) {
            emitter->on(static_cast<EventType>(i), [this](const CacheEvent& e) {
                std::lock_guard<std::mutex> lock(eventsMutex);
                capturedEvents.push_back(e);
            });
        }
    }

    std::vector<CacheEvent> eventsOfType(EventType type) {
        std::lock_guard<std::mutex> lock(eventsMutex);
        std::vector<CacheEvent> result;
        for (const auto& e : capturedEvents) {
            if (e.type == type) result.push_back(e);
        }
        return result;
    }

    static int64_t nowMs() {
        return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
    }

    void addIndexEntry(const std::string& cacheKey, int64_t totalSize, int64_t cachedBytes,
                       bool writeData = true) {
        if (writeData && cachedBytes > 0) {
            std::vector<uint8_t> data(cachedBytes, 0xAA);
            store->writeRange(cacheKey, 0, data.data(), data.size());
        }

        CacheEntry entry;
        entry.cacheKey = cacheKey;
        entry.url = cacheKey;
        entry.totalSize = totalSize;
        entry.cachedBytes = cachedBytes;
        entry.createdAt = nowMs();
        entry.lastAccessedAt = nowMs();
        entry.complete = (totalSize > 0 && cachedBytes >= totalSize);
        index->put(entry);
    }
};

TEST_F(CacheSyncEventsTest, CleanCache_EmitsCompletedOnly) {
    captureAll();

    addIndexEntry("https://example.com/a.mp4", 100, 100);
    addIndexEntry("https://example.com/b.mp4", 200, 200);

    SyncResult result = syncEngine->sync(true);

    EXPECT_EQ(result.orphanedEntries.size(), 0u);

    auto completed = eventsOfType(EventType::CacheSyncCompleted);
    EXPECT_EQ(completed.size(), 1u);
    EXPECT_EQ(completed[0].sizeBytes, 0);

    auto orphaned = eventsOfType(EventType::CacheSyncOrphaned);
    EXPECT_EQ(orphaned.size(), 0u);
}

TEST_F(CacheSyncEventsTest, OrphanedEntry_EmitsOrphanedAndCompleted) {
    captureAll();

    // Add an index entry but no data on disk
    addIndexEntry("https://example.com/orphan.mp4", 100, 100, false);

    SyncResult result = syncEngine->sync(true);

    EXPECT_EQ(result.orphanedEntries.size(), 1u);

    auto orphaned = eventsOfType(EventType::CacheSyncOrphaned);
    EXPECT_GE(orphaned.size(), 1u);
    EXPECT_EQ(orphaned[0].cacheKey, "https://example.com/orphan.mp4");

    auto completed = eventsOfType(EventType::CacheSyncCompleted);
    EXPECT_EQ(completed.size(), 1u);
    EXPECT_GE(completed[0].sizeBytes, 1);
}

TEST_F(CacheSyncEventsTest, MultipleOrphans_EmitsOneEventEach) {
    captureAll();

    addIndexEntry("https://example.com/orphan1.mp4", 100, 100, false);
    addIndexEntry("https://example.com/orphan2.mp4", 200, 200, false);
    addIndexEntry("https://example.com/orphan3.mp4", 300, 300, false);

    SyncResult result = syncEngine->sync(true);

    EXPECT_EQ(result.orphanedEntries.size(), 3u);

    auto orphaned = eventsOfType(EventType::CacheSyncOrphaned);
    EXPECT_GE(orphaned.size(), 3u);

    auto completed = eventsOfType(EventType::CacheSyncCompleted);
    EXPECT_EQ(completed.size(), 1u);
    EXPECT_GE(completed[0].sizeBytes, 3);
}

TEST_F(CacheSyncEventsTest, MixedCleanAndOrphaned) {
    captureAll();

    addIndexEntry("https://example.com/good.mp4", 100, 100, true);
    addIndexEntry("https://example.com/orphan.mp4", 200, 200, false);

    SyncResult result = syncEngine->sync(true);

    EXPECT_EQ(result.orphanedEntries.size(), 1u);

    auto orphaned = eventsOfType(EventType::CacheSyncOrphaned);
    EXPECT_GE(orphaned.size(), 1u);

    bool foundOrphanKey = false;
    for (const auto& e : orphaned) {
        if (e.cacheKey == "https://example.com/orphan.mp4") foundOrphanKey = true;
    }
    EXPECT_TRUE(foundOrphanKey);

    auto completed = eventsOfType(EventType::CacheSyncCompleted);
    EXPECT_EQ(completed.size(), 1u);
}

TEST_F(CacheSyncEventsTest, EmptyCache_EmitsCompletedWithZeroCounts) {
    captureAll();

    SyncResult result = syncEngine->sync(true);

    auto completed = eventsOfType(EventType::CacheSyncCompleted);
    EXPECT_EQ(completed.size(), 1u);
    EXPECT_EQ(completed[0].sizeBytes, 0);
    EXPECT_EQ(completed[0].freedBytes, 0);

    auto orphaned = eventsOfType(EventType::CacheSyncOrphaned);
    EXPECT_EQ(orphaned.size(), 0u);
}

TEST_F(CacheSyncEventsTest, CompletedEvent_FreedBytesTracksRemovedFiles) {
    captureAll();

    // Create an empty directory (orphaned file on disk)
    fs::path dataDir = tmpDir / "data";
    fs::create_directories(dataDir / "empty_orphan_dir");

    // Add a valid entry so the scan triggers
    addIndexEntry("https://example.com/valid.mp4", 50, 50, true);

    SyncResult result = syncEngine->sync(true);

    auto completed = eventsOfType(EventType::CacheSyncCompleted);
    EXPECT_EQ(completed.size(), 1u);
    EXPECT_EQ(completed[0].freedBytes, result.removedOrphanedFiles);
}

// Design §9.7 #6: on the Hashed layout, sync() can precisely attribute each disk
// directory to a key (via RangeStore::exclusiveKeyDir) and reclaim unowned ones -
// even non-empty ones the old empty-dir heuristic missed - while never touching
// live data or directories outside the hashKey naming shape.
TEST(CacheSyncPreciseGcTest, HashedLayoutReclaimsUnownedHashDirsOnly) {
    fs::path tmpDir = fs::temp_directory_path() / ("mc_sync_precise_" +
        std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
    fs::create_directories(tmpDir);

    CacheIndex index((tmpDir / "index.json").string());
    RangeStore store(tmpDir / "data", StorageLayout::Hashed);
    EventEmitter emitter;
    CacheSyncEngine sync(index, store, emitter);

    // Live entry with real bytes → creates its data/<hash>/ dir on disk.
    const std::string liveKey = "https://example.com/keep.mp4";
    std::vector<uint8_t> bytes(64, 0xAB);
    store.writeRange(liveKey, 0, bytes.data(), bytes.size());
    CacheEntry e;
    e.cacheKey = liveKey;
    e.url = liveKey;
    e.totalSize = 64;
    e.cachedBytes = 64;
    e.complete = true;
    index.put(e);

    fs::path dataDir = tmpDir / "data";
    auto liveDirOpt = store.exclusiveKeyDir(liveKey);
    ASSERT_TRUE(liveDirOpt.has_value());
    fs::path liveDir = *liveDirOpt;
    ASSERT_TRUE(fs::exists(liveDir));

    // A non-empty directory that looks like our hash dirs (16 lowercase hex) but
    // maps to no live key - the old empty-dir sweep would have missed it.
    fs::path orphanHashDir = dataDir / "0123456789abcdef";
    fs::create_directories(orphanHashDir);
    { std::ofstream(orphanHashDir / "data.bin") << "junk"; }

    // A stray non-hash-shaped directory must be left untouched.
    fs::path strayDir = dataDir / "not_a_hash_dir";
    fs::create_directories(strayDir);
    { std::ofstream(strayDir / "keep.txt") << "x"; }

    SyncResult result = sync.sync(true);

    EXPECT_TRUE(fs::exists(liveDir)) << "live key's data dir must survive";
    EXPECT_FALSE(fs::exists(orphanHashDir))
        << "unowned hash-shaped dir must be reclaimed (even when non-empty)";
    EXPECT_TRUE(fs::exists(strayDir))
        << "non-hash stray dir must be left intact by precise GC";

    fs::remove_all(tmpDir);
}

// ── The sync redesign (docs/sync-redesign.md) ───────────────────────────────

// §3.1: the defaults are the whole point of the redesign, and both of them are
// the opposite of what they used to be. Worth a test of their own, because a
// stray `= {}` somewhere else in the codebase silently reverting either one is
// exactly the class of bug this work exists to remove.
TEST(SyncConfigDefaults, ReconcilesOnStartupButDeletesNothing) {
    SyncConfig config;
    EXPECT_TRUE(config.onStartup) << "an index that lies should heal itself";
    EXPECT_FALSE(config.removeOrphanedFiles) << "deleting files is never a default";
    EXPECT_FALSE(config.periodic);
    EXPECT_EQ(config.intervalMs, 3600000);
}

// An automatic pass repairs accounting but drops no rows, because it runs while
// the app is writing and a row whose bytes have not landed looks exactly like a
// row whose bytes are gone. Deletion is what `removeOrphanedFiles` opts into.
TEST(CacheSyncAutomaticPass, RepairsWithoutDroppingRows) {
    fs::path tmpDir = fs::temp_directory_path() / ("mc_sync_auto_" +
        std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(tmpDir);

    CacheIndex index((tmpDir / "index.json").string());
    RangeStore store(tmpDir / "data");
    EventEmitter emitter;
    CacheSyncEngine sync(index, store, emitter);

    // One row with no bytes at all, one whose accounting overstates the disk.
    CacheEntry dead;
    dead.cacheKey = "https://example.com/dead.mp4";
    dead.url = dead.cacheKey;
    dead.totalSize = 100;
    dead.cachedBytes = 100;
    index.put(dead);

    const std::string driftedKey = "https://example.com/drifted.mp4";
    std::vector<uint8_t> bytes(40, 0x7F);
    store.writeRange(driftedKey, 0, bytes.data(), bytes.size());
    CacheEntry drifted;
    drifted.cacheKey = driftedKey;
    drifted.url = driftedKey;
    drifted.totalSize = 40;
    drifted.cachedBytes = 999;  // a lie eviction would budget against
    index.put(drifted);

    SyncResult automatic = sync.sync(/*removeOrphans=*/false, /*automatic=*/true);

    EXPECT_EQ(automatic.repairedEntries, 1);
    EXPECT_EQ(index.get(driftedKey)->cachedBytes, 40) << "the drift must be corrected";
    EXPECT_EQ(automatic.orphanedEntries.size(), 0u);
    EXPECT_TRUE(index.get(dead.cacheKey).has_value())
        << "an automatic pass must not drop a row on its own";

    // The foreground call has no such restraint.
    SyncResult manual = sync.sync(/*removeOrphans=*/false);
    EXPECT_EQ(manual.orphanedEntries.size(), 1u);
    EXPECT_FALSE(index.get(dead.cacheKey).has_value());

    fs::remove_all(tmpDir);
}

// §4.3b: Phase 2 must not reclaim the directory of a download that has written
// bytes but not yet its index row. Before the startup pass moved off the
// constructor this was unreachable by accident; now it is a real race, so the
// guard is the thing standing between an automatic sweep and a truncated file.
TEST(CacheSyncInFlightGuard, SparesDirectoriesOfInFlightDownloads) {
    fs::path tmpDir = fs::temp_directory_path() / ("mc_sync_inflight_" +
        std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(tmpDir);

    CacheIndex index((tmpDir / "index.json").string());
    RangeStore store(tmpDir / "data", StorageLayout::Hashed);
    EventEmitter emitter;
    CacheSyncEngine sync(index, store, emitter);

    // One settled entry, so the sweep runs in precise mode. Without a single
    // attributable key it falls back to the empty-dir heuristic and reclaims
    // nothing that holds data - which would make this test pass for the wrong
    // reason.
    const std::string settledKey = "https://example.com/settled.mp4";
    std::vector<uint8_t> settled(64, 0xAB);
    store.writeRange(settledKey, 0, settled.data(), settled.size());
    CacheEntry e;
    e.cacheKey = settledKey;
    e.url = settledKey;
    e.totalSize = 64;
    e.cachedBytes = 64;
    e.complete = true;
    index.put(e);

    // A download in progress: bytes on disk under its own hash dir, no index row
    // yet. Indistinguishable from an orphan by inspection alone.
    const std::string downloadingKey = "https://example.com/downloading.mp4";
    std::vector<uint8_t> bytes(32, 0xCD);
    store.writeRange(downloadingKey, 0, bytes.data(), bytes.size());
    auto dirOpt = store.exclusiveKeyDir(downloadingKey);
    ASSERT_TRUE(dirOpt.has_value());
    ASSERT_TRUE(fs::exists(*dirOpt));

    // Without the guard it is swept.
    {
        SyncResult unguarded = sync.sync(true);
        EXPECT_FALSE(fs::exists(*dirOpt))
            << "baseline: an unclaimed hash dir is exactly what Phase 2 reclaims";
        EXPECT_EQ(unguarded.removedOrphanedFiles, 1);
    }

    // With the guard it survives, even though the index still knows nothing.
    store.writeRange(downloadingKey, 0, bytes.data(), bytes.size());
    ASSERT_TRUE(fs::exists(*dirOpt));
    sync.setInFlightCacheKeysProvider([&]() { return std::vector<std::string>{downloadingKey}; });

    SyncResult guarded = sync.sync(true);
    EXPECT_TRUE(fs::exists(*dirOpt)) << "a download's bytes must survive the sweep";
    EXPECT_EQ(guarded.removedOrphanedFiles, 0);
    EXPECT_TRUE(fs::exists(*store.exclusiveKeyDir(settledKey)));

    fs::remove_all(tmpDir);
}

// §5 / the defect the default flip surfaced: a plain blob entry's range map is
// accounting, not the data, and it does not always survive a restart. Judging
// such an entry by coverage alone deletes an index row whose file is present -
// which, with onStartup now on, would have happened silently on launch.
TEST(CacheSyncPresence, KeepsPlainEntryWhoseCoverageIsLostButFileRemains) {
    fs::path tmpDir = fs::temp_directory_path() / ("mc_sync_presence_" +
        std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    fs::create_directories(tmpDir);

    CacheIndex index((tmpDir / "index.json").string());
    EventEmitter emitter;

    const std::string cacheKey = "https://example.com/blob.bin";
    std::vector<uint8_t> bytes(16, 0xEE);

    {
        RangeStore store(tmpDir / "data");
        store.writeRange(cacheKey, 0, bytes.data(), bytes.size());
        CacheEntry e;
        e.cacheKey = cacheKey;
        e.url = cacheKey;
        e.totalSize = 16;
        e.cachedBytes = 16;
        e.complete = true;
        index.put(e);
    }

    // A second store over the same directory stands in for the restart: the file
    // is there, the in-memory coverage is not.
    RangeStore reopened(tmpDir / "data");
    CacheSyncEngine sync(index, reopened, emitter);
    ASSERT_EQ(reopened.getCachedBytes(cacheKey), 0) << "precondition: coverage is cold";

    SyncResult result = sync.sync(false);

    EXPECT_EQ(result.orphanedEntries.size(), 0u)
        << "the bytes are on disk; the row describes something real";
    EXPECT_TRUE(index.get(cacheKey).has_value());

    fs::remove_all(tmpDir);
}
