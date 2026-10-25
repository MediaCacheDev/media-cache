#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/blocking_reader.h>
#include <filesystem>
#include <thread>
#include <chrono>
#include <numeric>
#include <optional>
#include <unordered_map>

namespace fs = std::filesystem;
using namespace mediacache;

class RangeStoreTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<RangeStore> store_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_range_store";
        fs::remove_all(testDir_);
        store_ = std::make_unique<RangeStore>(testDir_);
    }

    void TearDown() override {
        store_.reset();
        fs::remove_all(testDir_);
    }

    static std::vector<uint8_t> makeData(size_t size, uint8_t startVal = 0) {
        std::vector<uint8_t> data(size);
        std::iota(data.begin(), data.end(), startVal);
        return data;
    }
};

// --- coverage that outlives its bytes ---

TEST_F(RangeStoreTest, CoverageBeyondTheFileIsRepairedRatherThanRetriedForever) {
    auto data = makeData(4096);
    store_->writeRange("k", 0, data.data(), data.size());
    store_->persistIndex("k");
    ASSERT_EQ(store_->getCachedBytes("k"), 4096);

    // The file loses its tail behind the store's back - a truncating crash, a
    // partial restore, a filesystem repair. Coverage still claims 4096 bytes.
    fs::path file;
    for (const auto& e : fs::recursive_directory_iterator(testDir_)) {
        if (e.is_regular_file() && fs::file_size(e.path()) == 4096) file = e.path();
    }
    ASSERT_FALSE(file.empty());
    fs::resize_file(file, 1024);

    // The read cannot succeed and must not pretend otherwise...
    EXPECT_FALSE(store_->readRange("k", 0, 4096).has_value());

    // ...and the impossible coverage is gone, so the refetch this triggers has
    // somewhere to land. Without the repair the store would re-record the same
    // unreadable range on every attempt and never serve the key again.
    EXPECT_EQ(store_->getCachedBytes("k"), 1024);
    EXPECT_TRUE(store_->readRange("k", 0, 1024).has_value());

    // The repair survives a reload - otherwise the next process start inherits
    // the same lie from the persisted manifest.
    RangeStore reopened(testDir_);
    reopened.loadIndex("k");
    EXPECT_EQ(reopened.getCachedBytes("k"), 1024);
}

// --- writeRange + readRange roundtrip ---

TEST_F(RangeStoreTest, WriteAndReadRoundtrip) {
    auto data = makeData(1024);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto result = store_->readRange("file1", 0, 1024);
    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, data);
}

TEST_F(RangeStoreTest, WriteAndReadAtOffset) {
    auto data = makeData(512, 42);
    store_->writeRange("file1", 2048, data.data(), data.size());

    auto result = store_->readRange("file1", 2048, 2560);
    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, data);
}

// --- Multiple non-overlapping chunks ---

TEST_F(RangeStoreTest, MultipleNonOverlappingChunks) {
    auto data1 = makeData(256, 10);
    auto data2 = makeData(256, 20);
    auto data3 = makeData(256, 30);

    store_->writeRange("file1", 0, data1.data(), data1.size());
    store_->writeRange("file1", 512, data2.data(), data2.size());
    store_->writeRange("file1", 1024, data3.data(), data3.size());

    auto r1 = store_->readRange("file1", 0, 256);
    ASSERT_TRUE(r1.has_value());
    EXPECT_EQ(*r1, data1);

    auto r2 = store_->readRange("file1", 512, 768);
    ASSERT_TRUE(r2.has_value());
    EXPECT_EQ(*r2, data2);

    auto r3 = store_->readRange("file1", 1024, 1280);
    ASSERT_TRUE(r3.has_value());
    EXPECT_EQ(*r3, data3);
}

// --- Overlapping writes (later write overwrites) ---

TEST_F(RangeStoreTest, OverlappingWriteOverwrites) {
    auto data1 = makeData(1024, 0);
    store_->writeRange("file1", 0, data1.data(), data1.size());

    auto overwrite = makeData(256, 99);
    store_->writeRange("file1", 100, overwrite.data(), overwrite.size());

    auto result = store_->readRange("file1", 100, 356);
    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, overwrite);
}

