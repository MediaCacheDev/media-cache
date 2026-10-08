// Where entry records live on the backing store, and who decides.
//
// The core's whole contribution is one sentence it can say at a full-snapshot
// flush - "this is every entry there is" - expressed as `replaceAll`. It says
// that only when true: a shared or read-through index has another realm writing
// the same records, so instead it mirrors them the long way (write each entry,
// prune what is no longer in memory). Nothing else about layout is the core's
// business, and `CacheIndex` no longer holds any.
//
// `FilesystemIndexAdapter` answers with a **pack plus a delta tail**, because
// one file per entry costs 10k inodes and ~39MB of 4KiB blocks to hold ~5MB of
// JSON at 10k entries, while a single rewritten file costs O(all) writes per
// flush. Its layout is generation-stamped:
//
//     entries.current      "7" - which generation is committed
//     entries.pack.7       every record as of generation 7
//     entries.7/*.json     records changed since that pack
//     entries.7/*.del      keys deleted since that pack
//
// The atomic rename of `entries.current` IS the commit point, which is the
// invariant most of the filesystem tests below are about: crash before it and
// the previous generation is intact and complete, crash after and the new pack
// is authoritative with an empty tail. There is no window where a stale record
// overlays a newer pack, so reclaiming the old generation is pure housekeeping.
//
// A generation pointer cannot be expressed through a key-value contract, which
// is the concrete reason this belongs in the adapter: a core managing it from
// outside would have had to trade correctness for it.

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
 * In-memory adapter that records what the core asked it to do, so the core's
 * side of the contract can be tested without a filesystem. Deliberately does
 * NOT override `replaceAll`, so the inherited default is under test too.
 */
class SpyIndexAdapter : public IIndexAdapter {
public:
    std::optional<std::string> getEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(m_);
        auto it = entries_.find(std::string(cacheKey));
        if (it == entries_.end()) return std::nullopt;
        return it->second;
    }
    void putEntry(std::string_view cacheKey, std::string_view recordJson) override {
        std::lock_guard<std::mutex> lk(m_);
        entries_[std::string(cacheKey)] = std::string(recordJson);
        calls_.push_back("putEntry");
    }
    void removeEntry(std::string_view cacheKey) override {
        std::lock_guard<std::mutex> lk(m_);
        entries_.erase(std::string(cacheKey));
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
        // Names its records, which is what lets the default `replaceAll` find
        // orphans. The filesystem adapter cannot (its filenames are hashes),
        // which is exactly why it overrides the method.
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
        calls_.push_back("putMeta");
    }

    // Tier 2, so the granular-chunks path can be exercised for real.
    void putChunk(std::string_view parentCacheKey, std::string_view chunkId,
                  std::string_view chunkJson) override {
        std::lock_guard<std::mutex> lk(m_);
        chunks_[std::string(parentCacheKey)][std::string(chunkId)] = std::string(chunkJson);
    }
    void removeChunk(std::string_view parentCacheKey, std::string_view chunkId) override {
        std::lock_guard<std::mutex> lk(m_);
        chunks_[std::string(parentCacheKey)].erase(std::string(chunkId));
    }
    void removeChunks(std::string_view parentCacheKey) override {
        std::lock_guard<std::mutex> lk(m_);
        chunks_.erase(std::string(parentCacheKey));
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
    size_t recordCount() const {
        std::lock_guard<std::mutex> lk(m_);
        return entries_.size();
    }
    bool hasRecord(const std::string& cacheKey) const {
        std::lock_guard<std::mutex> lk(m_);
        return entries_.count(cacheKey) != 0;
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

/** Counts `replaceAll` and forwards to the default, so both can be asserted. */
class ReplaceAllSpy : public SpyIndexAdapter {
public:
    void replaceAll(const std::vector<std::pair<std::string, std::string>>& records) override {
        ++replaceAllCalls;
        lastCount = static_cast<int>(records.size());
        SpyIndexAdapter::replaceAll(records);
    }
    std::atomic<int> replaceAllCalls{0};
    std::atomic<int> lastCount{0};
};

CacheEntry makeEntry(const std::string& cacheKey, int64_t cachedBytes = 1000) {
    CacheEntry e;
    e.cacheKey = cacheKey;
    e.url = "https://example.com/" + cacheKey;
    e.totalSize = 5000;
    e.cachedBytes = cachedBytes;
    e.createdAt = 1'000'000;
    e.lastAccessedAt = 2'000'000;
    return e;
}

/**
 * A deliberately bulky entry. The atomicity tests below observe a write while
 * it is in flight, so the payload has to be big enough to take more than one
 * `write(2)` - a few hundred bytes lands in one and a truncating write would
 * look atomic by luck.
 */
CacheEntry makeFatEntry(const std::string& cacheKey, int64_t cachedBytes = 1000) {
    CacheEntry e = makeEntry("key-with-a-deliberately-long-name-" + cacheKey, cachedBytes);
    for (int i = 0; i < 24; ++i) e.tags.push_back("padding-tag-number-" + std::to_string(i));
    e.etag = "\"" + std::string(120, 'e') + "\"";
    e.lastModified = std::string(120, 'm');
    return e;
}

/**
 * Fat is not enough for a single record: `ofstream` buffers, so anything under
 * its buffer reaches the disk in one `write(2)` and a truncating write is
 * atomic by accident. This clears that by two orders of magnitude, so a
 * non-atomic write genuinely publishes a prefix.
 */
CacheEntry makeHugeEntry(const std::string& cacheKey, int64_t cachedBytes = 1000) {
    CacheEntry e = makeEntry(cacheKey, cachedBytes);
    for (int i = 0; i < 3000; ++i)
        e.tags.push_back("padding-tag-number-" + std::to_string(i) + "-" + std::string(40, 'p'));
    return e;
}

/**
 * A record as it appears on disk. Serialization is the core's, and it reads
 * every field back, so a hand-written record has to carry the whole shape -
 * hence building it from a real entry rather than trimming a literal.
 */
std::string recordJson(const std::string& cacheKey, int64_t cachedBytes) {
    const CacheEntry e = makeEntry(cacheKey, cachedBytes);
    nlohmann::json j = {
        {"cacheKey", e.cacheKey},      {"url", e.url},
        {"totalSize", e.totalSize}, {"cachedBytes", e.cachedBytes},
        {"createdAt", e.createdAt},
        {"lastAccessedAt", e.lastAccessedAt}, {"expiresAt", 0},
        {"tags", nlohmann::json::array()}, {"complete", false},
    };
    return j.dump();
}

int countCalls(const std::vector<std::string>& calls, const std::string& what) {
    int n = 0;
    for (const auto& c : calls)
        if (c == what) ++n;
    return n;
}

/** A CacheIndex whose flushes land immediately, so tests need no timers. */
void makeWritesImmediate(CacheIndex& idx) {
    IndexPersistConfig cfg;
    cfg.mode = IndexPersistMode::Through;
    idx.setPersistConfig(cfg);
}

/**
 * Mutate and flush as a delta. `put()` only marks the key dirty - the owning
 * MediaCache drives the flush - so a test that wants the write to reach the
 * adapter has to ask, and `Through` mode makes it land synchronously.
 */
void putAsDelta(CacheIndex& idx, const CacheEntry& e) {
    idx.put(e);
    idx.schedulePersist();
}

}  // namespace

// ── What the core says, and when ────────────────────────────────────────────

TEST(IndexLayout, FullSnapshotHandsTheAdapterEveryEntryAtOnce) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    CacheIndex idx(adapter);
    for (int i = 0; i < 5; ++i) idx.put(makeEntry("k" + std::to_string(i)));
    idx.persist();

    EXPECT_EQ(adapter->replaceAllCalls.load(), 1);
    EXPECT_EQ(adapter->lastCount.load(), 5) << "the whole set, not just what changed";
    EXPECT_EQ(adapter->recordCount(), 5u);
}

