// Cold-load snapshot — native-index-load-and-sqlite-design.md §A.
//
// The index stores one record per entry, so loading it opens one file per entry.
// A full-snapshot flush additionally writes every entry as one consolidated
// `entries` array inside the meta doc, and `load()` reads that instead of
// walking the directory.
//
// The array is a disposable read accelerator, not a second source of truth. Two
// invariants keep it honest, and most of what follows tests one of them:
//
//   1. It is only ever written at the moment it is known to be accurate (the end
//      of a full snapshot, which authors the store to mirror `entries_`).
//   2. It is retracted BEFORE any write that would contradict it, so a crash can
//      never strand `snapshotValid: true` beside a newer record.
//
// Everything else — a torn meta doc, a legacy layout, an ineligible adapter, a
// half-parseable array — has to degrade to the directory walk, which is what the
// index did before any of this existed.

#include <gtest/gtest.h>

#include <atomic>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include <mediacache/cache_index.h>
#include <mediacache/logging.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

/**
 * In-memory adapter that records what the core asked it to do. Follows the
 * `SharedMemoryIndexAdapter` pattern in test_index_coherence.cpp, with two
 * additions this file needs: an `iterate()` counter (the walk is the thing being
 * avoided, so it has to be observable) and an ordered call log (the retraction
 * ordering in invariant 2 is a sequence, not a state).
 */
class SpyIndexAdapter : public IIndexAdapter {
public:
    std::optional<std::string> getEntry(std::string_view key) override {
        std::lock_guard<std::mutex> lk(m_);
        auto it = entries_.find(std::string(key));
        if (it == entries_.end()) return std::nullopt;
        return it->second;
    }
    void putEntry(std::string_view key, std::string_view recordJson) override {
        std::lock_guard<std::mutex> lk(m_);
        entries_[std::string(key)] = std::string(recordJson);
        calls_.push_back("putEntry");
    }
    void removeEntry(std::string_view key) override {
        std::lock_guard<std::mutex> lk(m_);
        entries_.erase(std::string(key));
        calls_.push_back("removeEntry");
    }
    void iterate(const std::function<void(std::string_view, std::string_view)>& fn) override {
        std::vector<std::pair<std::string, std::string>> copy;
        {
            std::lock_guard<std::mutex> lk(m_);
            ++iterateCalls;
            calls_.push_back("iterate");
            copy.assign(entries_.begin(), entries_.end());
        }
        for (const auto& [k, v] : copy) fn(k, v);
    }
    std::optional<std::string> getMeta() override {
        std::lock_guard<std::mutex> lk(m_);
        if (meta_.empty()) return std::nullopt;
        return meta_;
    }
    void putMeta(std::string_view json) override {
        std::lock_guard<std::mutex> lk(m_);
        meta_ = std::string(json);
        calls_.push_back(meta_.find("\"snapshotValid\":true") != std::string::npos
                             ? "putMeta:snapshot"
                             : "putMeta:bare");
    }

    // Tier 2, so the granular-chunks gate can be exercised for real.
    void putChunk(std::string_view parentKey, std::string_view chunkId,
                  std::string_view chunkJson) override {
        std::lock_guard<std::mutex> lk(m_);
        chunks_[std::string(parentKey)][std::string(chunkId)] = std::string(chunkJson);
    }
    void removeChunk(std::string_view parentKey, std::string_view chunkId) override {
        std::lock_guard<std::mutex> lk(m_);
        chunks_[std::string(parentKey)].erase(std::string(chunkId));
    }
    void removeChunks(std::string_view parentKey) override {
        std::lock_guard<std::mutex> lk(m_);
        chunks_.erase(std::string(parentKey));
    }
    void iterateChunks(const std::function<void(std::string_view, std::string_view,
                                                std::string_view)>& fn) override {
        std::unordered_map<std::string, std::unordered_map<std::string, std::string>> copy;
        {
            std::lock_guard<std::mutex> lk(m_);
            copy = chunks_;
        }
        for (const auto& [p, byId] : copy)
            for (const auto& [id, json] : byId) fn(p, id, json);
    }

    Caps caps() const override { return caps_; }

    std::string meta() const {
        std::lock_guard<std::mutex> lk(m_);
        return meta_;
    }
    void setMeta(std::string json) {
        std::lock_guard<std::mutex> lk(m_);
        meta_ = std::move(json);
    }
    std::vector<std::string> calls() const {
        std::lock_guard<std::mutex> lk(m_);
        return calls_;
    }
    void resetCalls() {
        std::lock_guard<std::mutex> lk(m_);
        calls_.clear();
        iterateCalls = 0;
    }
    size_t entryCount() const {
        std::lock_guard<std::mutex> lk(m_);
        return entries_.size();
    }