// --- readRange for uncached range returns nullopt ---

TEST_F(RangeStoreTest, ReadUncachedReturnsNullopt) {
    auto result = store_->readRange("file1", 0, 1024);
    EXPECT_FALSE(result.has_value());
}

TEST_F(RangeStoreTest, ReadPartiallyUncachedReturnsNullopt) {
    auto data = makeData(512);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto result = store_->readRange("file1", 0, 1024);
    EXPECT_FALSE(result.has_value());
}

// --- readAvailable returns partial data ---

TEST_F(RangeStoreTest, ReadAvailablePartialData) {
    auto data1 = makeData(256, 10);
    auto data2 = makeData(256, 20);
    store_->writeRange("file1", 0, data1.data(), data1.size());
    store_->writeRange("file1", 512, data2.data(), data2.size());

    auto partial = store_->readAvailable("file1", 0, 1024);
    ASSERT_EQ(partial.coveredRanges.size(), 2u);
    EXPECT_EQ(partial.coveredRanges[0].fromBytes, 0);
    EXPECT_EQ(partial.coveredRanges[0].toBytes, 256);
    EXPECT_EQ(partial.coveredRanges[1].fromBytes, 512);
    EXPECT_EQ(partial.coveredRanges[1].toBytes, 768);
    EXPECT_EQ(partial.data.size(), 512u);
}

TEST_F(RangeStoreTest, ReadAvailableEmptyKey) {
    auto partial = store_->readAvailable("nonexistent", 0, 1024);
    EXPECT_TRUE(partial.coveredRanges.empty());
    EXPECT_TRUE(partial.data.empty());
}

TEST_F(RangeStoreTest, ReadAvailableFullyCovered) {
    auto data = makeData(1024);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto partial = store_->readAvailable("file1", 100, 500);
    ASSERT_EQ(partial.coveredRanges.size(), 1u);
    EXPECT_EQ(partial.coveredRanges[0].fromBytes, 100);
    EXPECT_EQ(partial.coveredRanges[0].toBytes, 500);
    EXPECT_EQ(partial.data.size(), 400u);
}

// --- getMissing returns correct gaps ---

TEST_F(RangeStoreTest, GetMissingReturnsGaps) {
    auto data = makeData(256);
    store_->writeRange("file1", 0, data.data(), data.size());
    store_->writeRange("file1", 512, data.data(), data.size());

    auto missing = store_->getMissing("file1", 0, 1024);
    ASSERT_EQ(missing.size(), 2u);
    EXPECT_EQ(missing[0].fromBytes, 256);
    EXPECT_EQ(missing[0].toBytes, 512);
    EXPECT_EQ(missing[1].fromBytes, 768);
    EXPECT_EQ(missing[1].toBytes, 1024);
}

TEST_F(RangeStoreTest, GetMissingFullyMissing) {
    auto missing = store_->getMissing("file1", 0, 1024);
    ASSERT_EQ(missing.size(), 1u);
    EXPECT_EQ(missing[0].fromBytes, 0);
    EXPECT_EQ(missing[0].toBytes, 1024);
}

TEST_F(RangeStoreTest, GetMissingFullyCovered) {
    auto data = makeData(1024);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto missing = store_->getMissing("file1", 0, 1024);
    EXPECT_TRUE(missing.empty());
}

// --- isComplete ---

TEST_F(RangeStoreTest, IsCompleteWhenFullRangeWritten) {
    auto data = makeData(1000);
    store_->writeRange("file1", 0, data.data(), data.size());

    EXPECT_TRUE(store_->isComplete("file1", 1000));
}

TEST_F(RangeStoreTest, IsCompleteWhenPartiallyWritten) {
    auto data = makeData(500);
    store_->writeRange("file1", 0, data.data(), data.size());

    EXPECT_FALSE(store_->isComplete("file1", 1000));
}