TEST(IndexLayout, DeltaFlushWritesOnlyWhatChangedAndClaimsNothing) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    for (int i = 0; i < 5; ++i) idx.put(makeEntry("k" + std::to_string(i)));
    idx.persist();
    adapter->resetCalls();
    adapter->replaceAllCalls = 0;

    putAsDelta(idx, makeEntry("k2", 4242));

    EXPECT_EQ(adapter->replaceAllCalls.load(), 0)
        << "a delta knows what changed, not what everything is";
    EXPECT_EQ(countCalls(adapter->calls(), "putEntry"), 1);
}

// The old design promoted any removal-bearing delta to a full rewrite, because
// deleting a record left nothing on disk to say "gone" and the key came back
// from the consolidated copy. An adapter that owns its format writes a
// tombstone instead, so the core is free to just say what happened.
TEST(IndexLayout, RemovalStaysADeltaAndIsNotPromoted) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    CacheIndex idx(adapter);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.put(makeEntry("b"));
    idx.persist();
    adapter->resetCalls();
    adapter->replaceAllCalls = 0;

    idx.remove("a");
    idx.schedulePersist();

    EXPECT_EQ(adapter->replaceAllCalls.load(), 0) << "no promotion to a full rewrite";
    EXPECT_EQ(countCalls(adapter->calls(), "removeEntry"), 1);
    EXPECT_FALSE(adapter->hasRecord("a"));
    EXPECT_TRUE(adapter->hasRecord("b"));
}

TEST(IndexLayout, MetaDocDescribesTheIndexAndNotItsContents) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    for (int i = 0; i < 20; ++i) idx.put(makeEntry("k" + std::to_string(i)));
    idx.persist();

    auto j = nlohmann::json::parse(adapter->meta());
    EXPECT_TRUE(j.contains("lastActiveAt"));
    EXPECT_FALSE(j.contains("entries"))
        << "the core used to consolidate entries in here; where records live is "
           "the adapter's business now";
    EXPECT_FALSE(j.contains("snapshotValid"));
}

