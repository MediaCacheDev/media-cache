#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/range_map.h>
#include <climits>

using namespace mediacache;

class RangeMapTest : public ::testing::Test {
protected:
    RangeMap rm;
};

// --- add / getAll ---

TEST_F(RangeMapTest, AddSingleRange) {
    rm.add(10, 20);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[0].toBytes, 20);
}

TEST_F(RangeMapTest, AddOverlappingRangesMerge) {
    rm.add(10, 20);
    rm.add(15, 25);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[0].toBytes, 25);
}

TEST_F(RangeMapTest, AddAdjacentRangesMerge) {
    rm.add(0, 5);
    rm.add(5, 10);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 10);
}

TEST_F(RangeMapTest, AddAdjacentRangesReverseOrder) {
    rm.add(5, 10);
    rm.add(0, 5);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 10);
}

TEST_F(RangeMapTest, AddNonAdjacentNoMerge) {
    rm.add(0, 5);
    rm.add(10, 15);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 2u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 5);
    EXPECT_EQ(all[1].fromBytes, 10);
    EXPECT_EQ(all[1].toBytes, 15);
}

TEST_F(RangeMapTest, AddSupersetMergesAll) {
    rm.add(10, 20);
    rm.add(30, 40);
    rm.add(50, 60);
    rm.add(5, 55);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 5);
    EXPECT_EQ(all[0].toBytes, 60);
}

TEST_F(RangeMapTest, AddDuplicateRangeNoChange) {
    rm.add(10, 20);
    rm.add(10, 20);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[0].toBytes, 20);
}

TEST_F(RangeMapTest, AddSubsetNoChange) {
    rm.add(10, 20);
    rm.add(12, 18);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[0].toBytes, 20);
}

TEST_F(RangeMapTest, AddEmptyRangeIgnored) {
    rm.add(10, 10);
    EXPECT_TRUE(rm.empty());
    rm.add(20, 15);
    EXPECT_TRUE(rm.empty());
}

TEST_F(RangeMapTest, AddMaintainsSortedOrder) {
    rm.add(30, 40);
    rm.add(10, 20);
    rm.add(50, 60);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 3u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[1].fromBytes, 30);
    EXPECT_EQ(all[2].fromBytes, 50);
}

TEST_F(RangeMapTest, AddBridgesGapBetweenTwoRanges) {
    rm.add(0, 10);
    rm.add(20, 30);
    rm.add(10, 20);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 30);
}

// --- remove ---

TEST_F(RangeMapTest, RemoveMiddleSplitsRange) {
    rm.add(0, 100);
    rm.remove(40, 60);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 2u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 40);
    EXPECT_EQ(all[1].fromBytes, 60);
    EXPECT_EQ(all[1].toBytes, 100);
}

TEST_F(RangeMapTest, RemoveFromStart) {
    rm.add(0, 100);
    rm.remove(0, 30);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 30);
    EXPECT_EQ(all[0].toBytes, 100);
}

TEST_F(RangeMapTest, RemoveFromEnd) {
    rm.add(0, 100);
    rm.remove(70, 100);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 70);
}

TEST_F(RangeMapTest, RemoveEntireRange) {
    rm.add(10, 20);
    rm.remove(10, 20);
    EXPECT_TRUE(rm.empty());
}

TEST_F(RangeMapTest, RemoveSuperset) {
    rm.add(10, 20);
    rm.remove(0, 100);
    EXPECT_TRUE(rm.empty());
}

TEST_F(RangeMapTest, RemoveNoOverlap) {
    rm.add(10, 20);
    rm.remove(30, 40);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[0].toBytes, 20);
}

TEST_F(RangeMapTest, RemoveFromEmpty) {
    rm.remove(0, 100);
    EXPECT_TRUE(rm.empty());
}

TEST_F(RangeMapTest, RemoveSpanningMultipleRanges) {
    rm.add(0, 10);
    rm.add(20, 30);
    rm.add(40, 50);
    rm.remove(5, 45);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 2u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 5);
    EXPECT_EQ(all[1].fromBytes, 45);
    EXPECT_EQ(all[1].toBytes, 50);
}

TEST_F(RangeMapTest, RemoveEmptyRangeIgnored) {
    rm.add(0, 100);
    rm.remove(50, 50);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 100);
}

// --- contains ---

TEST_F(RangeMapTest, ContainsFullyCovered) {
    rm.add(0, 100);
    EXPECT_TRUE(rm.contains(10, 20));
    EXPECT_TRUE(rm.contains(0, 100));
    EXPECT_TRUE(rm.contains(0, 1));
    EXPECT_TRUE(rm.contains(99, 100));
}

TEST_F(RangeMapTest, ContainsPartiallyCoveredReturnsFalse) {
    rm.add(10, 20);
    EXPECT_FALSE(rm.contains(5, 15));
    EXPECT_FALSE(rm.contains(15, 25));
    EXPECT_FALSE(rm.contains(0, 100));
}