TEST_F(RangeStoreTest, IsCompleteMultipleChunksCoveringFull) {
    auto data1 = makeData(500);
    auto data2 = makeData(500);
    store_->writeRange("file1", 0, data1.data(), data1.size());
    store_->writeRange("file1", 500, data2.data(), data2.size());

    EXPECT_TRUE(store_->isComplete("file1", 1000));
}

// --- getCachedBytes ---

TEST_F(RangeStoreTest, GetCachedBytesAccuracy) {
    auto data = makeData(512);
    store_->writeRange("file1", 0, data.data(), data.size());
    EXPECT_EQ(store_->getCachedBytes("file1"), 512);

    store_->writeRange("file1", 1024, data.data(), data.size());
    EXPECT_EQ(store_->getCachedBytes("file1"), 1024);
}

TEST_F(RangeStoreTest, GetCachedBytesEmptyKey) {
    EXPECT_EQ(store_->getCachedBytes("nonexistent"), 0);
}

TEST_F(RangeStoreTest, GetCachedBytesAdjacentMerged) {
    auto data1 = makeData(500);
    auto data2 = makeData(500);
    store_->writeRange("file1", 0, data1.data(), data1.size());
    store_->writeRange("file1", 500, data2.data(), data2.size());

    EXPECT_EQ(store_->getCachedBytes("file1"), 1000);
}

// --- wholeFile ---

TEST_F(RangeStoreTest, WholeFileReturnsPathWhenComplete) {
    auto data = makeData(1000);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto path = store_->wholeFile("file1", 1000);
    ASSERT_TRUE(path.has_value());
    EXPECT_TRUE(fs::exists(*path));
}

TEST_F(RangeStoreTest, WholeFileReturnsNulloptWhenIncomplete) {
    auto data = makeData(500);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto path = store_->wholeFile("file1", 1000);
    EXPECT_FALSE(path.has_value());
}

TEST_F(RangeStoreTest, WholeFileReturnsNulloptForMissingKey) {
    EXPECT_FALSE(store_->wholeFile("nonexistent", 1000).has_value());
}

// --- deleteAll ---

TEST_F(RangeStoreTest, DeleteAllRemovesEverything) {
    auto data = makeData(1024);
    store_->writeRange("file1", 0, data.data(), data.size());

    store_->deleteAll("file1");

    EXPECT_FALSE(store_->readRange("file1", 0, 1024).has_value());
    EXPECT_EQ(store_->getCachedBytes("file1"), 0);
    EXPECT_TRUE(store_->getRangeMap("file1").empty());
}

// --- deleteRange ---

TEST_F(RangeStoreTest, DeleteRangeUpdatesRangeMap) {
    auto data = makeData(1024);
    store_->writeRange("file1", 0, data.data(), data.size());

    store_->deleteRange("file1", 256, 768);

    auto rm = store_->getRangeMap("file1");
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 2u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 256);
    EXPECT_EQ(all[1].fromBytes, 768);
    EXPECT_EQ(all[1].toBytes, 1024);

    EXPECT_FALSE(store_->readRange("file1", 0, 1024).has_value());
    EXPECT_TRUE(store_->readRange("file1", 0, 256).has_value());
    EXPECT_TRUE(store_->readRange("file1", 768, 1024).has_value());
}

// --- persistIndex + loadIndex roundtrip ---

TEST_F(RangeStoreTest, PersistAndLoadIndexRoundtrip) {
    auto data = makeData(1024);
    store_->writeRange("file1", 0, data.data(), data.size());
    store_->writeRange("file1", 2048, data.data(), data.size());

    store_->persistIndex("file1");

    // Create a new store pointing at the same directory. Coverage hydrates
    // lazily on first access, so accessors see persisted ranges without an
    // explicit loadIndex() call.
    RangeStore store2(testDir_);
    EXPECT_EQ(store2.getCachedBytes("file1"), 2048);

    store2.loadIndex("file1");  // explicit load stays idempotent

    auto rm = store2.getRangeMap("file1");
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 2u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 1024);
    EXPECT_EQ(all[1].fromBytes, 2048);
    EXPECT_EQ(all[1].toBytes, 3072);

    auto result = store2.readRange("file1", 0, 1024);
    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, data);
}