TEST(IndexLayout, EveryEntrySurvivesAFullSnapshotRoundTrip) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    {
        CacheIndex writer(adapter);
        CacheEntry e = makeEntry("rich", 777);
        e.etag = "\"abc\"";
        e.lastModified = "Wed, 21 Oct 2015 07:28:00 GMT";
        e.pinned = true;
        e.complete = true;
        e.tags = {"hero", "prefetched"};
        e.accessCount = 17;
        writer.put(e);
        writer.put(makeEntry("plain"));
        writer.persist();
    }

    CacheIndex reader(adapter);
    reader.load();
    auto got = reader.get("rich");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->etag, "\"abc\"");
    EXPECT_EQ(got->lastModified, "Wed, 21 Oct 2015 07:28:00 GMT");
    EXPECT_TRUE(got->pinned);
    EXPECT_TRUE(got->complete);
    EXPECT_EQ(got->cachedBytes, 777);
    EXPECT_EQ(got->accessCount, 17);
    ASSERT_EQ(got->tags.size(), 2u);
    EXPECT_TRUE(reader.get("plain").has_value());
}

// ── The default replaceAll, for adapters that do not override it ────────────

TEST(IndexLayout, DefaultReplaceAllPrunesWhatIsNoLongerInMemory) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    CacheIndex idx(adapter);
    idx.put(makeEntry("keep"));
    idx.put(makeEntry("drop"));
    idx.persist();
    ASSERT_TRUE(adapter->hasRecord("drop"));

    // Straight into the adapter, so what is under test is the inherited method
    // rather than the core's bookkeeping around it.
    adapter->replaceAll({{"keep", recordJson("keep", 1)}});

    EXPECT_TRUE(adapter->hasRecord("keep"));
    EXPECT_FALSE(adapter->hasRecord("drop")) << "absent from the set means absent from the store";
    EXPECT_EQ(adapter->recordCount(), 1u);
}

TEST(IndexLayout, DefaultReplaceAllOnAnEmptySetEmptiesTheStore) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    adapter->putEntry("a", recordJson("a", 1));
    adapter->putEntry("b", recordJson("b", 2));

    adapter->replaceAll({});

    EXPECT_EQ(adapter->recordCount(), 0u);
}

// ── When the core may not claim to know everything ─────────────────────────

TEST(IndexLayout, SharedIndexNeverClaimsTheWholeSet) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    CacheIndex idx(adapter);
    IndexCoherenceConfig coh;
    coh.shared = true;
    idx.setCoherenceConfig(coh);
    idx.put(makeEntry("a"));
    idx.persist();

    EXPECT_EQ(adapter->replaceAllCalls.load(), 0)
        << "another realm writes these records; 'this is all of them' would license "
           "the backend to discard theirs";
    EXPECT_TRUE(adapter->hasRecord("a")) << "still written, just the long way";
}

TEST(IndexLayout, ReadThroughIndexNeverClaimsTheWholeSet) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    CacheIndex idx(adapter);
    IndexCoherenceConfig coh;
    coh.readThrough = true;
    idx.setCoherenceConfig(coh);
    idx.put(makeEntry("a"));
    idx.persist();

    EXPECT_EQ(adapter->replaceAllCalls.load(), 0);
    EXPECT_TRUE(adapter->hasRecord("a"));
}

// The old design also withheld consolidation from tier-2 adapters, because the
// core built its snapshot with chunk tables the records did not carry. Handing
// over the same bytes `putEntry` would have received removes that hazard, so
// tier 2 is no longer a special case.
TEST(IndexLayout, GranularChunkAdapterStillGetsTheWholeSet) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    adapter->caps_.granularChunks = true;
    CacheIndex idx(adapter);
    idx.put(makeEntry("a"));
    idx.persist();

    EXPECT_EQ(adapter->replaceAllCalls.load(), 1);
}

TEST(IndexLayout, ChunkTablesSurviveAFullSnapshotOnATierTwoAdapter) {
    auto adapter = std::make_shared<ReplaceAllSpy>();
    adapter->caps_.granularChunks = true;
    {
        CacheIndex writer(adapter);
        CacheEntry e = makeEntry("parent");
        ChunkMeta cm;
        cm.offset = 0;
        cm.length = 42;
        cm.createdAt = 1'000'000;
        e.chunks["seg1"] = cm;
        writer.put(e);
        writer.persist();
    }

    CacheIndex reader(adapter);
    reader.load();
    auto got = reader.get("parent");
    ASSERT_TRUE(got.has_value());
    ASSERT_EQ(got->chunks.count("seg1"), 1u) << "chunks live in rows, not in the record";
    EXPECT_EQ(got->chunks.at("seg1").length, 42);
}

// ── Migration: meta docs written by older builds ───────────────────────────

TEST(IndexLayout, LegacyMonolithicMetaStillLoads) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    // How builds predating per-entry records stored everything.
    adapter->setMeta(R"({"lastActiveAt":99,"entries":[)" + recordJson("old", 11) + "]}");

    CacheIndex idx(adapter);
    idx.load();

    auto got = idx.get("old");
    ASSERT_TRUE(got.has_value());
    EXPECT_EQ(got->cachedBytes, 11);
}

