#include <gtest/gtest.h>
#include <algorithm>
#include <cstdint>
#include <mediacache/composite_store.h>
#include <mediacache/range_store.h>
#include <nlohmann/json.hpp>
#include <filesystem>
#include <fstream>
#include <thread>
#include <numeric>
#include <atomic>
#include <set>

namespace fs = std::filesystem;
using namespace mediacache;

class CompositeStoreTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<RangeStore> store_;
    std::unique_ptr<CompositeStore> composite_;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_composite_store";
        fs::remove_all(testDir_);
        store_ = std::make_unique<RangeStore>(testDir_);
        composite_ = std::make_unique<CompositeStore>(*store_);
    }

    void TearDown() override {
        composite_.reset();
        store_.reset();
        fs::remove_all(testDir_);
    }

    static std::vector<uint8_t> makeData(size_t size, uint8_t startVal = 0) {
        std::vector<uint8_t> data(size);
        std::iota(data.begin(), data.end(), startVal);
        return data;
    }
};

// --- write/read round-trip ---

TEST_F(CompositeStoreTest, WriteReadRoundtrip) {
    auto data = makeData(256, 1);
    composite_->writeMember("vid", "seg0", data.data(), data.size());

    auto out = composite_->readMember("vid", "seg0");
    ASSERT_TRUE(out.has_value());
    EXPECT_EQ(*out, data);
}

TEST_F(CompositeStoreTest, ReadUnknownMemberReturnsNullopt) {
    EXPECT_FALSE(composite_->readMember("vid", "missing").has_value());
}

// --- allocator: members append at nextOffset, distinct non-overlapping slots ---

TEST_F(CompositeStoreTest, MembersAppendSequentially) {
    auto a = makeData(100, 1);
    auto b = makeData(50, 2);
    auto c = makeData(75, 3);
    composite_->writeMember("vid", "a", a.data(), a.size());
    composite_->writeMember("vid", "b", b.data(), b.size());
    composite_->writeMember("vid", "c", c.data(), c.size());

    auto members = composite_->listMembers("vid");
    ASSERT_EQ(members.size(), 3u);

    std::set<int64_t> offsets;
    int64_t total = 0;
    for (const auto& m : members) {
        offsets.insert(m.offset);
        total += m.len;
        EXPECT_TRUE(m.present);
    }
    EXPECT_EQ(offsets.size(), 3u);  // all distinct
    EXPECT_EQ(total, 225);

    EXPECT_EQ(*composite_->readMember("vid", "a"), a);
    EXPECT_EQ(*composite_->readMember("vid", "b"), b);
    EXPECT_EQ(*composite_->readMember("vid", "c"), c);
}

// --- re-write same size reuses the slot; size change reallocates ---

TEST_F(CompositeStoreTest, ReWriteSameSizeReusesSlot) {
    auto v1 = makeData(64, 1);
    composite_->writeMember("vid", "x", v1.data(), v1.size());
    auto firstOffset = composite_->listMembers("vid").at(0).offset;

    auto v2 = makeData(64, 99);
    composite_->writeMember("vid", "x", v2.data(), v2.size());

    auto members = composite_->listMembers("vid");
    ASSERT_EQ(members.size(), 1u);
    EXPECT_EQ(members.at(0).offset, firstOffset);  // slot reused
    EXPECT_EQ(*composite_->readMember("vid", "x"), v2);
}

TEST_F(CompositeStoreTest, ReWriteDifferentSizeReallocates) {
    auto v1 = makeData(64, 1);
    composite_->writeMember("vid", "x", v1.data(), v1.size());
    auto v2 = makeData(128, 7);  // larger -> fresh appended slot
    composite_->writeMember("vid", "x", v2.data(), v2.size());

    auto members = composite_->listMembers("vid");
    ASSERT_EQ(members.size(), 1u);
    EXPECT_EQ(members.at(0).offset, 64);  // appended after the first 64 bytes
    EXPECT_EQ(members.at(0).len, 128);
    EXPECT_EQ(*composite_->readMember("vid", "x"), v2);
}

// --- presence derives from RangeMap coverage ---

