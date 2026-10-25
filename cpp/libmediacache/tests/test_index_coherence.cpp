// Index persistence & coherence (design §9.6 / index-persistence doc §5):
//
// - IndexPersistMode::Through: every schedulePersist() writes the dirty
//   record(s) immediately - no debounce window.
// - IndexCoherenceConfig.readThrough: get()/has() re-read the key from the
//   shared backend, so another realm's create / update / delete is visible.
// - staleMs gates re-read frequency; a locally-dirty key always wins.
// - MediaCacheConfig.indexCoherence.shared: secondary holder - periodic
//   sweeps off (verified at the config layer via config_json parsing).
#include <gtest/gtest.h>
#include <functional>
#include <cstdint>
#include <mediacache/cache_index.h>
#include <mediacache/config_json.h>
#include <mediacache/media_cache.h>
#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <filesystem>
#include <nlohmann/json.hpp>
#include <mediacache/index_adapter.h>

using namespace mediacache;

namespace {

/** In-memory tier-1 adapter shared between two CacheIndex = two "realms". */
class SharedMemoryIndexAdapter : public IIndexAdapter {
public:
    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(m_);
        ++getEntryCalls;
        auto it = entries_.find(std::string(cacheKey));
        if (it == entries_.end()) return std::nullopt;
        return it->second;
    }
    void putEntry(std::string_view cacheKey, std::string_view recordJson) override {
        std::lock_guard<std::mutex> lk(m_);
        ++putEntryCalls;
        entries_[std::string(cacheKey)] = std::string(recordJson);
    }
    void removeEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(m_);
        entries_.erase(std::string(cacheKey));
    }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        std::lock_guard<std::mutex> lk(m_);
        for (const auto& [k, v] : entries_) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        std::lock_guard<std::mutex> lk(m_);
        return meta_.empty() ? std::nullopt : std::make_optional(meta_);
    }
    void putMeta(std::string_view json) override {
        std::lock_guard<std::mutex> lk(m_);
        meta_ = std::string(json);
    }

    bool hasEntry(const std::string& cacheKey) {
        std::lock_guard<std::mutex> lk(m_);
        return entries_.count(cacheKey) > 0;
    }
    size_t entryCount() {
        std::lock_guard<std::mutex> lk(m_);
        return entries_.size();
    }

    std::atomic<int> getEntryCalls{0};
    std::atomic<int> putEntryCalls{0};

private:
    std::mutex m_;
    std::unordered_map<std::string, std::string> entries_;
    std::string meta_;
};

CacheEntry makeEntry(const std::string& cacheKey, int64_t cachedBytes = 1000) {
    CacheEntry e;
    e.cacheKey = cacheKey;
    e.url = "https://example.com/" + cacheKey;
    e.totalSize = 5000;
    e.cachedBytes = cachedBytes;
    e.createdAt = 1000000;
    e.lastAccessedAt = 1000000;
    return e;
}

/**
 * Configure a realm as the eviction owner of a shared index: `readThrough`
 * without `shared`, per IndexCoherenceConfig and §5.7 of the persistence doc.
 *
 * Every realm sharing an index carries one of the two flags - the owner this
 * one, the others `shared` (which implies `readThrough`) - and `MediaCache`
 * always sets one. The writing realm in the tests below needs it because those
 * same flags are what stop CacheIndex telling the adapter "this is every entry
 * there is", which on a shared store is false and licenses the backend to
 * discard the other realm's records. Left unconfigured, the writer claims the
 * whole set as if it owned the store alone.
 */
void makeEvictionOwner(CacheIndex& idx) {
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    idx.setCoherenceConfig(coh);
}

}  // namespace

// ─── IndexPersistMode::Through ───────────────────────────────