TEST(IndexLayout, ConsolidatedSnapshotMetaFromTheInterveningBuildStillLoads) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    // The shape written by the build between the per-entry layout and this one:
    // an `entries` array flagged `snapshotValid`, with the records pruned. The
    // flag means nothing now, but the array must not be ignored.
    adapter->setMeta(R"({"lastActiveAt":7,"snapshotValid":true,"snapshotAt":1234,"entries":[)" +
                     recordJson("packed", 22) + "]}");

    CacheIndex idx(adapter);
    idx.load();

    auto got = idx.get("packed");
    ASSERT_TRUE(got.has_value()) << "an index written by the previous build must still load";
    EXPECT_EQ(got->cachedBytes, 22);
}

TEST(IndexLayout, RecordsOverlayTheLegacyMetaArray) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    adapter->setMeta(R"({"lastActiveAt":7,"entries":[)" + recordJson("k", 1) + "]}");
    adapter->putEntry("k", recordJson("k", 999));

    CacheIndex idx(adapter);
    idx.load();

    ASSERT_TRUE(idx.get("k").has_value());
    EXPECT_EQ(idx.get("k")->cachedBytes, 999) << "the record is the newer of the two";
}

TEST(IndexLayout, HalfParseableLegacyArrayLeavesNoPhantomEntries) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    // Second item is malformed. Committing the array item-by-item would leave
    // the first in memory describing bytes nothing backs - counted against the
    // budget forever, with no record to contradict it.
    adapter->setMeta(R"({"lastActiveAt":1,"entries":[)" + recordJson("ghost", 1) +
                     R"(,{"cacheKey":"broken","totalSize":"not-a-number"}]})");
    adapter->putEntry("real", recordJson("real", 5));

    CacheIndex idx(adapter);
    idx.load();

    EXPECT_FALSE(idx.get("ghost").has_value()) << "staged, so a bad item discards the batch";
    EXPECT_TRUE(idx.get("real").has_value()) << "records are independent of the meta doc";
}

TEST(IndexLayout, UnparseableMetaStillLoadsWhateverRecordsExist) {
    auto adapter = std::make_shared<SpyIndexAdapter>();
    adapter->setMeta("{ this is not json");
    adapter->putEntry("a", recordJson("a", 3));

    CacheIndex idx(adapter);
    idx.load();

    EXPECT_TRUE(idx.get("a").has_value());
}

// ── The filesystem adapter: pack, tail, and the generation pointer ─────────

class IndexLayoutFsTest : public ::testing::Test {
protected:
    fs::path dir_;
    std::string indexPath_;

    void SetUp() override {
        dir_ = fs::temp_directory_path() / "mc_index_layout_fs";
        fs::remove_all(dir_);
        fs::create_directories(dir_);
        indexPath_ = (dir_ / "index.json").string();
    }
    void TearDown() override { fs::remove_all(dir_); }

    uint64_t generation() const {
        std::ifstream in(dir_ / "entries.current");
        if (!in.good()) return 0;
        std::string t((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        return static_cast<uint64_t>(std::stoull(t));
    }
    fs::path packPath(uint64_t gen) const { return dir_ / ("entries.pack." + std::to_string(gen)); }
    fs::path tailDir(uint64_t gen) const {
        return gen == 0 ? dir_ / "entries" : dir_ / ("entries." + std::to_string(gen));
    }
    int countTail(uint64_t gen, const std::string& ext) const {
        int n = 0;
        std::error_code ec;
        for (auto it = fs::directory_iterator(tailDir(gen), ec);
             !ec && it != fs::directory_iterator(); it.increment(ec))
            if (it->path().extension() == ext) ++n;
        return n;
    }
    int countAllFiles() const {
        int n = 0;
        std::error_code ec;
        for (auto it = fs::recursive_directory_iterator(dir_, ec);
             !ec && it != fs::recursive_directory_iterator(); it.increment(ec))
            if (!it->is_directory()) ++n;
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

TEST_F(IndexLayoutFsTest, PackReplacesOneFilePerEntry) {
    {
        CacheIndex writer(indexPath_);
        for (int i = 0; i < 50; ++i) writer.put(makeEntry("k" + std::to_string(i), i));
        writer.persist();
    }

    EXPECT_EQ(generation(), 1u);
    EXPECT_TRUE(fs::exists(packPath(1)));
    EXPECT_EQ(countTail(1, ".json"), 0) << "nothing has changed since the pack";
    // Pack, pointer, meta doc. 50 records used to be 50 files plus the meta doc.
    EXPECT_EQ(countAllFiles(), 3);

    CacheIndex reader(indexPath_);
    reader.load();
    for (int i = 0; i < 50; ++i) {
        auto got = reader.get("k" + std::to_string(i));
        ASSERT_TRUE(got.has_value()) << "k" << i;
        EXPECT_EQ(got->cachedBytes, i);
    }
}

TEST_F(IndexLayoutFsTest, DeltaAfterAPackWritesOnlyItsOwnRecord) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    for (int i = 0; i < 20; ++i) idx.put(makeEntry("k" + std::to_string(i)));
    idx.persist();
    ASSERT_EQ(countTail(1, ".json"), 0);

    putAsDelta(idx, makeEntry("k7", 4242));

    EXPECT_EQ(countTail(1, ".json"), 1) << "O(changed), which is what the tail is for";
    EXPECT_EQ(generation(), 1u) << "a delta does not roll the generation";
}

TEST_F(IndexLayoutFsTest, TailOverlaysThePackOnLoad) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 1));
        writer.put(makeEntry("b", 2));
        writer.persist();
        putAsDelta(writer, makeEntry("a", 111));
    }

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.get("a")->cachedBytes, 111) << "the tail is newer than the pack";
    EXPECT_EQ(reader.get("b")->cachedBytes, 2);
}

