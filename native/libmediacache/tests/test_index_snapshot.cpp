// Checkpoint-plus-delta — native-index-load-and-sqlite-design.md §A.
//
// A *checkpoint* writes every entry as one consolidated `entries` array in the
// meta doc and then drops the per-entry records, which that array supersedes.
// Later flushes write only changed records back as files, so what is on disk is
// the *tail* of changes since the checkpoint. `load()` takes the array as its
// base and overlays that tail.
//
// Writes stay O(changed) — the property the per-entry layout exists for — while
// the steady-state footprint is one file plus the tail instead of one file per
// entry (a measured 39MB of 4KiB blocks for ~4.9MB of JSON at 10k entries).
//
// Three invariants carry the safety, and most of what follows tests one:
//
//   1. Reclamation happens LAST, after the snapshot is durable. By then every
//      surviving record agrees with the snapshot it would be overlaid on, so an
//      interrupted prune costs disk and never correctness.
//   2. A flush carrying removals is promoted to a checkpoint. A removal cannot
//      be expressed in the tail — no record is left to say "gone" — so the key
//      would otherwise resurrect from the snapshot.
//   3. When checkpointing is unavailable (shared realm, read-through, tier-2
//      adapter) the original layout is kept exactly: every record on disk, no
//      snapshot, nothing pruned.

#include <gtest/gtest.h>

#include <atomic>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <nlohmann/json.hpp>

#include <mediacache/cache_index.h>
#include <mediacache/logging.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

