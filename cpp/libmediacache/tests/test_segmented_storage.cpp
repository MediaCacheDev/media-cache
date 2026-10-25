// Tests for the native `segmented` video storage mode (Phase 6): single-source
// video stored as fixed-size segment files so chunk eviction reclaims real
// disk per segment, instead of the legacy sparse single-file (index-only)
// reclaim. Verifies write/read fidelity across segment boundaries, real
// per-segment unlink on deleteRange, whole-key cleanup, index round-trip, and
// that a complete key is read across segments rather than stitched to a file.
#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/range_store.h>
#include <filesystem>
#include <numeric>
#include <fstream>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

constexpr int64_t kSeg = 1024;  // tiny segments so a few KB spans many files

class SegmentedStorageTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<RangeStore> store_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_segmented";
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

    // Mirror layout, no filename → dataPath is `<base>/<key>`; segment files are
    // `<base>/<key>.seg.<N>`.
    fs::path segPath(const std::string& cacheKey, int64_t idx) const {
        return testDir_ / (cacheKey + ".seg." + std::to_string(idx));
    }
};

}  // namespace

// --- Write / read fidelity across segment boundaries ---

TEST_F(SegmentedStorageTest, WriteSpanningSegmentsRoundtrips) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    // 2600 bytes → segments 0,1 full + segment 2 partial (552 bytes).
    auto data = makeData(2600);
    store_->writeRange("vid", 0, data.data(), data.size());

    auto out = store_->readRange("vid", 0, 2600);
    ASSERT_TRUE(out.has_value());
    EXPECT_EQ(*out, data);

    // Read across a single segment boundary.
    auto mid = store_->readRange("vid", 1000, 1100);
    ASSERT_TRUE(mid.has_value());
    EXPECT_EQ(mid->size(), 100u);
    EXPECT_EQ((*mid)[0], data[1000]);
    EXPECT_EQ((*mid)[99], data[1099]);
}

TEST_F(SegmentedStorageTest, CreatesDiscreteSegmentFilesOnDisk) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(2600);
    store_->writeRange("vid", 0, data.data(), data.size());

    EXPECT_TRUE(fs::exists(segPath("vid", 0)));
    EXPECT_TRUE(fs::exists(segPath("vid", 1)));
    EXPECT_TRUE(fs::exists(segPath("vid", 2)));
    EXPECT_FALSE(fs::exists(segPath("vid", 3)));
    // No monolithic sparse file in segmented mode.
    EXPECT_FALSE(fs::exists(testDir_ / "vid"));
    // Full segments are exactly kSeg; the trailing one holds the remainder.
    EXPECT_EQ(fs::file_size(segPath("vid", 0)), static_cast<uintmax_t>(kSeg));
    EXPECT_EQ(fs::file_size(segPath("vid", 2)), 2600u - 2u * kSeg);
}

TEST_F(SegmentedStorageTest, ReadAvailableReturnsPartialAcrossSegments) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto a = makeData(kSeg, 1);
    auto b = makeData(kSeg, 2);
    store_->writeRange("vid", 0, a.data(), a.size());          // segment 0
    store_->writeRange("vid", 2 * kSeg, b.data(), b.size());   // segment 2 (gap at 1)

    auto partial = store_->readAvailable("vid", 0, 3 * kSeg);
    // Covered = segment 0 and segment 2 only (segment 1 is a gap).
    ASSERT_EQ(partial.coveredRanges.size(), 2u);
    EXPECT_EQ(partial.coveredRanges[0].fromBytes, 0);
    EXPECT_EQ(partial.coveredRanges[0].toBytes, kSeg);
    EXPECT_EQ(partial.coveredRanges[1].fromBytes, 2 * kSeg);
    EXPECT_EQ(partial.coveredRanges[1].toBytes, 3 * kSeg);
    EXPECT_EQ(partial.data.size(), static_cast<size_t>(2 * kSeg));
}

// --- deleteRange reclaims real disk per segment ---

TEST_F(SegmentedStorageTest, DeleteRangeUnlinksFullySpannedSegment) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(3 * kSeg);
    store_->writeRange("vid", 0, data.data(), data.size());
    ASSERT_TRUE(fs::exists(segPath("vid", 1)));

    // Evict exactly segment 1's byte range.
    store_->deleteRange("vid", kSeg, 2 * kSeg);

    // Segment 1 file is gone (real reclaim); 0 and 2 remain.
    EXPECT_FALSE(fs::exists(segPath("vid", 1)));
    EXPECT_TRUE(fs::exists(segPath("vid", 0)));
    EXPECT_TRUE(fs::exists(segPath("vid", 2)));

    // Index no longer reports the evicted range; reads of it miss.
    EXPECT_FALSE(store_->readRange("vid", kSeg, 2 * kSeg).has_value());
    // Surviving segments still read correctly.
    auto seg0 = store_->readRange("vid", 0, kSeg);
    ASSERT_TRUE(seg0.has_value());
    EXPECT_EQ((*seg0)[0], data[0]);
}