TEST_F(CompositeStoreTest, HasMemberDerivedFromCoverage) {
    auto data = makeData(32, 5);
    composite_->writeMember("vid", "s", data.data(), data.size());
    EXPECT_TRUE(composite_->hasMember("vid", "s"));
    EXPECT_FALSE(composite_->hasMember("vid", "nope"));
}

// --- evict drops bytes, keeps slot, flips present:false ---

TEST_F(CompositeStoreTest, EvictMemberFlipsPresentKeepsSlot) {
    auto a = makeData(40, 1);
    auto b = makeData(40, 2);
    composite_->writeMember("vid", "a", a.data(), a.size());
    composite_->writeMember("vid", "b", b.data(), b.size());

    composite_->evictMember("vid", "a");

    EXPECT_FALSE(composite_->hasMember("vid", "a"));
    EXPECT_FALSE(composite_->readMember("vid", "a").has_value());
    EXPECT_TRUE(composite_->hasMember("vid", "b"));  // sibling untouched

    // Slot retained: member still listed, just present:false.
    auto members = composite_->listMembers("vid");
    ASSERT_EQ(members.size(), 2u);
    bool sawAbsentA = false;
    for (const auto& m : members) {
        if (m.id == "a") {
            sawAbsentA = true;
            EXPECT_FALSE(m.present);
        }
    }
    EXPECT_TRUE(sawAbsentA);
}

// --- reload safety: member map + index survive re-construction ---

TEST_F(CompositeStoreTest, SurvivesReload) {
    auto a = makeData(100, 1);
    auto b = makeData(60, 2);
    composite_->writeMember("vid", "a", a.data(), a.size());
    composite_->writeMember("vid", "b", b.data(), b.size());

    // Re-open from disk: new RangeStore must loadIndex for coverage; the member
    // map sidecar is read fresh on every call.
    auto store2 = std::make_unique<RangeStore>(testDir_);
    store2->loadIndex("vid");
    CompositeStore composite2(*store2);

    auto members = composite2.listMembers("vid");
    ASSERT_EQ(members.size(), 2u);
    for (const auto& m : members) EXPECT_TRUE(m.present);
    EXPECT_EQ(*composite2.readMember("vid", "a"), a);
    EXPECT_EQ(*composite2.readMember("vid", "b"), b);
}

// --- concurrent writes to one parent: non-overlapping, monotonic cursor ---

TEST_F(CompositeStoreTest, ConcurrentWritesAppendNonOverlapping) {
    constexpr int kThreads = 8;
    constexpr int kPerThread = 10;
    constexpr size_t kSize = 37;  // odd size to surface offset bugs

    std::vector<std::thread> threads;
    for (int t = 0; t < kThreads; ++t) {
        threads.emplace_back([&, t]() {
            for (int i = 0; i < kPerThread; ++i) {
                auto data = makeData(kSize, static_cast<uint8_t>(t * 31 + i));
                composite_->writeMember(
                    "vid", "m_" + std::to_string(t) + "_" + std::to_string(i),
                    data.data(), data.size());
            }
        });
    }
    for (auto& th : threads) th.join();

    auto members = composite_->listMembers("vid");
    ASSERT_EQ(members.size(), static_cast<size_t>(kThreads * kPerThread));

    // Every slot is distinct, non-overlapping, and present (no lost update on
    // the append cursor).
    std::vector<MemberInfo> sorted = members;
    std::sort(sorted.begin(), sorted.end(),
              [](const MemberInfo& x, const MemberInfo& y) {
                  return x.offset < y.offset;
              });
    int64_t expectedOffset = 0;
    for (const auto& m : sorted) {
        EXPECT_EQ(m.offset, expectedOffset);
        EXPECT_EQ(m.len, static_cast<int64_t>(kSize));
        EXPECT_TRUE(m.present);
        expectedOffset += m.len;
    }
}

// --- TTL recorded and persisted ---