TEST_F(RangeStoreTest, LoadIndexNonExistentFileIsNoOp) {
    store_->loadIndex("nonexistent");
    EXPECT_EQ(store_->getCachedBytes("nonexistent"), 0);
}

// --- Empty key behavior ---

TEST_F(RangeStoreTest, EmptyKeyBehavior) {
    auto data = makeData(256);
    store_->writeRange("", 0, data.data(), data.size());

    auto result = store_->readRange("", 0, 256);
    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, data);
}

// --- Different keys are isolated ---

TEST_F(RangeStoreTest, DifferentKeysIsolated) {
    auto data1 = makeData(256, 10);
    auto data2 = makeData(256, 20);

    store_->writeRange("key_a", 0, data1.data(), data1.size());
    store_->writeRange("key_b", 0, data2.data(), data2.size());

    auto r1 = store_->readRange("key_a", 0, 256);
    auto r2 = store_->readRange("key_b", 0, 256);
    ASSERT_TRUE(r1.has_value());
    ASSERT_TRUE(r2.has_value());
    EXPECT_EQ(*r1, data1);
    EXPECT_EQ(*r2, data2);
}

// --- getRangeMap ---

TEST_F(RangeStoreTest, GetRangeMapReturnsCorrectState) {
    auto data = makeData(512);
    store_->writeRange("file1", 100, data.data(), data.size());

    auto rm = store_->getRangeMap("file1");
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 100);
    EXPECT_EQ(all[0].toBytes, 612);
}

TEST_F(RangeStoreTest, GetRangeMapEmptyKey) {
    auto rm = store_->getRangeMap("nonexistent");
    EXPECT_TRUE(rm.empty());
}

// --- Zero-length edge cases ---

TEST_F(RangeStoreTest, ReadRangeZeroLengthReturnsEmpty) {
    auto result = store_->readRange("file1", 100, 100);
    ASSERT_TRUE(result.has_value());
    EXPECT_TRUE(result->empty());
}

TEST_F(RangeStoreTest, WriteZeroLengthIsNoOp) {
    auto data = makeData(256);
    store_->writeRange("file1", 0, data.data(), 0);
    EXPECT_EQ(store_->getCachedBytes("file1"), 0);
}

// --- BlockingReader tests ---

class BlockingReaderTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<RangeStore> store_;
    std::unique_ptr<TeeBuffer> teeBuffer_;
    std::unique_ptr<BlockingReader> reader_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_blocking_reader";
        fs::remove_all(testDir_);
        store_ = std::make_unique<RangeStore>(testDir_);
        teeBuffer_ = std::make_unique<TeeBuffer>();
        reader_ = std::make_unique<BlockingReader>(*store_, *teeBuffer_);
    }

    void TearDown() override {
        reader_.reset();
        teeBuffer_.reset();
        store_.reset();
        fs::remove_all(testDir_);
    }
};

TEST_F(BlockingReaderTest, FastPathReturnsImmediately) {
    std::vector<uint8_t> data(512, 0xAB);
    store_->writeRange("file1", 0, data.data(), data.size());

    auto result = reader_->readBlocking("file1", 0, 512,
                                        std::chrono::milliseconds(100));
    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, data);
}

TEST_F(BlockingReaderTest, TimeoutReturnsNullopt) {
    auto result = reader_->readBlocking("file1", 0, 512,
                                        std::chrono::milliseconds(50));
    EXPECT_FALSE(result.has_value());
}

TEST_F(BlockingReaderTest, BlocksUntilDataAvailable) {
    std::vector<uint8_t> data(512, 0xCD);

    std::thread writer([&]() {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        store_->writeRange("file1", 0, data.data(), data.size());
        reader_->notifyDataAvailable();
    });

    auto result = reader_->readBlocking("file1", 0, 512,
                                        std::chrono::milliseconds(5000));
    writer.join();

    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(*result, data);
}