/**
 * In-memory adapter that records what the core asked it to do. Follows the
 * `SharedMemoryIndexAdapter` pattern in test_index_coherence.cpp, plus what this
 * file needs: counters for the walk and the prune, an ordered call log (step
 * ordering is a sequence, not a state), and two fault injections for the crash
 * windows.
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
        if (failPrune) return;  // simulates an interrupted / failed reclaim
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
            recordsYielded += static_cast<int>(copy.size());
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
        if (failPutMetaOnce) {
            failPutMetaOnce = false;
            throw std::runtime_error("simulated meta write failure");
        }
        meta_ = std::string(json);
        calls_.push_back(meta_.find("\"snapshotValid\":true") != std::string::npos
                             ? "putMeta:snapshot"
                             : "putMeta:bare");
    }
    bool clearEntries() override {
        std::lock_guard<std::mutex> lk(m_);
        ++clearEntriesCalls;
        if (failPrune) return false;  // forces the core's key-by-key fallback
        entries_.clear();
        calls_.push_back("clearEntries");
        return true;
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
        recordsYielded = 0;
        clearEntriesCalls = 0;
    }
    size_t recordCount() const {
        std::lock_guard<std::mutex> lk(m_);
        return entries_.size();
    }

    std::atomic<int> iterateCalls{0};
    std::atomic<int> recordsYielded{0};
    std::atomic<int> clearEntriesCalls{0};
    std::atomic<bool> failPrune{false};
    std::atomic<bool> failPutMetaOnce{false};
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

// ── The checkpoint: consolidate, then drop what it superseded ──────────────

TEST(IndexSnapshot, CheckpointWritesTheSnapshotAndDropsTheRecords) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.persist();

    EXPECT_TRUE(metaHasSnapshot(adapter->meta()));
    // The whole point: the per-entry records are gone, not duplicated. This is
    // the 39MB-of-blocks-for-4.9MB-of-JSON problem the design set out to fix.
    EXPECT_EQ(adapter->recordCount(), 0u);
}

TEST(IndexSnapshot, ReclamationHappensAfterTheSnapshotIsDurable) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    idx.put(makeEntry("a"));
    adapter->resetCalls();
    idx.persist();

    // Ordering is the safety argument, so it is asserted as a sequence. Pruning
    // before publishing would leave a window where a crash loses every change
    // since the previous checkpoint; pruning after leaves records that agree
    // with the snapshot, which costs nothing.
    auto calls = adapter->calls();
    const int publish = indexOf(calls, "putMeta:snapshot");
    const int reclaim = indexOf(calls, "clearEntries");
    ASSERT_GE(publish, 0) << "expected the snapshot to be published";
    ASSERT_GE(reclaim, 0) << "expected the records to be reclaimed";
    EXPECT_LT(publish, reclaim) << "the snapshot must be durable before anything is dropped";
}

TEST(IndexSnapshot, CheckpointSettlesTheDirtyTailBeforePublishing) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();

    // Dirty a key WITHOUT flushing it, then checkpoint. The record on disk for
    // "a" is now stale relative to memory, so the checkpoint has to write it
    // before publishing — otherwise an interrupted prune would leave a record
    // that contradicts the snapshot rather than agreeing with it.
    idx.put(makeEntry("a", 4242));
    adapter->resetCalls();
    idx.persist();

    auto calls = adapter->calls();
    const int settle = indexOf(calls, "putEntry");
    const int publish = indexOf(calls, "putMeta:snapshot");
    ASSERT_GE(settle, 0) << "the dirty record should have been settled";
    ASSERT_GE(publish, 0);
    EXPECT_LT(settle, publish) << "settle the tail, then publish, then reclaim";
}

TEST(IndexSnapshot, LoadUsesTheSnapshotAndOpensNoRecords) {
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

    // The walk still runs — it is where the tail lives — but right after a
    // checkpoint there is no tail, so it is a directory listing and no opens.
    EXPECT_EQ(adapter->recordsYielded.load(), 0) << "no records should have been read";
    ASSERT_TRUE(reader.get("a").has_value());
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
    EXPECT_EQ(reader.get("b")->cachedBytes, 222);
    EXPECT_EQ(reader.getAll().size(), 2u);
}

TEST(IndexSnapshot, SnapshotCarriesEveryFieldTheRecordsWould) {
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
    ASSERT_EQ(adapter->recordCount(), 0u) << "so the values below can only come from the snapshot";

    CacheIndex reader(adapter);
    reader.load();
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

TEST(IndexSnapshot, ChunkTablesSurviveTheSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        CacheEntry parent = makeEntry("video");
        ChunkMeta cm;
        cm.offset = 0;
        cm.length = 999;
        cm.accessCount = 3;
        parent.chunks["seg-0"] = cm;
        writer.put(parent);
        writer.persist();
    }
    ASSERT_EQ(adapter->recordCount(), 0u);

    // On a tier-1 adapter the chunk table is packed into the record, so the
    // snapshot has to carry it — there is nothing else left holding it.
    CacheIndex reader(adapter);
    reader.load();
    auto got = reader.get("video");
    ASSERT_TRUE(got.has_value());
    ASSERT_EQ(got->chunks.size(), 1u);
    EXPECT_EQ(got->chunks.at("seg-0").length, 999);
    EXPECT_EQ(got->chunks.at("seg-0").accessCount, 3);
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

// ── The delta tail ─────────────────────────────────────────────────────────

TEST(IndexSnapshot, DeltaAfterCheckpointWritesOnlyItsOwnRecord) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.put(makeEntry("c"));
    idx.persist();
    ASSERT_EQ(adapter->recordCount(), 0u);

    putAsDelta(idx, makeEntry("b", 999));

    // O(changed): one record on disk, not three, and the snapshot untouched.
    EXPECT_EQ(adapter->recordCount(), 1u);
    EXPECT_TRUE(metaHasSnapshot(adapter->meta()))
        << "the snapshot is the base store now; a delta must not retract it";
}

TEST(IndexSnapshot, TailOverlaysTheSnapshotOnLoad) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 111));
        writer.put(makeEntry("b", 222));
        writer.persist();
        putAsDelta(writer, makeEntry("b", 333));  // tail
    }

    CacheIndex reader(adapter);
    reader.load();

    EXPECT_EQ(reader.getAll().size(), 2u);
    EXPECT_EQ(reader.get("a")->cachedBytes, 111) << "unchanged key comes from the snapshot";
    EXPECT_EQ(reader.get("b")->cachedBytes, 333) << "the tail must win over the snapshot";
}

TEST(IndexSnapshot, RepeatedDeltasDoNotRewriteTheMetaDoc) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();

    adapter->resetCalls();
    for (int i = 0; i < 5; ++i) putAsDelta(idx, makeEntry("k" + std::to_string(i)));

    auto calls = adapter->calls();
    int metaWrites = 0;
    for (const auto& c : calls)
        if (c.rfind("putMeta", 0) == 0) ++metaWrites;
    EXPECT_EQ(metaWrites, 0) << "a plain delta should touch records only";
}

// ── Invariant 2: removals promote to a checkpoint ──────────────────────────

TEST(IndexSnapshot, RemovalPromotesTheFlushToACheckpoint) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("keep"));
    idx.put(makeEntry("drop"));
    idx.persist();

    adapter->resetCalls();
    idx.remove("drop");
    idx.schedulePersist();

    // A removal has no representation in the tail — deleting the record leaves
    // nothing on disk to say "gone" — so the snapshot must be rewritten without
    // it rather than a delta written.
    auto calls = adapter->calls();
    EXPECT_GE(indexOf(calls, "putMeta:snapshot"), 0)
        << "a removal must be promoted to a checkpoint";
}

TEST(IndexSnapshot, RemovedEntryDoesNotResurrectFromTheSnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("keep"));
        writer.put(makeEntry("drop"));
        writer.persist();
        writer.remove("drop");
        writer.schedulePersist();
    }

    CacheIndex reader(adapter);
    reader.load();
    EXPECT_TRUE(reader.has("keep"));
    EXPECT_FALSE(reader.has("drop")) << "the deleted key must not come back from the base";
    EXPECT_EQ(reader.getAll().size(), 1u);
}

TEST(IndexSnapshot, RemovalMixedWithAnUpdateKeepsBoth) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("keep", 111));
        writer.put(makeEntry("drop"));
        writer.persist();
        // One flush carrying both a change and a removal: the promotion must not
        // lose the change on its way to becoming a checkpoint.
        writer.put(makeEntry("keep", 999));
        writer.remove("drop");
        writer.schedulePersist();
    }

    CacheIndex reader(adapter);
    reader.load();
    EXPECT_FALSE(reader.has("drop"));
    ASSERT_TRUE(reader.get("keep").has_value());
    EXPECT_EQ(reader.get("keep")->cachedBytes, 999);
}

// ── Invariant 1: interrupting reclamation costs disk, not correctness ──────

TEST(IndexSnapshot, InterruptedReclamationLeavesLoadUnchanged) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 111));
        writer.put(makeEntry("b", 222));
        writer.persist();
        // Dirty one key, then checkpoint with reclamation disabled — the crash
        // window between publishing the snapshot and dropping the records.
        writer.put(makeEntry("b", 333));
        adapter->failPrune = true;
        writer.persist();
    }
    ASSERT_GT(adapter->recordCount(), 0u) << "records should have survived the failed prune";
    adapter->failPrune = false;

    CacheIndex reader(adapter);
    reader.load();

    // Survivors were settled before the snapshot was published, so overlaying
    // them reproduces exactly what the snapshot already says.
    EXPECT_EQ(reader.getAll().size(), 2u);
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
    EXPECT_EQ(reader.get("b")->cachedBytes, 333);
}

TEST(IndexSnapshot, PruneFallsBackToKeyByKeyWithoutTheWholesalePath) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));

    // clearEntries() returning false is the documented "unsupported" answer, and
    // every adapter written before it existed answers exactly that.
    adapter->failPrune = true;
    idx.persist();
    ASSERT_GE(adapter->clearEntriesCalls.load(), 1) << "the fast path should be offered first";
    adapter->failPrune = false;

    adapter->resetCalls();
    idx.persist();  // now the fallback path can actually delete
    EXPECT_EQ(adapter->recordCount(), 0u);
}

TEST(IndexSnapshot, FailedSnapshotPublishLeavesTheRecordsAuthoritative) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 111));
        writer.persist();

        // The other crash window: the tail is settled but publishing dies. What
        // is on disk is then the previous snapshot plus a complete tail — which
        // is just the normal steady state, so the load is still correct.
        writer.put(makeEntry("a", 999));
        adapter->failPutMetaOnce = true;
        EXPECT_ANY_THROW(writer.persist());
    }

    CacheIndex reader(adapter);
    reader.load();
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 999) << "the settled tail must not be lost";
}

// ── Invariant 3: ineligible modes keep the original layout ─────────────────

TEST(IndexSnapshot, SharedIndexWritesNoSnapshotAndKeepsEveryRecord) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;
    idx.setCoherenceConfig(coh);

    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.persist();

    // Another realm reads these records; dropping them would look like a
    // cross-realm delete, and a snapshot would mask their writes.
    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
    EXPECT_EQ(adapter->recordCount(), 2u);
}

TEST(IndexSnapshot, ReadThroughWritesNoSnapshotAndKeepsEveryRecord) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    idx.setCoherenceConfig(coh);

    idx.put(makeEntry("a"));
    idx.persist();

    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
    EXPECT_EQ(adapter->recordCount(), 1u);
}

TEST(IndexSnapshot, GranularChunkAdapterWritesNoSnapshotAndKeepsEveryRecord) {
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
    EXPECT_EQ(adapter->recordCount(), 1u);
}

TEST(IndexSnapshot, IneligibleReaderIgnoresAnExistingSnapshotEntirely) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);  // eligible: checkpoints, then prunes
        writer.put(makeEntry("a", 111));
        writer.persist();
        ASSERT_TRUE(metaHasSnapshot(adapter->meta()));
        ASSERT_EQ(adapter->recordCount(), 0u);
    }

    CacheIndex reader(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;  // now another realm may be writing
    reader.setCoherenceConfig(coh);
    reader.load();

    // Deliberately empty rather than "whatever the snapshot said". Nothing will
    // maintain that array in shared mode, so a key another realm deleted would
    // have no record to contradict it and would resurrect from the base forever.
    EXPECT_TRUE(reader.getAll().empty())
        << "a shared reader must not adopt an unmaintainable base";
}

TEST(IndexSnapshot, IneligibleWriterRetractsTheStaleSnapshot) {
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

    // It was never trusted, but leaving it on disk offers a stale base to some
    // later eligible reader.
    EXPECT_FALSE(metaHasSnapshot(adapter->meta()));
}

// ── Degradation: everything unusable must still load the records ───────────

TEST(IndexSnapshot, LegacyMonolithicMetaIsStillOverlaidByTheRecords) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 999));
        writer.persist();
        putAsDelta(writer, makeEntry("a", 999));  // put a record back on disk
    }

    // A pre-granular build wrote entries into the meta doc with no
    // `snapshotValid`. It is a base like a checkpoint is, but it carries no
    // promise that the records were pruned, so the overlay decides.
    adapter->setMeta(
        R"({"lastActiveAt":5,"entries":[{"key":"a","url":"https://example.com/a",)"
        R"("cachedBytes":1,"cachedPercent":0.0,"totalSize":5000,"createdAt":1,)"
        R"("lastAccessedAt":1,"expiresAt":0,"tags":[],"complete":false}]})");

    CacheIndex reader(adapter);
    reader.load();
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 999) << "the record must win over a legacy base";
}

TEST(IndexSnapshot, UnparseableMetaStillLoadsWhateverRecordsExist) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 777));
        writer.persist();
        putAsDelta(writer, makeEntry("b", 888));  // tail survives the loss
    }

    // Truncated mid-array, which is what a torn write looks like. Losing the
    // snapshot loses the entries only it described — the reason `putMeta` is
    // atomic, and the reason the tail is still read.
    std::string torn = adapter->meta().substr(0, adapter->meta().size() / 2);
    adapter->setMeta(torn);

    CacheIndex reader(adapter);
    reader.load();
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("b")->cachedBytes, 888);
}

TEST(IndexSnapshot, HalfParseableSnapshotLeavesNoPhantomEntries) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    std::string ghostRecord;
    {
        // Deltas only, so both records land on disk without a checkpoint pruning
        // them. The ghost's record is taken from the serializer rather than
        // hand-written: `jsonToEntry` reads ten fields through `at()`, so a
        // hand-rolled record throws on the first one it lacks — and the test
        // would pass without ever reaching the second element it is about.
        CacheIndex writer(adapter);
        makeWritesImmediate(writer);
        putAsDelta(writer, makeEntry("ghost"));
        putAsDelta(writer, makeEntry("real"));
        ghostRecord = adapter->getEntry("ghost").value_or("");
        ASSERT_FALSE(ghostRecord.empty());
    }
    adapter->removeEntry("ghost");  // only "real" has a record now

    // First element is a real record and parses; the second is not an object at
    // all and throws. Staging the array and committing it only once whole is
    // what stops ghost surviving: a stray entry describes bytes no payload
    // backs, counted against the budget forever.
    adapter->setMeta(R"({"lastActiveAt":5,"snapshotValid":true,"entries":[)" + ghostRecord +
                     R"(,42]})");

    CacheIndex reader(adapter);
    reader.load();
    EXPECT_FALSE(reader.has("ghost")) << "a partially parsed snapshot must contribute nothing";
    EXPECT_EQ(reader.getAll().size(), 1u);
}

TEST(IndexSnapshot, EmptyIndexRoundTrips) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        writer.persist();
    }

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

TEST(IndexSnapshot, LoadReportsScanModeWithoutASnapshot) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    {
        CacheIndex writer(adapter);
        IndexCoherenceConfig coh;
        coh.shared = true;  // never checkpoints, so records stay authoritative
        writer.setCoherenceConfig(coh);
        writer.put(makeEntry("a"));
        writer.persist();
    }

    LoadModeSink sink;
    log::LogTarget target;
    CacheIndex reader(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;
    reader.setCoherenceConfig(coh);
    reader.setLog(makeLogger(target, sink));
    reader.load();

    ASSERT_TRUE(sink.rec.found);
    EXPECT_EQ(sink.rec.mode, "scan");
}

// ── Filesystem adapter: the default, and the atomic writes ─────────────────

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
    int countTempFiles() const {
        int n = 0;
        std::error_code ec;
        for (auto it = fs::recursive_directory_iterator(dir_, ec);
             !ec && it != fs::recursive_directory_iterator(); it.increment(ec))
            if (it->path().extension() == ".tmp") ++n;
        return n;
    }
};

TEST_F(IndexSnapshotFsTest, CheckpointLeavesOneFileInsteadOfOnePerEntry) {
    {
        CacheIndex writer(indexPath_);
        for (int i = 0; i < 50; ++i) writer.put(makeEntry("k" + std::to_string(i), i));
        writer.persist();
    }
    EXPECT_TRUE(metaHasSnapshot(readMeta()));
    // The footprint win, in the form the default adapter actually delivers it.
    EXPECT_EQ(countEntryFiles(), 0);

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.getAll().size(), 50u);
    ASSERT_TRUE(reader.get("k7").has_value());
    EXPECT_EQ(reader.get("k7")->cachedBytes, 7);
}

TEST_F(IndexSnapshotFsTest, NeitherWriteLeavesATempFileBehind) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();
    putAsDelta(idx, makeEntry("b"));

    // Both putEntry and putMeta write a sibling temp and rename over the target,
    // so no temp may survive the call — and a `.tmp` must never be mistaken for
    // a record, which is why iterate() filters on `.json`.
    EXPECT_EQ(countTempFiles(), 0);
    EXPECT_EQ(countEntryFiles(), 1) << "just the tail";
}

TEST_F(IndexSnapshotFsTest, DeletingTheSnapshotLosesOnlyWhatItDescribed) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 555));
        writer.persist();
        putAsDelta(writer, makeEntry("b", 666));
    }

    // Honest about the trade the checkpoint makes: once the records are pruned,
    // the snapshot is load-bearing, so losing it loses the entries only it held.
    // The tail survives. This is what `putMeta` atomicity is defending.
    fs::remove(indexPath_);
    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_FALSE(reader.has("a"));
    ASSERT_TRUE(reader.get("b").has_value());
    EXPECT_EQ(reader.get("b")->cachedBytes, 666);
}

TEST_F(IndexSnapshotFsTest, SurvivesThreeGenerationsOfProcess) {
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

TEST_F(IndexSnapshotFsTest, DisposeFlushKeepsTheCoalescedTail) {
    {
        CacheIndex writer(indexPath_);
        writer.put(makeEntry("a", 111));
        writer.persist();
        // A coalesced change with no explicit persist: the destructor's final
        // flush is a delta, so it lands as a tail record over the snapshot.
        writer.put(makeEntry("a", 999));
        writer.schedulePersist();
    }

    CacheIndex reader(indexPath_);
    reader.load();
    ASSERT_TRUE(reader.get("a").has_value());
    EXPECT_EQ(reader.get("a")->cachedBytes, 999) << "the newer value must win";
}

// The atomicity itself, which is only observable while a write is in flight: a
// reader must see either the whole previous file or the whole new one. Asserting
// that no temp survives is not enough — a plain truncating write leaves no temp
// either, it just publishes the prefix it has managed to flush so far.
//
// Both payloads are made large so the window is wide enough to actually land in.
// The assertion is one-directional: `rename(2)` cannot produce a partial file,
// so a correct implementation reports zero regardless of timing.
TEST_F(IndexSnapshotFsTest, ConcurrentReaderNeverSeesAPartialMetaDoc) {
    CacheIndex idx(indexPath_);
    for (int i = 0; i < 400; ++i) {
        CacheEntry e = makeEntry("key-with-a-deliberately-long-name-" + std::to_string(i), i);
        e.tags = {"padding-tag-one", "padding-tag-two", "padding-tag-three"};
        idx.put(e);
    }

    std::atomic<bool> stop{false};
    std::atomic<int> partialReads{0};
    std::atomic<int> observedReads{0};
    std::thread reader([&] {
        while (!stop.load()) {
            std::ifstream in(indexPath_, std::ios::binary);
            if (!in.good()) continue;
            std::string content((std::istreambuf_iterator<char>(in)),
                                std::istreambuf_iterator<char>());
            if (content.empty()) continue;
            ++observedReads;
            if (nlohmann::json::parse(content, nullptr, false).is_discarded()) ++partialReads;
        }
    });

    for (int i = 0; i < 40; ++i) {
        idx.setLastActiveAt(1000 + i);
        idx.persist();
    }
    stop = true;
    reader.join();

    EXPECT_GT(observedReads.load(), 0) << "the reader never saw the file; test proves nothing";
    EXPECT_EQ(partialReads.load(), 0) << "a reader observed a torn meta doc";
}

TEST_F(IndexSnapshotFsTest, ConcurrentReaderNeverSeesAPartialRecord) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    // One key, rewritten repeatedly, with a chunk table big enough to make the
    // record substantial — a packed table is the largest payload a record holds.
    const std::string key = "video";
    auto bigEntry = [&](int64_t bytes) {
        CacheEntry e = makeEntry(key, bytes);
        for (int c = 0; c < 300; ++c) {
            ChunkMeta m;
            m.offset = c * 1000;
            m.length = 1000;
            m.accessCount = c;
            e.chunks["chunk-identifier-" + std::to_string(c)] = m;
        }
        return e;
    };
    putAsDelta(idx, bigEntry(1));
    const fs::path recordPath = *fs::directory_iterator(dir_ / "entries");

    std::atomic<bool> stop{false};
    std::atomic<int> partialReads{0};
    std::atomic<int> observedReads{0};
    std::thread reader([&] {
        while (!stop.load()) {
            std::ifstream in(recordPath, std::ios::binary);
            if (!in.good()) continue;
            std::string content((std::istreambuf_iterator<char>(in)),
                                std::istreambuf_iterator<char>());
            if (content.empty()) continue;
            ++observedReads;
            if (nlohmann::json::parse(content, nullptr, false).is_discarded()) ++partialReads;
        }
    });

    for (int i = 2; i < 120; ++i) putAsDelta(idx, bigEntry(i));
    stop = true;
    reader.join();

    EXPECT_GT(observedReads.load(), 0) << "the reader never saw the file; test proves nothing";
    EXPECT_EQ(partialReads.load(), 0) << "a reader observed a torn record";
}

TEST_F(IndexSnapshotFsTest, TornRecordIsSkippedWithoutCostingTheSnapshot) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 111));
        writer.put(makeEntry("b", 222));
        writer.persist();
        putAsDelta(writer, makeEntry("b", 333));
    }
    ASSERT_EQ(countEntryFiles(), 1);

    // Truncate the one tail record. Its own value is lost back to the snapshot's
    // — which is strictly better than before the checkpoint existed, when a
    // torn record lost the entry outright.
    for (const auto& p : fs::directory_iterator(dir_ / "entries")) {
        std::ofstream out(p.path(), std::ios::binary | std::ios::trunc);
        out << "{\"key\":\"b\",\"trunca";
    }

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.getAll().size(), 2u);
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
    EXPECT_EQ(reader.get("b")->cachedBytes, 222) << "falls back to the snapshot's copy";
}