TEST_F(IndexLayoutFsTest, TombstoneStopsAPackedRecordComingBack) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("gone"));
        writer.put(makeEntry("stays"));
        writer.persist();

        writer.remove("gone");
        writer.schedulePersist();
        // Deleting the tail file is not enough - the pack still holds the key,
        // so absence has to be written down.
        ASSERT_EQ(countTail(1, ".del"), 1);
    }

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_FALSE(reader.get("gone").has_value());
    EXPECT_TRUE(reader.get("stays").has_value());
}

TEST_F(IndexLayoutFsTest, ReAddingATombstonedKeyClearsTheTombstone) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("k", 1));
        writer.persist();
        writer.remove("k");
        writer.schedulePersist();
        ASSERT_EQ(countTail(1, ".del"), 1);

        putAsDelta(writer, makeEntry("k", 99));
        EXPECT_EQ(countTail(1, ".del"), 0) << "or the record it shadows reads as absent";
    }

    CacheIndex reader(indexPath_);
    reader.load();
    ASSERT_TRUE(reader.get("k").has_value());
    EXPECT_EQ(reader.get("k")->cachedBytes, 99);
}

TEST_F(IndexLayoutFsTest, NextPackRollsTheGenerationAndReclaimsTheLast) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();
    ASSERT_EQ(generation(), 1u);
    putAsDelta(idx, makeEntry("b"));
    ASSERT_EQ(countTail(1, ".json"), 1);

    idx.persist();

    EXPECT_EQ(generation(), 2u);
    EXPECT_TRUE(fs::exists(packPath(2)));
    EXPECT_FALSE(fs::exists(packPath(1))) << "unreachable once the pointer moved";
    EXPECT_FALSE(fs::exists(tailDir(1))) << "and so is its tail";
    EXPECT_EQ(countAllFiles(), 3);
}

// The commit point, from both sides. These two are the reason the layout is
// generation-stamped rather than rewritten in place.
TEST_F(IndexLayoutFsTest, CrashBeforeTheGenerationFlipLeavesThePreviousOneIntact) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 1));
        writer.put(makeEntry("b", 2));
        writer.persist();
        putAsDelta(writer, makeEntry("a", 111));
    }
    ASSERT_EQ(generation(), 1u);

    // A pack for generation 2 landed, then the process died before the pointer
    // moved. Its contents are deliberately wrong to prove nothing reads it.
    std::ofstream(packPath(2)) << "5 bogus{\"key\":\"bogus\"}\n";

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.get("a")->cachedBytes, 111) << "generation 1, pack plus tail";
    EXPECT_EQ(reader.get("b")->cachedBytes, 2);
    EXPECT_FALSE(reader.get("bogus").has_value()) << "an uncommitted pack is not readable";
}

TEST_F(IndexLayoutFsTest, CrashAfterTheGenerationFlipIgnoresTheOldTail) {
    {
        CacheIndex writer(indexPath_);
        makeWritesImmediate(writer);
        writer.put(makeEntry("a", 1));
        writer.persist();  // generation 1
        putAsDelta(writer, makeEntry("a", 111));
        writer.persist();  // generation 2, then reclamation
    }
    ASSERT_EQ(generation(), 2u);

    // Reclamation is the step after the commit, so simulate it never running:
    // put generation 1's tail back, holding a stale value for `a`.
    fs::create_directories(tailDir(1));
    std::ofstream(tailDir(1) / "0000000000000001.json") << recordJson("a", 1);

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.get("a")->cachedBytes, 111)
        << "a superseded generation cannot overlay the committed one";
}

// The other side of the commit point, and the reason reclamation is sequenced
// after it rather than before: if the pointer cannot be placed, the generation
// still serving reads must be whole. Reclaiming first would trade the old tail
// for a pack that never became reachable.
TEST_F(IndexLayoutFsTest, FailedGenerationCommitLeavesThePreviousGenerationComplete) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a", 1));
    idx.put(makeEntry("b", 2));
    idx.persist();  // generation 1
    putAsDelta(idx, makeEntry("a", 111));
    putAsDelta(idx, makeEntry("c", 3));
    ASSERT_EQ(countTail(1, ".json"), 2);

    // Occupying the temp name with a directory makes the pointer write fail
    // where a full disk would, and only that write: the pack's temp name is its
    // own, so generation 2's pack still lands.
    fs::create_directories(dir_ / "entries.current.tmp");

    idx.persist();

    EXPECT_EQ(generation(), 1u) << "uncommitted, so still generation 1";
    EXPECT_EQ(countTail(1, ".json"), 2) << "its tail is what makes it complete";
    EXPECT_FALSE(fs::exists(packPath(2))) << "an unreachable pack is cleaned up, not left to rot";

    fs::remove_all(dir_ / "entries.current.tmp");
    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.get("a")->cachedBytes, 111);
    EXPECT_EQ(reader.get("b")->cachedBytes, 2);
    ASSERT_TRUE(reader.get("c").has_value());
    EXPECT_EQ(reader.get("c")->cachedBytes, 3);
}