TEST_F(BlockingReaderTest, NotifyWithPartialDataStillWaits) {
    std::vector<uint8_t> data1(256, 0xAA);
    std::vector<uint8_t> data2(256, 0xBB);

    std::thread writer([&]() {
        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        store_->writeRange("file1", 0, data1.data(), data1.size());
        reader_->notifyDataAvailable();

        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        store_->writeRange("file1", 256, data2.data(), data2.size());
        reader_->notifyDataAvailable();
    });

    auto result = reader_->readBlocking("file1", 0, 512,
                                        std::chrono::milliseconds(5000));
    writer.join();

    ASSERT_TRUE(result.has_value());
    EXPECT_EQ(result->size(), 512u);
}

// --- Injected coverage store (design §6.5 / p8) ---

namespace {
// In-memory IRangeIndexStore that records coverage instead of writing files.
class MockRangeIndexStore : public IRangeIndexStore {
public:
    std::unordered_map<std::string, RangeIndexRecord> records;
    int saves = 0, loads = 0, erases = 0;
    void save(const std::string& cacheKey, const RangeIndexRecord& rec) override {
        records[cacheKey] = rec;
        ++saves;
    }
    std::optional<RangeIndexRecord> load(const std::string& cacheKey) override {
        ++loads;
        auto it = records.find(cacheKey);
        if (it == records.end()) return std::nullopt;
        return it->second;
    }
    void erase(const std::string& cacheKey) override {
        records.erase(cacheKey);
        ++erases;
    }
};
}  // namespace

class RangeStoreIndexInjectionTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<RangeStore> store_;
    MockRangeIndexStore mock_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_range_store_inject";
        fs::remove_all(testDir_);
        store_ = std::make_unique<RangeStore>(testDir_);
        store_->setIndexStore(&mock_);
    }
    void TearDown() override {
        store_.reset();
        fs::remove_all(testDir_);
    }
};

// persistIndex routes the coverage record to the injected store and writes NO
// `.index/<hash>.json` file on disk.
TEST_F(RangeStoreIndexInjectionTest, PersistRoutesToInjectedStore) {
    std::vector<uint8_t> data(1024, 0xAB);
    store_->writeRange("vid", 0, data.data(), data.size());
    store_->persistIndex("vid");

    EXPECT_GE(mock_.saves, 1);
    ASSERT_EQ(mock_.records.count("vid"), 1u);
    EXPECT_FALSE(mock_.records["vid"].rangesJson.empty());

    // No per-key index file should exist (coverage lives in the injected store).
    EXPECT_FALSE(fs::exists(testDir_ / ".index"));
}

// loadIndex hydrates coverage from the injected store (data bytes still served).
TEST_F(RangeStoreIndexInjectionTest, LoadHydratesFromInjectedStore) {
    std::vector<uint8_t> data(512, 0x7);
    store_->writeRange("vid", 0, data.data(), data.size());
    store_->persistIndex("vid");

    // Fresh store over the same data dir, same injected coverage.
    auto store2 = std::make_unique<RangeStore>(testDir_);
    store2->setIndexStore(&mock_);
    store2->loadIndex("vid");
    EXPECT_GE(mock_.loads, 1);

    auto rm = store2->getRangeMap("vid");
    EXPECT_EQ(rm.getTotalBytes(), 512);
    auto bytes = store2->readRange("vid", 0, 512);
    ASSERT_TRUE(bytes.has_value());
    EXPECT_EQ(bytes->size(), 512u);
}

// deleteAll erases the coverage via the injected store.
TEST_F(RangeStoreIndexInjectionTest, DeleteAllErasesInjectedRecord) {
    std::vector<uint8_t> data(256, 0x1);
    store_->writeRange("vid", 0, data.data(), data.size());
    store_->persistIndex("vid");
    ASSERT_EQ(mock_.records.count("vid"), 1u);

    store_->deleteAll("vid");
    EXPECT_GE(mock_.erases, 1);
    EXPECT_EQ(mock_.records.count("vid"), 0u);
}