    std::atomic<int> iterateCalls{0};
    Caps caps_{};

private:
    mutable std::mutex m_;
    std::unordered_map<std::string, std::string> entries_;
    std::unordered_map<std::string, std::unordered_map<std::string, std::string>> chunks_;
    std::string meta_;
    std::vector<std::string> calls_;
};

CacheEntry makeEntry(const std::string& key, int64_t cachedBytes = 1000) {
    CacheEntry e;
    e.key = key;
    e.url = "https://example.com/" + key;
    e.totalSize = 5000;
    e.cachedBytes = cachedBytes;
    e.createdAt = 1'000'000;
    e.lastAccessedAt = 2'000'000;
    return e;
}

/** Index of the first occurrence of `what` in a call log, or -1. */
int indexOf(const std::vector<std::string>& calls, const std::string& what) {
    for (size_t i = 0; i < calls.size(); ++i)
        if (calls[i] == what) return static_cast<int>(i);
    return -1;
}

bool metaHasSnapshot(const std::string& meta) {
    return meta.find("\"snapshotValid\":true") != std::string::npos;
}

/** A CacheIndex whose flushes land immediately, so tests need no timers. */
void makeWritesImmediate(CacheIndex& idx) {
    IndexPersistConfig cfg;
    cfg.mode = IndexPersistMode::Through;
    idx.setPersistConfig(cfg);
}

/**
 * Mutate and flush as a delta. `put()` only marks the key dirty — the owning
 * MediaCache drives the flush — so a test that wants the write to reach the
 * adapter has to ask, and `Through` mode makes it land synchronously.
 */
void putAsDelta(CacheIndex& idx, const CacheEntry& e) {
    idx.put(e);
    idx.schedulePersist();
}

}  // namespace

// ── Invariant 1: written when accurate, read instead of the walk ────────────

TEST(IndexSnapshot, FullFlushWritesTheConsolidatedCopy) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.persist();

    EXPECT_TRUE(metaHasSnapshot(adapter->meta()));
    // A duplicate, not a replacement: the per-entry records remain the store.
    EXPECT_EQ(adapter->entryCount(), 2u);
}

TEST(IndexSnapshot, LoadFromSnapshotSkipsTheWalkEntirely) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("a", 111));
        writer.put(makeEntry("b", 222));
        writer.persist();
    }

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();

    EXPECT_EQ(adapter->iterateCalls.load(), 0) << "the per-entry walk should not have run";
    ASSERT_TRUE(reader.get("a").has_value());
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
    EXPECT_EQ(reader.get("b")->cachedBytes, 222);
    EXPECT_EQ(reader.getAll().size(), 2u);
}

TEST(IndexSnapshot, SnapshotCarriesEveryFieldTheWalkWouldHave) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheEntry rich = makeEntry("rich", 4321);
    rich.etag = "\"abc123\"";
    rich.tags = {"album", "offline"};
    rich.pinned = true;
    rich.accessCount = 9;
    rich.expiresAt = 7'777'777;
    rich.complete = true;
    {
        CacheIndex writer(adapter);
        writer.put(rich);
        writer.persist();
    }

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();
    ASSERT_EQ(adapter->iterateCalls.load(), 0);

    auto got = reader.get("rich");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->etag, "\"abc123\"");
    EXPECT_EQ(got->tags, std::vector<std::string>({"album", "offline"}));
    EXPECT_TRUE(got->pinned);
    EXPECT_EQ(got->accessCount, 9);
    EXPECT_EQ(got->expiresAt, 7'777'777);
    EXPECT_TRUE(got->complete);
    EXPECT_EQ(got->cachedBytes, 4321);
}

TEST(IndexSnapshot, LastActiveAtSurvivesAlongsideTheSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("a"));
        writer.setLastActiveAt(1'234'567);
        writer.persist();
    }

    CacheIndex reader(adapter);
    reader.load();
    // The idle-decay sweep reads this; losing it silently changes what evicts.
    EXPECT_EQ(reader.lastActiveAt(), 1'234'567);
}

TEST(IndexSnapshot, RemovedEntryIsAbsentFromTheSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("keep"));
        writer.put(makeEntry("drop"));
        writer.persist();
        writer.remove("drop");
        writer.persist();  // full flush → snapshot rewritten without it
    }

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();
    ASSERT_EQ(adapter->iterateCalls.load(), 0);

    EXPECT_TRUE(reader.has("keep"));
    EXPECT_FALSE(reader.has("drop")) << "a deleted entry must not resurrect from the snapshot";
    EXPECT_EQ(reader.getAll().size(), 1u);
}