TEST_F(IndexLayoutFsTest, DamagedGenerationPointerFallsBackToTheLegacyLayout) {
    {
        CacheIndex writer(indexPath_);
        writer.put(makeEntry("a"));
        writer.persist();
    }
    std::ofstream(dir_ / "entries.current", std::ios::trunc) << "not-a-number";

    // Generation 0 is the historical layout, so this degrades to an empty index
    // rather than misreading a pack. Losing data here is why the pointer is only
    // ever placed by a rename.
    CacheIndex reader(indexPath_);
    EXPECT_NO_THROW(reader.load());
    EXPECT_FALSE(reader.get("a").has_value());
}

// ── Generation 0: an index written by any older build ──────────────────────

TEST_F(IndexLayoutFsTest, HistoricalPerEntryLayoutLoadsWithNoPointer) {
    // Exactly what an older build left behind: one hashed file per entry under
    // `entries/`, no pack, no pointer.
    fs::create_directories(dir_ / "entries");
    std::ofstream(dir_ / "entries" / "0000000000000001.json") << recordJson("legacy", 8);
    std::ofstream(indexPath_) << R"({"lastActiveAt":42,"format":"granular-v1"})";

    CacheIndex reader(indexPath_);
    reader.load();

    ASSERT_TRUE(reader.get("legacy").has_value());
    EXPECT_EQ(reader.get("legacy")->cachedBytes, 8);
    EXPECT_EQ(generation(), 0u) << "reading must not migrate anything";
}

TEST_F(IndexLayoutFsTest, FirstFullSnapshotMigratesTheHistoricalLayout) {
    fs::create_directories(dir_ / "entries");
    std::ofstream(dir_ / "entries" / "0000000000000001.json") << recordJson("legacy", 8);

    CacheIndex idx(indexPath_);
    idx.load();
    idx.put(makeEntry("fresh"));
    idx.persist();

    EXPECT_EQ(generation(), 1u);
    EXPECT_FALSE(fs::exists(dir_ / "entries")) << "generation 0's tail is reclaimed like any other";

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_TRUE(reader.get("legacy").has_value()) << "carried into the pack, not dropped";
    EXPECT_TRUE(reader.get("fresh").has_value());
}

TEST_F(IndexLayoutFsTest, SharedIndexStaysOnTheHistoricalLayout) {
    CacheIndex idx(indexPath_);
    IndexCoherenceConfig coh;
    coh.shared = true;
    idx.setCoherenceConfig(coh);
    idx.put(makeEntry("a"));
    idx.persist();

    // No `replaceAll`, so no pack - which is also the right answer for a
    // read-through index, whose reads are single-key lookups.
    EXPECT_EQ(generation(), 0u);
    EXPECT_FALSE(fs::exists(packPath(1)));
    EXPECT_EQ(countTail(0, ".json"), 1);
    EXPECT_EQ(countTail(0, ".del"), 0) << "no pack to contradict, so no tombstones either";
}

// ── Pack framing ───────────────────────────────────────────────────────────

TEST_F(IndexLayoutFsTest, PackFramingSurvivesAwkwardKeys) {
    // The framing is `<keylen> <key><record>`, length-prefixed precisely so a
    // key containing the delimiter - or a newline - round-trips.
    const std::vector<std::string> cacheKeys = {
        "plain", "with space", "with\nnewline", "with\ttab", "trailing ", "9 9",
    };
    {
        CacheIndex writer(indexPath_);
        for (size_t i = 0; i < cacheKeys.size(); ++i)
            writer.put(makeEntry(cacheKeys[i], static_cast<int64_t>(i + 1)));
        writer.persist();
    }

    CacheIndex reader(indexPath_);
    reader.load();
    for (size_t i = 0; i < cacheKeys.size(); ++i) {
        auto got = reader.get(cacheKeys[i]);
        ASSERT_TRUE(got.has_value()) << "key: " << cacheKeys[i];
        EXPECT_EQ(got->cachedBytes, static_cast<int64_t>(i + 1));
    }
}

TEST_F(IndexLayoutFsTest, TruncatedPackYieldsTheRecordsBeforeTheDamage) {
    {
        CacheIndex writer(indexPath_);
        for (int i = 0; i < 20; ++i) writer.put(makeEntry("k" + std::to_string(i)));
        writer.persist();
    }
    // Lop off the last third. One bad line must not cost the whole index.
    const auto size = fs::file_size(packPath(1));
    fs::resize_file(packPath(1), size * 2 / 3);

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_GT(reader.getAll().size(), 0u) << "the intact prefix still loads";
    EXPECT_LT(reader.getAll().size(), 20u);
}