TEST(IndexPersistThrough, MutationPersistsImmediatelyWithoutDebounce) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex idx(adapter);
    IndexPersistConfig cfg;
    cfg.mode = IndexPersistMode::Through;
    idx.setPersistConfig(cfg);

    idx.put(makeEntry("a"));
    idx.schedulePersist();
    // No sleep, no persist(): the record must already be in the adapter.
    EXPECT_TRUE(adapter->hasEntry("a"));

    idx.remove("a");
    idx.schedulePersist();
    EXPECT_FALSE(adapter->hasEntry("a"));
}

TEST(IndexPersistThrough, CoalescedDefaultDoesNotWriteSynchronously) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex idx(adapter);
    // Default mode is Auto ⇒ coalesced (persistence doc §5.3): a long debounce
    // window means nothing lands synchronously.
    IndexPersistConfig cfg;
    cfg.debounceMs = 60'000;
    cfg.maxDelayMs = 60'000;
    cfg.maxBatch = 1'000'000;
    idx.setPersistConfig(cfg);

    idx.put(makeEntry("a"));
    idx.schedulePersist();
    EXPECT_FALSE(adapter->hasEntry("a"));

    idx.persist();  // explicit flush is the durability point
    // Asserted by reloading rather than by looking for a record, because
    // `persist()` is a checkpoint: it consolidates the entries into the meta doc
    // and drops the records that copy supersedes. Durability is the claim here,
    // not the layout it lands in.
    CacheIndex reloaded(adapter);
    reloaded.load();
    EXPECT_TRUE(reloaded.has("a"));
}

// ─── Read-through: cross-realm visibility ────────────────────

TEST(IndexCoherence, ReadThroughSeesCrossRealmCreate) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmA(adapter);
    CacheIndex realmB(adapter);
    makeEvictionOwner(realmA);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    realmB.setCoherenceConfig(coh);
    realmB.load();  // starts empty

    realmA.put(makeEntry("song"));
    realmA.persist();

    EXPECT_TRUE(realmB.has("song"));
    auto got = realmB.get("song");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->url, "https://example.com/song");
}

TEST(IndexCoherence, ReadThroughSeesCrossRealmUpdate) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmA(adapter);
    CacheIndex realmB(adapter);
    makeEvictionOwner(realmA);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    realmB.setCoherenceConfig(coh);

    realmA.put(makeEntry("song", 1000));
    realmA.persist();
    realmB.load();
    EXPECT_EQ(realmB.get("song")->cachedBytes, 1000);

    realmA.put(makeEntry("song", 4000));
    realmA.persist();
    EXPECT_EQ(realmB.get("song")->cachedBytes, 4000);
}

TEST(IndexCoherence, ReadThroughSeesCrossRealmDeleteAndDropsLocal) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmA(adapter);
    CacheIndex realmB(adapter);
    makeEvictionOwner(realmA);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    realmB.setCoherenceConfig(coh);

    realmA.put(makeEntry("song"));
    realmA.persist();
    realmB.load();
    ASSERT_TRUE(realmB.has("song"));

    realmA.remove("song");
    realmA.persist();

    EXPECT_FALSE(realmB.get("song").has_value());
    EXPECT_FALSE(realmB.has("song"));
    // The drop is NOT re-persisted as a local removal - the other realm
    // already deleted the record; B has nothing pending.
    realmB.persist();
    EXPECT_FALSE(adapter->hasEntry("song"));
}

TEST(IndexCoherence, LocallyDirtyKeyWinsOverBackend) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmA(adapter);
    CacheIndex realmB(adapter);
    makeEvictionOwner(realmA);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    realmB.setCoherenceConfig(coh);

    realmA.put(makeEntry("song", 1000));
    realmA.persist();
    realmB.load();

    // B mutates locally but has not flushed - its copy is newer than the store.
    realmB.put(makeEntry("song", 9999));
    EXPECT_EQ(realmB.get("song")->cachedBytes, 9999);
}