// ── Invariant 2: retracted before anything that contradicts it ──────────────

TEST(IndexSnapshot, DeltaRetractsTheSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();
    ASSERT_TRUE(metaHasSnapshot(adapter->meta()));

    putAsDelta(idx, makeEntry("b"));  // Through mode → the delta lands now

    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
    // Dropped rather than merely flagged, so the space comes back too.
    EXPECT_EQ(adapter->meta().find("\"entries\""), std::string::npos);
}

TEST(IndexSnapshot, RetractionIsWrittenBeforeTheRecordsItContradicts) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();
    ASSERT_TRUE(metaHasSnapshot(adapter->meta()));

    adapter->resetCalls();
    putAsDelta(idx, makeEntry("b"));

    // This ordering is the whole reason a crash cannot strand a valid-looking
    // snapshot beside a newer record. Retracting afterwards would leave exactly
    // that window, and the resulting load would silently prefer stale metadata —
    // so this asserts a sequence, not just an end state.
    auto calls = adapter->calls();
    const int retraction = indexOf(calls, "putMeta:bare");
    const int record = indexOf(calls, "putEntry");
    ASSERT_GE(retraction, 0) << "expected the snapshot to be retracted";
    ASSERT_GE(record, 0) << "expected the changed record to be written";
    EXPECT_LT(retraction, record) << "the retraction must precede the record it invalidates";
}

TEST(IndexSnapshot, RetractedSnapshotMakesTheNextLoadWalk) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 111));
        writer.persist();
        putAsDelta(writer, makeEntry("b", 222));  // retracts the snapshot
    }

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();

    EXPECT_GT(adapter->iterateCalls.load(), 0) << "without a snapshot the walk must run";
    // And the delta is not lost by falling back.
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("b")->cachedBytes, 222);
    EXPECT_EQ(reader.getAll().size(), 2u);
}

TEST(IndexSnapshot, RepeatedDeltasRetractOnlyOnce) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();

    adapter->resetCalls();
    for (int i = 0; i < 5; ++i) putAsDelta(idx, makeEntry("k" + std::to_string(i)));

    // Once the flag is down there is nothing left to retract, so the meta doc
    // must not be rewritten on every subsequent flush.
    auto calls = adapter->calls();
    int metaWrites = 0;
    for (const auto& c : calls)
        if (c.rfind("putMeta", 0) == 0) ++metaWrites;
    EXPECT_EQ(metaWrites, 1) << "retraction should cost one meta write per snapshot, not per flush";
}

// ── Eligibility gates ───────────────────────────────────────────────────────

TEST(IndexSnapshot, SharedIndexWritesNoSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;
    idx.setCoherenceConfig(coh);

    idx.put(makeEntry("a"));
    idx.persist();

    // Another realm writes these same records; a snapshot we trusted on load
    // would mask their creates, updates and deletes.
    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
}

TEST(IndexSnapshot, ReadThroughWritesNoSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    idx.setCoherenceConfig(coh);

    idx.put(makeEntry("a"));
    idx.persist();

    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
}

TEST(IndexSnapshot, GranularChunkAdapterWritesNoSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    adapter->caps_.granularChunks = true;
    CacheIndex idx(adapter);

    CacheEntry parent = makeEntry("video");
    parent.evictionGranularity = "chunk";
    idx.put(parent);
    idx.persist();

    // Tier-2 parents persist chunks-stripped, so a snapshot built from those
    // records would silently lose every chunk table.
    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
}

TEST(IndexSnapshot, IneligibleReaderIgnoresAnExistingSnapshotAndWalks) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);  // eligible: writes a snapshot
        writer.put(makeEntry("a", 111));
        writer.persist();
        ASSERT_TRUE(metaHasSnapshot(adapter->meta()));
    }

    adapter->resetCalls();
    CacheIndex reader(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;  // now another realm may be writing
    reader.setCoherenceConfig(coh);
    reader.load();

    EXPECT_GT(adapter->iterateCalls.load(), 0) << "a shared reader must not trust a snapshot";
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
}

TEST(IndexSnapshot, IneligibleReaderStillRetractsTheStaleSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("a"));
        writer.persist();
    }

    CacheIndex reader(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;
    reader.setCoherenceConfig(coh);
    makeWritesImmediate(reader);
    reader.load();
    putAsDelta(reader, makeEntry("b"));

    // It was never trusted, but leaving it on disk would leave a stale copy for
    // some later eligible reader to believe.
    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
}