TEST_F(IndexLayoutFsTest, GetEntryReadsThroughTombstoneTailAndPack) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    idx.put(makeEntry("packed", 1));
    idx.put(makeEntry("tailed", 2));
    idx.put(makeEntry("deleted", 3));
    idx.persist();
    putAsDelta(idx, makeEntry("tailed", 222));
    idx.remove("deleted");
    idx.schedulePersist();

    // Straight at the adapter, which is the surface a read-through index uses.
    ScalarConfig cfg;
    cfg["indexFilePath"] = indexPath_;
    auto adapter = createIndexAdapterFromFactory("filesystem", cfg);
    ASSERT_TRUE(adapter != nullptr);

    auto packed = adapter->getEntry("packed");
    ASSERT_TRUE(packed.has_value()) << "found by scanning the pack";
    EXPECT_NE(packed->find("\"packed\""), std::string::npos);

    auto tailed = adapter->getEntry("tailed");
    ASSERT_TRUE(tailed.has_value());
    EXPECT_NE(tailed->find("222"), std::string::npos) << "the tail wins over the pack";

    EXPECT_FALSE(adapter->getEntry("deleted").has_value()) << "the tombstone wins over both";
    EXPECT_FALSE(adapter->getEntry("never-existed").has_value());
}

// ── Durability ─────────────────────────────────────────────────────────────

TEST_F(IndexLayoutFsTest, NoWriteLeavesATempFileBehind) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    for (int i = 0; i < 10; ++i) idx.put(makeEntry("k" + std::to_string(i)));
    idx.persist();
    putAsDelta(idx, makeEntry("k3", 9));
    idx.remove("k4");
    idx.schedulePersist();
    idx.persist();

    EXPECT_EQ(countTempFiles(), 0);
}

TEST_F(IndexLayoutFsTest, SurvivesThreeGenerationsOfProcess) {
    {
        CacheIndex a(indexPath_);
        a.put(makeEntry("first", 1));
        a.persist();
    }
    {
        CacheIndex b(indexPath_);
        b.load();
        b.put(makeEntry("second", 2));
        b.persist();
    }
    {
        CacheIndex c(indexPath_);
        c.load();
        c.put(makeEntry("third", 3));
        c.persist();
    }

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_EQ(reader.getAll().size(), 3u);
    EXPECT_EQ(reader.get("first")->cachedBytes, 1);
    EXPECT_EQ(reader.get("second")->cachedBytes, 2);
    EXPECT_EQ(reader.get("third")->cachedBytes, 3);
    EXPECT_EQ(generation(), 3u);
}

TEST_F(IndexLayoutFsTest, DisposeFlushKeepsTheCoalescedTail) {
    {
        CacheIndex idx(indexPath_);
        idx.put(makeEntry("a", 1));
        idx.persist();
        // A coalesced change with no explicit persist: the destructor's final
        // flush is a delta, so it lands as a tail record over the pack.
        idx.put(makeEntry("b", 2));
        idx.schedulePersist();
    }

    CacheIndex reader(indexPath_);
    reader.load();
    EXPECT_TRUE(reader.get("b").has_value()) << "dispose owes the tail a flush";
}