TEST(IndexCoherence, AdoptedParentKeepsLocalPackedChunkTable) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmA(adapter);
    CacheIndex realmB(adapter);
    makeEvictionOwner(realmA);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    realmB.setCoherenceConfig(coh);

    auto parent = makeEntry("video");
    parent.evictionGranularity = "chunk";
    realmA.put(parent);
    realmA.persist();
    realmB.load();

    // B tracks chunks locally (un-flushed table); A bumps the parent record.
    realmB.update("video", [](CacheEntry& e) {
        ChunkMeta m;
        m.offset = 0;
        m.length = 100;
        e.chunks["0-100"] = m;
    });
    realmB.persist();  // flush so the key is no longer dirty (refresh runs)

    realmA.put(makeEntry("video", 4242));
    realmA.persist();

    auto got = realmB.get("video");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->cachedBytes, 4242);           // adopted the backend copy…
    EXPECT_EQ(got->chunks.count("0-100"), 1u);   // …but kept the local table
}

// ─── staleMs gating ──────────────────────────────────────────

TEST(IndexCoherence, StaleMsSkipsFreshKeys) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmB(adapter);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    coh.staleMs = 60'000;  // one consult per key per minute
    realmB.setCoherenceConfig(coh);

    adapter->getEntryCalls = 0;
    realmB.get("k");
    realmB.get("k");
    realmB.get("k");
    EXPECT_EQ(adapter->getEntryCalls.load(), 1);

    // staleMs = 0 ⇒ every read consults.
    coh.staleMs = 0;
    realmB.setCoherenceConfig(coh);
    adapter->getEntryCalls = 0;
    realmB.get("k");
    realmB.get("k");
    EXPECT_EQ(adapter->getEntryCalls.load(), 2);
}

TEST(IndexCoherence, ReadThroughOffIsMemoryOnly) {
    auto adapter = std::make_shared<SharedMemoryIndexAdapter>();
    CacheIndex realmB(adapter);  // no coherence config

    adapter->getEntryCalls = 0;
    realmB.get("k");
    realmB.has("k");
    EXPECT_EQ(adapter->getEntryCalls.load(), 0);
}

// ─── Config JSON parsing (persistence + coherence groups) ────

TEST(IndexCoherenceConfigJson, ParsesBothGroups) {
    MediaCacheConfig cfg;
    std::string err;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({
        "indexPersistence": { "mode": "through", "debounceMs": 50,
                              "maxDelayMs": 500, "maxBatch": 64 },
        "indexCoherence": { "shared": true, "readThrough": true, "staleMs": 2000 }
    })", cfg, &err)) << err;

    EXPECT_EQ(cfg.indexPersistence.mode, IndexPersistMode::Through);
    EXPECT_EQ(cfg.indexPersistence.debounceMs, 50);
    EXPECT_EQ(cfg.indexPersistence.maxDelayMs, 500);
    EXPECT_EQ(cfg.indexPersistence.maxBatch, 64);
    EXPECT_TRUE(cfg.indexCoherence.shared);
    EXPECT_TRUE(cfg.indexCoherence.readThrough);
    EXPECT_EQ(cfg.indexCoherence.staleMs, 2000);
}

TEST(IndexCoherenceConfigJson, DefaultsWhenAbsent) {
    MediaCacheConfig cfg;
    std::string err;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"basePath": "/tmp/x"})", cfg, &err)) << err;

    EXPECT_EQ(cfg.indexPersistence.mode, IndexPersistMode::Auto);
    EXPECT_EQ(cfg.indexPersistence.debounceMs, 100);
    EXPECT_FALSE(cfg.indexCoherence.shared);
    EXPECT_FALSE(cfg.indexCoherence.readThrough);
    EXPECT_EQ(cfg.indexCoherence.staleMs, 0);
}

TEST(IndexCoherenceConfigJson, ParsesSyncRemoveOrphanedFiles) {
    MediaCacheConfig cfg;
    std::string err;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({
        "sync": { "onStartup": true, "removeOrphanedFiles": false }
    })", cfg, &err)) << err;

    EXPECT_TRUE(cfg.sync.onStartup);
    EXPECT_FALSE(cfg.sync.removeOrphanedFiles);
}