// ── Degradation: everything unusable must fall back to the walk ─────────────

TEST(IndexSnapshot, LegacyMonolithicMetaIsStillOverlaidByTheWalk) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("a", 999));  // authoritative per-entry record
        writer.persist();
    }

    // A pre-granular build wrote entries into the meta doc with no
    // `snapshotValid`. That says nothing about whether per-entry records also
    // exist, so it is a partial and the walk still has to run and win.
    adapter->setMeta(
        R"({"lastActiveAt":5,"entries":[{"key":"a","url":"https://example.com/a",)"
        R"("cachedBytes":1,"totalSize":5000,"createdAt":1,"lastAccessedAt":1}]})");

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();

    EXPECT_GT(adapter->iterateCalls.load(), 0) << "a legacy doc must not suppress the walk";
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 999) << "the per-entry record is authoritative";
}

TEST(IndexSnapshot, UnparseableMetaFallsBackToTheWalk) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("a", 777));
        writer.persist();
    }

    // Truncated mid-array, which is what a torn write looks like.
    std::string torn = adapter->meta().substr(0, adapter->meta().size() / 2);
    adapter->setMeta(torn);

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();

    EXPECT_GT(adapter->iterateCalls.load(), 0);
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 777) << "the records still hold the truth";
}

TEST(IndexSnapshot, HalfParseableSnapshotLeavesNoPhantomEntries) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    std::string ghostRecord;
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("real"));
        writer.put(makeEntry("ghost"));
        writer.persist();
        // Taken from the serializer rather than hand-written: `jsonToEntry`
        // requires ten fields via `at()`, so a hand-rolled record throws on the
        // first field it lacks — which would make this test pass without ever
        // reaching the second element it is actually about.
        ghostRecord = adapter->getEntry("ghost").value_or("");
        ASSERT_FALSE(ghostRecord.empty());
    }
    // Ghost now exists ONLY in the snapshot, so if it survives the load it can
    // only have come from there.
    adapter->removeEntry("ghost");

    // First element is a real record and parses; the second is not an object at
    // all and throws. Staging the array and committing it only once whole is
    // what stops ghost surviving: with the snapshot then unusable we fall
    // through to the walk, which overlays what it finds but cannot know to
    // *remove* a stray — and a stray describes bytes no payload backs, counted
    // against the budget forever.
    adapter->setMeta(R"({"lastActiveAt":5,"snapshotValid":true,"entries":[)" + ghostRecord +
                     R"(,42]})");

    CacheIndex reader(adapter);
    reader.load();

    EXPECT_FALSE(reader.has("ghost")) << "a partially parsed snapshot must contribute nothing";
    EXPECT_TRUE(reader.has("real")) << "and the walk must still recover the real records";
    EXPECT_EQ(reader.getAll().size(), 1u);
}

TEST(IndexSnapshot, EmptyIndexRoundTripsWithoutClaimingEntries) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.persist();
    }

    adapter->resetCalls();
    CacheIndex reader(adapter);
    reader.load();

    EXPECT_TRUE(reader.getAll().empty());
}

// ── Observability ───────────────────────────────────────────────────────────

namespace {

struct LoadRecord {
    std::string mode;
    bool found = false;
};

/** Captures the `mode` field of the first index.loaded record. */
class LoadModeSink {
public:
    static void callback(int, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<LoadModeSink*>(userData);
        if (event == nullptr || std::string(event) != MC_LOG_EVENT_INDEX_LOADED) return;
        if (self->rec.found) return;
        for (int i = 0; i < count; ++i) {
            if (fields[i].key != nullptr && std::string(fields[i].key) == "mode" &&
                fields[i].type == MC_FIELD_STR && fields[i].s != nullptr) {
                self->rec.mode = fields[i].s;
                self->rec.found = true;
            }
        }
    }
    LoadRecord rec;
};

log::Logger makeLogger(log::LogTarget& target, LoadModeSink& sink) {
    target.setSink(&LoadModeSink::callback, &sink);
    target.setLevel(MC_LOG_TRACE);
    return log::Logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));
}

}  // namespace

TEST(IndexSnapshot, LoadReportsSnapshotModeInTheLog) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.put(makeEntry("a"));
        writer.persist();
    }

    LoadModeSink sink;
    log::LogTarget target;
    CacheIndex reader(adapter);
    reader.setLog(makeLogger(target, sink));
    reader.load();

    // Without this the win is only inferrable from a duration, which says
    // nothing about *why* a load was slow.
    ASSERT_TRUE(sink.rec.found) << "index.loaded should carry a mode";
    EXPECT_EQ(sink.rec.mode, "snapshot");
}