// Atomicity, asserted the only way that actually catches a truncating write: a
// reader hammering the file in parallel must never observe a partial one.
// Checking for leftover temp files does not, since a plain write leaves none.
//
// The pack is the exception, and this test passes with or without its atomic
// write. Nothing reads a pack until `entries.current` names it, and the pointer
// only moves once the pack is whole - so publication already provides what the
// rename would, and `writeFileAtomically` there is belt and braces. Only the
// pointer and the tail records are read at the name they are written to, which
// is where atomicity actually carries weight.
TEST_F(IndexLayoutFsTest, ConcurrentReaderNeverSeesAPartialPack) {
    CacheIndex idx(indexPath_);
    for (int i = 0; i < 1200; ++i) idx.put(makeFatEntry(std::to_string(i)));
    idx.persist();

    std::atomic<bool> stop{false};
    std::atomic<int> torn{0};
    std::atomic<int> reads{0};
    std::thread reader([&] {
        while (!stop.load()) {
            const uint64_t gen = generation();
            std::ifstream in(dir_ / ("entries.pack." + std::to_string(gen)), std::ios::binary);
            if (!in.good()) continue;
            std::string buf((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
            if (buf.empty()) continue;
            ++reads;
            // Every line must be whole: a length prefix, that many key bytes,
            // a parseable record, and a terminating newline.
            if (buf.back() != '\n') {
                ++torn;
                continue;
            }
            size_t pos = 0;
            while (pos < buf.size()) {
                const size_t sp = buf.find(' ', pos);
                if (sp == std::string::npos) {
                    ++torn;
                    break;
                }
                const size_t keyLen = static_cast<size_t>(std::stoull(buf.substr(pos, sp - pos)));
                const size_t recStart = sp + 1 + keyLen;
                const size_t eol = buf.find('\n', recStart);
                if (recStart > buf.size() || eol == std::string::npos) {
                    ++torn;
                    break;
                }
                if (nlohmann::json::parse(buf.substr(recStart, eol - recStart), nullptr, false)
                        .is_discarded()) {
                    ++torn;
                    break;
                }
                pos = eol + 1;
            }
        }
    });

    for (int i = 0; i < 40; ++i) {
        idx.put(makeFatEntry(std::to_string(i), i * 7));
        idx.persist();
    }
    stop = true;
    reader.join();

    EXPECT_GT(reads.load(), 0) << "the reader has to have seen something";
    EXPECT_EQ(torn.load(), 0) << "a pack is placed by rename, so it is whole or absent";
}

TEST_F(IndexLayoutFsTest, ConcurrentReaderNeverSeesAPartialMetaDoc) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    idx.put(makeEntry("a"));
    idx.persist();

    std::atomic<bool> stop{false};
    std::atomic<int> torn{0};
    std::atomic<int> reads{0};
    std::thread reader([&] {
        while (!stop.load()) {
            std::ifstream in(indexPath_);
            if (!in.good()) continue;
            std::string buf((std::istreambuf_iterator<char>(in)),
                            std::istreambuf_iterator<char>());
            if (buf.empty()) continue;
            ++reads;
            if (nlohmann::json::parse(buf, nullptr, false).is_discarded()) ++torn;
        }
    });

    for (int i = 0; i < 300; ++i) {
        idx.setLastActiveAt(1'700'000'000'000 + i);
        idx.persist();
    }
    stop = true;
    reader.join();

    EXPECT_GT(reads.load(), 0);
    EXPECT_EQ(torn.load(), 0) << "a torn meta doc reads as no meta doc, silently "
                                 "resetting lastActiveAt";
}

TEST_F(IndexLayoutFsTest, ConcurrentReaderNeverSeesAPartialTailRecord) {
    CacheIndex idx(indexPath_);
    makeWritesImmediate(idx);
    idx.put(makeHugeEntry("hammered"));
    idx.persist();
    putAsDelta(idx, makeHugeEntry("hammered", 1));

    std::atomic<bool> stop{false};
    std::atomic<int> torn{0};
    std::atomic<int> reads{0};
    std::thread reader([&] {
        while (!stop.load()) {
            std::error_code ec;
            for (auto it = fs::directory_iterator(tailDir(1), ec);
                 !ec && it != fs::directory_iterator(); it.increment(ec)) {
                if (it->path().extension() != ".json") continue;
                std::ifstream in(it->path(), std::ios::binary);
                if (!in.good()) continue;
                std::string buf((std::istreambuf_iterator<char>(in)),
                                std::istreambuf_iterator<char>());
                if (buf.empty()) continue;
                ++reads;
                if (nlohmann::json::parse(buf, nullptr, false).is_discarded()) ++torn;
            }
        }
    });

    for (int i = 0; i < 150; ++i) putAsDelta(idx, makeHugeEntry("hammered", i));
    stop = true;
    reader.join();

    EXPECT_GT(reads.load(), 0);
    EXPECT_EQ(torn.load(), 0) << "load() skips an unparseable record, leaving its bytes "
                                 "unaccounted and the cache over budget invisibly";
}

// ── The default backend is reached by name, like any other ─────────────────

TEST(IndexLayoutRegistry, FilesystemIsRegisteredUnderItsTypeName) {
    EXPECT_TRUE(hasIndexAdapterFactory("filesystem"))
        << "the default has a name, so it can be asked for and introspected";
    EXPECT_STREQ(FilesystemIndexAdapter::kTypeName, "filesystem");
}

TEST(IndexLayoutRegistry, FactoryAcceptsEitherBasePathOrAnExplicitIndexFilePath) {
    const auto dir = fs::temp_directory_path() / "mc_index_layout_registry";
    fs::remove_all(dir);
    fs::create_directories(dir);

    ScalarConfig byBase;
    byBase["basePath"] = dir.string();
    auto a = createIndexAdapterFromFactory("filesystem", byBase);
    ASSERT_TRUE(a != nullptr);
    a->putMeta("{}");
    EXPECT_TRUE(fs::exists(dir / "index.json")) << "basePath is what crosses the bridges";

    ScalarConfig byPath;
    byPath["indexFilePath"] = (dir / "custom.json").string();
    auto b = createIndexAdapterFromFactory("filesystem", byPath);
    ASSERT_TRUE(b != nullptr);
    b->putMeta("{}");
    EXPECT_TRUE(fs::exists(dir / "custom.json"));

    fs::remove_all(dir);
}

TEST(IndexLayoutRegistry, UnknownTypeNameResolvesToNothing) {
    EXPECT_FALSE(hasIndexAdapterFactory("no-such-backend"));
    EXPECT_EQ(createIndexAdapterFromFactory("no-such-backend", {}), nullptr);
}