TEST_F(CompositeStoreTest, TtlPersistedInSidecar) {
    auto data = makeData(16, 1);
    composite_->writeMember("vid", "withttl", data.data(), data.size(),
                            /*ttlSec=*/120);
    composite_->writeMember("vid", "nottl", data.data(), data.size());

    auto path = store_->metadataPath("vid", "members");
    std::ifstream f(path);
    ASSERT_TRUE(f.good());
    std::string content((std::istreambuf_iterator<char>(f)),
                        std::istreambuf_iterator<char>());
    auto j = nlohmann::json::parse(content);

    EXPECT_EQ(j["members"]["withttl"]["ttl"].get<int64_t>(), 120);
    // ttl omitted when unset, matching the web optional `ttl?`.
    EXPECT_FALSE(j["members"]["nottl"].contains("ttl"));
}

// --- sidecar JSON schema parity with web `${key}:members` ---

TEST_F(CompositeStoreTest, SidecarSchemaMatchesWeb) {
    auto a = makeData(10, 1);
    auto b = makeData(20, 2);
    composite_->writeMember("vid", "a", a.data(), a.size());
    composite_->writeMember("vid", "b", b.data(), b.size());

    auto path = store_->metadataPath("vid", "members");
    std::ifstream f(path);
    ASSERT_TRUE(f.good());
    std::string content((std::istreambuf_iterator<char>(f)),
                        std::istreambuf_iterator<char>());
    auto j = nlohmann::json::parse(content);

    ASSERT_TRUE(j.contains("nextOffset"));
    ASSERT_TRUE(j["nextOffset"].is_number_integer());
    EXPECT_EQ(j["nextOffset"].get<int64_t>(), 30);

    ASSERT_TRUE(j.contains("members"));
    ASSERT_TRUE(j["members"].is_object());
    ASSERT_TRUE(j["members"].contains("a"));
    EXPECT_EQ(j["members"]["a"]["offset"].get<int64_t>(), 0);
    EXPECT_EQ(j["members"]["a"]["len"].get<int64_t>(), 10);
    EXPECT_EQ(j["members"]["b"]["offset"].get<int64_t>(), 10);
    EXPECT_EQ(j["members"]["b"]["len"].get<int64_t>(), 20);
}

// --- corrupt sidecar -> start fresh (no throw) ---

TEST_F(CompositeStoreTest, CorruptSidecarStartsFresh) {
    auto data = makeData(16, 1);
    composite_->writeMember("vid", "a", data.data(), data.size());

    auto path = store_->metadataPath("vid", "members");
    std::ofstream(path) << "{ this is not valid json";

    // Reads tolerate the corruption (treated as empty map).
    EXPECT_FALSE(composite_->readMember("vid", "a").has_value());
    EXPECT_TRUE(composite_->listMembers("vid").empty());

    // A subsequent write recovers cleanly from a fresh map.
    composite_->writeMember("vid", "b", data.data(), data.size());
    EXPECT_TRUE(composite_->hasMember("vid", "b"));
}

// --- Segmented mode: write/read/evict + real disk reclaim ---

TEST_F(CompositeStoreTest, SegmentedModeWriteReadEvict) {
    constexpr int64_t kSeg = 1024;
    store_->setStorageMode("vid", VideoStorageMode::Segmented, kSeg);

    auto a = makeData(kSeg, 1);  // exactly one segment
    auto b = makeData(kSeg, 2);
    composite_->writeMember("vid", "a", a.data(), a.size());
    composite_->writeMember("vid", "b", b.data(), b.size());
    EXPECT_EQ(store_->getCachedBytes("vid"), 2 * kSeg);

    EXPECT_EQ(*composite_->readMember("vid", "a"), a);

    composite_->evictMember("vid", "a");
    EXPECT_FALSE(composite_->hasMember("vid", "a"));
    EXPECT_TRUE(composite_->hasMember("vid", "b"));
    // Segment 0 unlinked -> real disk reclaim (only b's segment remains).
    EXPECT_EQ(store_->getCachedBytes("vid"), kSeg);
}

// --- member-id convention shared with web ---

TEST_F(CompositeStoreTest, ByteRangeMemberIdFormat) {
    EXPECT_EQ(CompositeStore::byteRangeMemberId("https://x/v.mp4", 0, 1024),
              "https://x/v.mp4#0-1024");
}