TEST(IndexSnapshot, LoadReportsScanModeInTheLog) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a"));
        writer.persist();
        putAsDelta(writer, makeEntry("b"));  // retracts
    }

    LoadModeSink sink;
    log::LogTarget target;
    CacheIndex reader(adapter);
    reader.setLog(makeLogger(target, sink));
    reader.load();

    ASSERT_TRUE(sink.rec.found);
    EXPECT_EQ(sink.rec.mode, "scan");
}

// ── Filesystem adapter: the default, and the atomic meta write ─────────────

class IndexSnapshotFsTest : public ::testing::Test {
protected:
    fs::path dir_;
    std::string indexPath_;

    void SetUp() override {
        dir_ = fs::temp_directory_path() / "mc_index_snapshot_fs";
        fs::remove_all(dir_);
        fs::create_directories(dir_);
        indexPath_ = (dir_ / "index.json").string();
    }
    void TearDown() override { fs::remove_all(dir_); }

    std::string readMeta() const {
        std::ifstream in(indexPath_);
        return std::string((std::istreambuf_iterator<char>(in)),
                           std::istreambuf_iterator<char>());
    }
    int countEntryFiles() const {
        int n = 0;
        std::error_code ec;
        for (auto it = fs::directory_iterator(dir_ / "entries", ec);
             !ec && it != fs::directory_iterator(); it.increment(ec))
            if (it->path().extension() == ".json") ++n;
        return n;
    }
};

TEST_F(IndexSnapshotFsTest, DefaultAdapterRoundTripsThroughTheSnapshot) {
    {
        CacheIndex writer(indexPath_);
        writer.put(makeEntry("a", 111));
        writer.put(makeEntry("b", 222));
        writer.persist();
    }
    EXPECT_TRUE(metaHasSnapshot(readMeta()));
    EXPECT_EQ(countEntryFiles(), 2) << "the records stay authoritative";

    CacheIndex reader(indexPath_);
    reader.load();
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
    EXPECT_EQ(reader.getAll().size(), 2u);
}

TEST_F(IndexSnapshotFsTest, MetaWriteLeavesNoTempFileBehind) {
    CacheIndex idx(indexPath_);
    idx.put(makeEntry("a"));
    idx.persist();

    // putMeta writes a sibling temp and renames it over the target, so the temp
    // must never survive the call — and must never be mistaken for a record.
    EXPECT_FALSE(fs::exists(indexPath_ + ".tmp"));
    EXPECT_EQ(countEntryFiles(), 1);
}

TEST_F(IndexSnapshotFsTest, DeletingTheSnapshotOnlyCostsTheWalk) {
    {
        CacheIndex writer(indexPath_);
        writer.put(makeEntry("a", 555));
        writer.put(makeEntry("b", 666));
        writer.persist();
    }

    // The consolidated copy is disposable by design; deleting it is the
    // strongest form of "distrusted" and must not lose an entry.
    fs::remove(indexPath_);

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.getAll().size(), 2u);
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("b")->cachedBytes, 666);
}

TEST_F(IndexSnapshotFsTest, SurvivesAcrossThreeGenerationsOfProcess) {
    {
        CacheIndex a(indexPath_);
        a.put(makeEntry("one", 1));
        a.persist();
    }
    {
        CacheIndex b(indexPath_);
        b.load();
        b.put(makeEntry("two", 2));
        b.persist();
    }
    {
        CacheIndex c(indexPath_);
        c.load();
        EXPECT_EQ(c.getAll().size(), 2u);
        ASSERT_TRUE(c.get("one").has_value());
        ASSERT_TRUE(c.get("two").has_value());
        EXPECT_EQ(c.get("one")->cachedBytes, 1);
        EXPECT_EQ(c.get("two")->cachedBytes, 2);
    }
}

TEST_F(IndexSnapshotFsTest, DisposeFlushDoesNotStrandAValidLookingSnapshot) {
    {
        CacheIndex writer(indexPath_);
        writer.put(makeEntry("a", 111));
        writer.persist();
        // A coalesced change with no explicit persist: the destructor's final
        // flush is a delta, so it must retract rather than leave the snapshot
        // claiming to describe a state that no longer exists.
        writer.put(makeEntry("a", 999));
        writer.schedulePersist();
    }

    CacheIndex reader(indexPath_);
    reader.load();
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 999) << "the newer value must win";
}