// ─── Read-through across two adapter *instances* on one directory ────────────
//
// The tests above hand both realms the same `shared_ptr` adapter, which is the
// in-process case. Every SDK does the opposite: two `MediaCache.create()` calls
// with the same name build two `FilesystemIndexAdapter` objects over one
// directory, sharing bytes on disk and nothing in memory. That is the shape
// that broke - `examples/rn`'s `index-coherence-readthrough` op - so it gets a
// test at this level rather than only in a device suite.

namespace {

std::string entryRecordJson(const std::string& cacheKey) {
    return nlohmann::json{{"cacheKey", cacheKey},
                          {"url", "https://example.com/" + cacheKey},
                          {"size", 1},
                          {"complete", true}}
        .dump();
}

}  // namespace

TEST(IndexCoherenceFilesystem, ReaderFollowsWriterCompactionAcrossInstances) {
    namespace fs = std::filesystem;
    const auto dir = fs::temp_directory_path() / "mc_index_coherence_twoinstance";
    fs::remove_all(dir);
    fs::create_directories(dir);

    const std::string indexPath = (dir / "index.json").string();
    auto writer = std::make_shared<FilesystemIndexAdapter>(indexPath);
    auto reader = std::make_shared<FilesystemIndexAdapter>(indexPath);

    // The reader is read-through, so it must be told other writers exist.
    reader->setFollowsExternalWrites(true);

    // Reader looks first and finds nothing. Before the fix this is the call
    // that froze its idea of the current generation at 0.
    EXPECT_FALSE(reader->getEntry("song").has_value());

    // The writer compacts - a realm that believes it owns the store alone does
    // exactly this on a full-snapshot flush. Generation moves 0 -> 1.
    writer->replaceAll({{"song", entryRecordJson("song")}});

    auto found = reader->getEntry("song");
    ASSERT_TRUE(found.has_value())
        << "reader is stranded on the generation it first observed";
    EXPECT_NE(found->find("https://example.com/song"), std::string::npos);

    // And a second compaction is followed too, not just the first.
    writer->replaceAll({{"song", entryRecordJson("song")},
                        {"other", entryRecordJson("other")}});
    EXPECT_TRUE(reader->getEntry("other").has_value());

    // A key genuinely absent still reads as absent, which is what read-through
    // turns into a cross-realm delete - the fix must not make everything visible.
    EXPECT_FALSE(reader->getEntry("never-written").has_value());

    fs::remove_all(dir);
}

TEST(IndexCoherenceFilesystem, ReadThroughSurvivesAnUnconfiguredWriterAcrossInstances) {
    namespace fs = std::filesystem;
    const auto dir = fs::temp_directory_path() / "mc_index_coherence_unconfigured_writer";
    fs::remove_all(dir);
    fs::create_directories(dir);

    const std::string indexPath = (dir / "index.json").string();
    CacheIndex writer(std::make_shared<FilesystemIndexAdapter>(indexPath));
    CacheIndex reader(std::make_shared<FilesystemIndexAdapter>(indexPath));

    // The writer is deliberately left unconfigured, so it believes it owns the
    // store alone and its flush claims the whole set - which compacts into a
    // new generation. Every realm sharing an index is supposed to declare a
    // coherence flag; this is the test for what happens when one does not.
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    reader.setCoherenceConfig(coh);
    writer.load();
    reader.load();

    EXPECT_FALSE(reader.has("song"));

    writer.put(makeEntry("song"));
    writer.persist();

    EXPECT_TRUE(reader.has("song"))
        << "reader is stranded on the generation it observed before the compaction";
    auto got = reader.get("song");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->url, "https://example.com/song");

    // A cross-realm delete must still read as one, rather than every miss now
    // being explained away as a stale generation.
    writer.remove("song");
    writer.persist();
    EXPECT_FALSE(reader.has("song"));

    fs::remove_all(dir);
}