TEST_F(RangeMapTest, ContainsNoCoverage) {
    rm.add(10, 20);
    EXPECT_FALSE(rm.contains(30, 40));
}

TEST_F(RangeMapTest, ContainsSpanningMultipleContiguousRanges) {
    rm.add(0, 10);
    rm.add(10, 20);
    rm.add(20, 30);
    EXPECT_TRUE(rm.contains(0, 30));
    EXPECT_TRUE(rm.contains(5, 25));
}

TEST_F(RangeMapTest, ContainsWithGapReturnsFalse) {
    rm.add(0, 10);
    rm.add(20, 30);
    EXPECT_FALSE(rm.contains(0, 30));
    EXPECT_FALSE(rm.contains(5, 25));
}

TEST_F(RangeMapTest, ContainsEmptyRangeReturnsTrue) {
    EXPECT_TRUE(rm.contains(10, 10));
    EXPECT_TRUE(rm.contains(0, 0));
}

TEST_F(RangeMapTest, ContainsOnEmpty) {
    EXPECT_FALSE(rm.contains(0, 10));
}

// --- overlaps ---

TEST_F(RangeMapTest, OverlapsPositive) {
    rm.add(10, 20);
    EXPECT_TRUE(rm.overlaps(15, 25));
    EXPECT_TRUE(rm.overlaps(5, 15));
    EXPECT_TRUE(rm.overlaps(10, 20));
    EXPECT_TRUE(rm.overlaps(12, 18));
    EXPECT_TRUE(rm.overlaps(0, 100));
}

TEST_F(RangeMapTest, OverlapsNegative) {
    rm.add(10, 20);
    EXPECT_FALSE(rm.overlaps(0, 10));
    EXPECT_FALSE(rm.overlaps(20, 30));
    EXPECT_FALSE(rm.overlaps(30, 40));
}

TEST_F(RangeMapTest, OverlapsEmptyRange) {
    rm.add(10, 20);
    EXPECT_FALSE(rm.overlaps(15, 15));
}

TEST_F(RangeMapTest, OverlapsOnEmpty) {
    EXPECT_FALSE(rm.overlaps(0, 100));
}

// --- getMissing ---

TEST_F(RangeMapTest, GetMissingFullyMissing) {
    auto missing = rm.getMissing(0, 100);
    ASSERT_EQ(missing.size(), 1u);
    EXPECT_EQ(missing[0].fromBytes, 0);
    EXPECT_EQ(missing[0].toBytes, 100);
}

TEST_F(RangeMapTest, GetMissingFullyCovered) {
    rm.add(0, 100);
    auto missing = rm.getMissing(10, 90);
    EXPECT_TRUE(missing.empty());
}

TEST_F(RangeMapTest, GetMissingWithGaps) {
    rm.add(10, 20);
    rm.add(30, 40);
    auto missing = rm.getMissing(0, 50);
    ASSERT_EQ(missing.size(), 3u);
    EXPECT_EQ(missing[0].fromBytes, 0);
    EXPECT_EQ(missing[0].toBytes, 10);
    EXPECT_EQ(missing[1].fromBytes, 20);
    EXPECT_EQ(missing[1].toBytes, 30);
    EXPECT_EQ(missing[2].fromBytes, 40);
    EXPECT_EQ(missing[2].toBytes, 50);
}

TEST_F(RangeMapTest, GetMissingPartialOverlapAtEdges) {
    rm.add(5, 15);
    rm.add(25, 35);
    auto missing = rm.getMissing(10, 30);
    ASSERT_EQ(missing.size(), 1u);
    EXPECT_EQ(missing[0].fromBytes, 15);
    EXPECT_EQ(missing[0].toBytes, 25);
}

TEST_F(RangeMapTest, GetMissingEmptyQuery) {
    rm.add(0, 100);
    auto missing = rm.getMissing(50, 50);
    EXPECT_TRUE(missing.empty());
}

// --- getTotalBytes ---

TEST_F(RangeMapTest, GetTotalBytesEmpty) {
    EXPECT_EQ(rm.getTotalBytes(), 0);
}

TEST_F(RangeMapTest, GetTotalBytesSingleRange) {
    rm.add(0, 100);
    EXPECT_EQ(rm.getTotalBytes(), 100);
}

TEST_F(RangeMapTest, GetTotalBytesMultipleRanges) {
    rm.add(0, 10);
    rm.add(20, 30);
    rm.add(40, 50);
    EXPECT_EQ(rm.getTotalBytes(), 30);
}

TEST_F(RangeMapTest, GetTotalBytesAfterMerge) {
    rm.add(0, 10);
    rm.add(5, 15);
    EXPECT_EQ(rm.getTotalBytes(), 15);
}

// --- getPercent ---

TEST_F(RangeMapTest, GetPercentFull) {
    rm.add(0, 100);
    EXPECT_DOUBLE_EQ(rm.getPercent(100), 100.0);
}

TEST_F(RangeMapTest, GetPercentHalf) {
    rm.add(0, 50);
    EXPECT_DOUBLE_EQ(rm.getPercent(100), 50.0);
}