TEST_F(SegmentedStorageTest, DeleteRangeKeepsPartiallyCoveredSegment) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(2 * kSeg);
    store_->writeRange("vid", 0, data.data(), data.size());

    // Remove only the first half of segment 0 - file must stay (bytes remain).
    store_->deleteRange("vid", 0, kSeg / 2);
    EXPECT_TRUE(fs::exists(segPath("vid", 0)));

    // Surviving half still readable.
    auto half = store_->readRange("vid", kSeg / 2, kSeg);
    ASSERT_TRUE(half.has_value());
    EXPECT_EQ((*half)[0], data[kSeg / 2]);
}

TEST_F(SegmentedStorageTest, DeleteRangeUnlinksTrailingPartialSegment) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    // 1500 bytes → segment 0 full + segment 1 partial (476 bytes).
    auto data = makeData(1500);
    store_->writeRange("vid", 0, data.data(), data.size());
    ASSERT_TRUE(fs::exists(segPath("vid", 1)));

    // Evict the trailing partial segment's actual bytes.
    store_->deleteRange("vid", kSeg, 1500);
    EXPECT_FALSE(fs::exists(segPath("vid", 1)));
    EXPECT_TRUE(fs::exists(segPath("vid", 0)));
}

TEST_F(SegmentedStorageTest, DeleteAllRemovesEverySegmentFile) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(3 * kSeg + 10);
    store_->writeRange("vid", 0, data.data(), data.size());
    for (int i = 0; i <= 3; ++i) ASSERT_TRUE(fs::exists(segPath("vid", i)));

    store_->deleteAll("vid");
    for (int i = 0; i <= 3; ++i) EXPECT_FALSE(fs::exists(segPath("vid", i)));
    EXPECT_EQ(store_->getCachedBytes("vid"), 0);
}

// --- Accounting parity with sparse mode ---

TEST_F(SegmentedStorageTest, CachedBytesAndCompleteTrackGlobalRanges) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(2 * kSeg);
    store_->writeRange("vid", 0, data.data(), data.size());

    EXPECT_EQ(store_->getCachedBytes("vid"), 2 * kSeg);
    EXPECT_TRUE(store_->isComplete("vid", 2 * kSeg));
    EXPECT_FALSE(store_->isComplete("vid", 3 * kSeg));

    auto missing = store_->getMissing("vid", 0, 3 * kSeg);
    ASSERT_EQ(missing.size(), 1u);
    EXPECT_EQ(missing[0].fromBytes, 2 * kSeg);
    EXPECT_EQ(missing[0].toBytes, 3 * kSeg);
}

// --- Index persistence round-trip ---

TEST_F(SegmentedStorageTest, IndexPersistRestoresSegmentedMode) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(2600);
    store_->writeRange("vid", 0, data.data(), data.size());
    store_->persistIndex("vid");

    // Fresh store over the same dir, reload index → segmented reads work and
    // segmented deletes reclaim (proving the mode survived).
    auto store2 = std::make_unique<RangeStore>(testDir_);
    store2->loadIndex("vid");

    auto out = store2->readRange("vid", 0, 2600);
    ASSERT_TRUE(out.has_value());
    EXPECT_EQ(*out, data);

    store2->deleteRange("vid", 0, kSeg);
    EXPECT_FALSE(fs::exists(segPath("vid", 0)));
    EXPECT_TRUE(fs::exists(segPath("vid", 1)));
}

// --- A complete segmented key has no whole file; it reads across segments ---

TEST_F(SegmentedStorageTest, CompleteKeyHasNoWholeFileAndWritesNoCopy) {
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);
    auto data = makeData(2600);
    store_->writeRange("vid", 0, data.data(), data.size());

    EXPECT_FALSE(store_->wholeFile("vid", 2600).has_value());
    auto read = store_->readRange("vid", 0, 2600);
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, data);

    // Only the segment files: nothing stitched together beside them.
    size_t files = 0;
    for (const auto& e : fs::recursive_directory_iterator(testDir_)) {
        if (e.is_regular_file() && e.path().filename().string().find(".seg.") == std::string::npos &&
            e.path().parent_path().filename() != ".index") {
            ADD_FAILURE() << "unexpected file " << e.path();
        }
        if (e.is_regular_file()) ++files;
    }
    EXPECT_GE(files, 3u);
}