TEST_F(RangeMapTest, GetPercentEmpty) {
    EXPECT_DOUBLE_EQ(rm.getPercent(100), 0.0);
}

TEST_F(RangeMapTest, GetPercentZeroTotal) {
    rm.add(0, 50);
    EXPECT_DOUBLE_EQ(rm.getPercent(0), 0.0);
}

TEST_F(RangeMapTest, GetPercentNegativeTotal) {
    rm.add(0, 50);
    EXPECT_DOUBLE_EQ(rm.getPercent(-1), 0.0);
}

// --- empty ---

TEST_F(RangeMapTest, EmptyOnNew) {
    EXPECT_TRUE(rm.empty());
}

TEST_F(RangeMapTest, NotEmptyAfterAdd) {
    rm.add(0, 1);
    EXPECT_FALSE(rm.empty());
}

TEST_F(RangeMapTest, EmptyAfterRemoveAll) {
    rm.add(0, 10);
    rm.remove(0, 10);
    EXPECT_TRUE(rm.empty());
}

// --- toJSON / fromJSON roundtrip ---

TEST_F(RangeMapTest, JSONRoundtripEmpty) {
    auto json = rm.toJSON();
    auto restored = RangeMap::fromJSON(json);
    EXPECT_TRUE(restored.empty());
    EXPECT_EQ(json, "[]");
}

TEST_F(RangeMapTest, JSONRoundtripSingle) {
    rm.add(10, 20);
    auto json = rm.toJSON();
    auto restored = RangeMap::fromJSON(json);
    auto all = restored.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 10);
    EXPECT_EQ(all[0].toBytes, 20);
}

TEST_F(RangeMapTest, JSONRoundtripMultiple) {
    rm.add(0, 10);
    rm.add(20, 30);
    rm.add(40, 50);
    auto json = rm.toJSON();
    auto restored = RangeMap::fromJSON(json);
    auto all = restored.getAll();
    ASSERT_EQ(all.size(), 3u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 10);
    EXPECT_EQ(all[1].fromBytes, 20);
    EXPECT_EQ(all[1].toBytes, 30);
    EXPECT_EQ(all[2].fromBytes, 40);
    EXPECT_EQ(all[2].toBytes, 50);
}

TEST_F(RangeMapTest, JSONFormat) {
    rm.add(0, 10);
    rm.add(20, 30);
    EXPECT_EQ(rm.toJSON(), "[[0,10],[20,30]]");
}

// --- Large values ---

TEST_F(RangeMapTest, LargeInt64Values) {
    int64_t big = INT64_MAX / 2;
    rm.add(big, big + 1000);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, big);
    EXPECT_EQ(all[0].toBytes, big + 1000);
    EXPECT_EQ(rm.getTotalBytes(), 1000);
    EXPECT_TRUE(rm.contains(big, big + 1000));
    EXPECT_FALSE(rm.contains(big - 1, big + 1000));
}

TEST_F(RangeMapTest, LargeRangeMerge) {
    int64_t big = 1'000'000'000'000LL;
    rm.add(big, big + 100);
    rm.add(big + 100, big + 200);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, big);
    EXPECT_EQ(all[0].toBytes, big + 200);
}

TEST_F(RangeMapTest, LargeRangeGetMissing) {
    int64_t big = 1'000'000'000'000LL;
    rm.add(big + 100, big + 200);
    auto missing = rm.getMissing(big, big + 300);
    ASSERT_EQ(missing.size(), 2u);
    EXPECT_EQ(missing[0].fromBytes, big);
    EXPECT_EQ(missing[0].toBytes, big + 100);
    EXPECT_EQ(missing[1].fromBytes, big + 200);
    EXPECT_EQ(missing[1].toBytes, big + 300);
}

// --- Stress / edge cases ---

TEST_F(RangeMapTest, ManySmallRangesMergeIntoOne) {
    for (int i = 0; i < 1000; ++i) {
        rm.add(i * 10, i * 10 + 10);
    }
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 10000);
}

TEST_F(RangeMapTest, ManySmallRangesReverseOrder) {
    for (int i = 999; i >= 0; --i) {
        rm.add(i * 10, i * 10 + 10);
    }
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 10000);
}

TEST_F(RangeMapTest, RemoveThenAddRestores) {
    rm.add(0, 100);
    rm.remove(30, 70);
    rm.add(30, 70);
    auto all = rm.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, 0);
    EXPECT_EQ(all[0].toBytes, 100);
}

TEST_F(RangeMapTest, JSONRoundtripLargeValues) {
    int64_t big = 1'000'000'000'000LL;
    rm.add(big, big + 500);
    auto json = rm.toJSON();
    auto restored = RangeMap::fromJSON(json);
    auto all = restored.getAll();
    ASSERT_EQ(all.size(), 1u);
    EXPECT_EQ(all[0].fromBytes, big);
    EXPECT_EQ(all[0].toBytes, big + 500);
}
