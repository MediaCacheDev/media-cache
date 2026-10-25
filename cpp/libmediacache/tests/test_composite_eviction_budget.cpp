#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/video_member_store.h>
#include <mediacache/platform_http.h>
#include <algorithm>
#include <filesystem>
#include <numeric>
#include <regex>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

/**
 * Regression for design §8.1 ("stop the leak"): a composite parent
 * (HLS/DASH / VideoMemberStore) must keep its CacheEntry.cachedBytes in step
 * with Layer-1 coverage, so it counts toward the eviction budget and a
 * scheduled sweep can reclaim it. Before the fix, composite parents stayed at
 * 0 bytes and were invisible to the budget - sweeps never fired on video data.
 */
class CompositeEvictionBudgetTest : public ::testing::Test {
protected:
    fs::path tmpDir_;
    std::shared_ptr<MockPlatformHttp> http_;
    std::unique_ptr<MediaCache> cache_;

    static constexpr const char* kMaster = "https://cdn.example.com/master.m3u8";

    void SetUp() override {
        tmpDir_ = fs::temp_directory_path() /
                  ("mc_composite_budget_" +
                   std::to_string(std::hash<std::thread::id>{}(
                       std::this_thread::get_id())));
        fs::remove_all(tmpDir_);
        fs::create_directories(tmpDir_);
        http_ = std::make_shared<MockPlatformHttp>();
    }

    void TearDown() override {
        cache_.reset();
        fs::remove_all(tmpDir_);
    }

    static std::vector<uint8_t> makeData(size_t n, uint8_t start = 0) {
        std::vector<uint8_t> v(n);
        std::iota(v.begin(), v.end(), start);
        return v;
    }
};

TEST_F(CompositeEvictionBudgetTest, MemberWritesUpdateParentCachedBytes) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;  // generous: no eviction here
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);

    auto seg = makeData(300, 1);
    vms->write("https://cdn.example.com/seg0.ts", seg.data(), seg.size(),
               MemberKind::Segment);

    const std::string parentCacheKey = vms->parentCacheKey();
    ASSERT_FALSE(parentCacheKey.empty());

    auto entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->cachedBytes, 300);  // seeded on parent registration

    auto seg2 = makeData(450, 2);
    vms->write("https://cdn.example.com/seg1.ts", seg2.data(), seg2.size(),
               MemberKind::Segment);

    entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->cachedBytes, 750);  // grows with coverage (no longer leaks)
}

TEST_F(CompositeEvictionBudgetTest, MemberEvictDecrementsParentCachedBytes) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);

    auto a = makeData(300, 1);
    auto b = makeData(200, 2);
    vms->write("https://cdn.example.com/a.ts", a.data(), a.size(),
               MemberKind::Segment);
    vms->write("https://cdn.example.com/b.ts", b.data(), b.size(),
               MemberKind::Segment);

    const std::string parentCacheKey = vms->parentCacheKey();
    ASSERT_EQ(cache_->getMetadata(parentCacheKey)->cachedBytes, 500);

    // Evict one member's bytes directly through the composite store.
    cache_->compositeStore().evictMember(
        parentCacheKey, vms->memberId("https://cdn.example.com/a.ts"));

    auto entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->cachedBytes, 200);  // decremented to remaining coverage
}

TEST_F(CompositeEvictionBudgetTest, ScheduledSweepReclaimsCompositeOverBudget) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000;  // tiny budget
    config.http = http_;
    config.proactiveSweep.enabled = true;
    config.proactiveSweep.targetPercent = 50;  // sweep down to 500 bytes
    cache_ = std::make_unique<MediaCache>(config);

    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);

    // Write 1200 bytes of members → over the 1000-byte budget.
    for (int i = 0; i < 4; ++i) {
        auto seg = makeData(300, static_cast<uint8_t>(i));
        vms->write("https://cdn.example.com/seg" + std::to_string(i) + ".ts",
                   seg.data(), seg.size(), MemberKind::Segment);
    }

    const std::string parentCacheKey = vms->parentCacheKey();
    ASSERT_TRUE(cache_->getMetadata(parentCacheKey).has_value());
    EXPECT_EQ(cache_->getMetadata(parentCacheKey)->cachedBytes, 1200);

    // Before the fix this is a no-op (budget sees 0 bytes); now it fires.
    int evicted = cache_->runProactiveSweep();
    EXPECT_GT(evicted, 0);

    // Composite parent (video-level granularity) is reclaimed wholesale.
    EXPECT_FALSE(cache_->getMetadata(parentCacheKey).has_value());
}

// ── Phase 2: packed chunk table (design §6) ────────────────────────────────

TEST_F(CompositeEvictionBudgetTest, PackedChunkTableRecordsMembers) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);

    auto a = makeData(300, 1);
    auto b = makeData(450, 2);
    vms->write("https://cdn.example.com/a.ts", a.data(), a.size(),
               MemberKind::Segment);
    vms->write("https://cdn.example.com/b.ts", b.data(), b.size(),
               MemberKind::Segment);

    const std::string parentCacheKey = vms->parentCacheKey();
    auto entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());

    // One packed record per member instead of one index row per segment.
    EXPECT_EQ(entry->chunks.size(), 2u);

    const std::string idA = vms->memberId("https://cdn.example.com/a.ts");
    const std::string idB = vms->memberId("https://cdn.example.com/b.ts");
    ASSERT_TRUE(entry->chunks.count(idA));
    ASSERT_TRUE(entry->chunks.count(idB));
    EXPECT_EQ(entry->chunks.at(idA).length, 300);
    EXPECT_EQ(entry->chunks.at(idB).length, 450);
    // Offsets are the synthetic append layout: a@0, b@300.
    EXPECT_EQ(entry->chunks.at(idA).offset, 0);
    EXPECT_EQ(entry->chunks.at(idB).offset, 300);
    EXPECT_GT(entry->chunks.at(idA).createdAt, 0);
    EXPECT_GT(entry->chunks.at(idA).lastAccessedAt, 0);

    // cachedBytes stays == Σ packed chunk lengths.
    int64_t packed = 0;
    for (const auto& [id, c] : entry->chunks) packed += c.length;
    EXPECT_EQ(packed, entry->cachedBytes);
}

TEST_F(CompositeEvictionBudgetTest, EvictDropsPackedChunkRecord) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);

    auto a = makeData(300, 1);
    auto b = makeData(450, 2);
    vms->write("https://cdn.example.com/a.ts", a.data(), a.size(),
               MemberKind::Segment);
    vms->write("https://cdn.example.com/b.ts", b.data(), b.size(),
               MemberKind::Segment);

    const std::string parentCacheKey = vms->parentCacheKey();
    const std::string idA = vms->memberId("https://cdn.example.com/a.ts");

    cache_->compositeStore().evictMember(parentCacheKey, idA);

    auto entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->chunks.size(), 1u);    // dropped record for the evicted member
    EXPECT_FALSE(entry->chunks.count(idA));
    EXPECT_EQ(entry->cachedBytes, 450);     // stays == Σ remaining chunk lengths
}

TEST_F(CompositeEvictionBudgetTest, PackedChunkTableSurvivesReload) {
    const std::string parentCacheKey = [&] {
        MediaCacheConfig config;
        config.basePath = tmpDir_.string();
        config.maxSizeBytes = 1'000'000;
        config.http = http_;
        cache_ = std::make_unique<MediaCache>(config);

        auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
        vms->note(kMaster, /*isManifest=*/true);
        auto a = makeData(300, 1);
        auto b = makeData(450, 2);
        vms->write("https://cdn.example.com/a.ts", a.data(), a.size(),
                   MemberKind::Segment);
        vms->write("https://cdn.example.com/b.ts", b.data(), b.size(),
                   MemberKind::Segment);
        // onCompositeCoverageChanged persists the index on each member write, so
        // the packed table is already on disk here - no explicit flush needed.
        return vms->parentCacheKey();
    }();

    // Re-open from disk: the packed table must round-trip through index JSON.
    cache_.reset();
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    auto entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->chunks.size(), 2u);
    EXPECT_EQ(entry->cachedBytes, 750);
    int64_t packed = 0;
    for (const auto& [id, c] : entry->chunks) packed += c.length;
    EXPECT_EQ(packed, 750);
}

// ── Phase 3: composite-aware eviction + evictionGranularity:"chunk" ─────────

TEST_F(CompositeEvictionBudgetTest, ChunkGranularitySweepEvictsIndividualChunks) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000;  // tiny budget
    config.http = http_;
    config.proactiveSweep.enabled = true;
    config.proactiveSweep.targetPercent = 50;  // sweep down to 500 bytes
    cache_ = std::make_unique<MediaCache>(config);

    // Chunk eviction is asked for, not inferred from the storage shape.
    VideoMemberStoreConfig vmsCfg;
    vmsCfg.storageMode = VideoStorageMode::Segmented;
    vmsCfg.videoEvictionMode = VideoShape::Chunk;
    auto vms = cache_->createVideoMemberStore(vmsCfg);
    vms->note(kMaster, /*isManifest=*/true);

    for (int i = 0; i < 4; ++i) {
        auto seg = makeData(300, static_cast<uint8_t>(i));
        vms->write("https://cdn.example.com/seg" + std::to_string(i) + ".ts",
                   seg.data(), seg.size(), MemberKind::Segment);
    }

    const std::string parentCacheKey = vms->parentCacheKey();
    auto entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "chunk");
    EXPECT_EQ(entry->cachedBytes, 1200);
    EXPECT_EQ(entry->chunks.size(), 4u);

    int evicted = cache_->runProactiveSweep();
    EXPECT_GT(evicted, 0);

    // Parent SURVIVES (chunk-level): only enough individual chunks are dropped to
    // fall under the target - unlike the video-granularity wholesale reclaim.
    entry = cache_->getMetadata(parentCacheKey);
    ASSERT_TRUE(entry.has_value());
    EXPECT_LE(entry->cachedBytes, 500);
    EXPECT_FALSE(entry->chunks.empty());
    EXPECT_LT(entry->chunks.size(), 4u);  // some - but not all - chunks evicted
    // cachedBytes stays consistent with the surviving packed records.
    int64_t packed = 0;
    for (const auto& [id, c] : entry->chunks) packed += c.length;
    EXPECT_EQ(packed, entry->cachedBytes);
}

// ── Phase 4: composite/range-aware reconciliation (design §9.7) ─────────────

TEST_F(CompositeEvictionBudgetTest, SyncAfterRestartKeepsCompositeEntry) {
    const std::string parentCacheKey = [&] {
        MediaCacheConfig config;
        config.basePath = tmpDir_.string();
        config.maxSizeBytes = 1'000'000;
        config.http = http_;
        cache_ = std::make_unique<MediaCache>(config);

        auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
        vms->note(kMaster, /*isManifest=*/true);
        auto seg = makeData(300, 1);
        vms->write("https://cdn.example.com/seg0.ts", seg.data(), seg.size(),
                   MemberKind::Segment);
        return vms->parentCacheKey();
    }();

    // Re-open: RangeStore's in-memory coverage starts empty. A sync() that
    // judged by getCachedBytes() WITHOUT hydrating coverage would wrongly orphan
    // the valid video. The fix loads the per-key manifest before judging.
    cache_.reset();
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    auto result = cache_->sync(/*removeOrphans=*/true);

    EXPECT_TRUE(std::find(result.orphanedEntries.begin(),
                          result.orphanedEntries.end(),
                          parentCacheKey) == result.orphanedEntries.end());
    ASSERT_TRUE(cache_->getMetadata(parentCacheKey).has_value());
    EXPECT_EQ(cache_->getMetadata(parentCacheKey)->cachedBytes, 300);
}

TEST_F(CompositeEvictionBudgetTest, AdaptiveDefaultsToWholeEviction) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    cache_ = std::make_unique<MediaCache>(config);

    // Adaptive parents are always chunk-*stored*, but what eviction reclaims is
    // still the caller's choice and defaults to the whole video - the storage
    // shape no longer decides it.
    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);
    auto seg = makeData(300, 1);
    vms->write("https://cdn.example.com/seg0.ts", seg.data(), seg.size(),
               MemberKind::Segment);

    auto entry = cache_->getMetadata(vms->parentCacheKey());
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "whole");
}

TEST_F(CompositeEvictionBudgetTest, AdaptiveHonoursCacheLevelChunkEviction) {
    MediaCacheConfig config;
    config.basePath = tmpDir_.string();
    config.maxSizeBytes = 1'000'000;
    config.http = http_;
    // No storage mode set: adaptive is chunk-stored regardless, so chunk
    // eviction is available without the promotion dance progressive needs.
    config.videoEvictionMode = VideoShape::Chunk;
    cache_ = std::make_unique<MediaCache>(config);

    auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
    vms->note(kMaster, /*isManifest=*/true);
    auto seg = makeData(300, 1);
    vms->write("https://cdn.example.com/seg0.ts", seg.data(), seg.size(),
               MemberKind::Segment);

    auto entry = cache_->getMetadata(vms->parentCacheKey());
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "chunk");
}

// ── Composite state folded into the index record (design §6.5 / p8) ────────
// Per-key coverage AND the member-map sidecar must live in the index entry
// (no `.index/<hash>.json`, `.members.json`, or `.signed-urls.json` sidecars)
// and survive a full cache restart, hydrating reads from the index.
TEST_F(CompositeEvictionBudgetTest, CompositeStateFoldedIntoIndexAndSurvivesRestart) {
    const std::string segUrl = "https://cdn.example.com/seg0.ts";
    auto seg = makeData(300, 7);
    std::string parentCacheKey;

    {
        MediaCacheConfig config;
        config.basePath = tmpDir_.string();
        config.maxSizeBytes = 1'000'000;
        config.http = http_;
        cache_ = std::make_unique<MediaCache>(config);

        auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
        vms->note(kMaster, /*isManifest=*/true);
        vms->write(segUrl, seg.data(), seg.size(), MemberKind::Segment);
        parentCacheKey = vms->parentCacheKey();
        ASSERT_FALSE(parentCacheKey.empty());

        // Coverage AND the member map are folded into the entry record.
        auto entry = cache_->getMetadata(parentCacheKey);
        ASSERT_TRUE(entry.has_value());
        EXPECT_FALSE(entry->coverage.empty());
        EXPECT_EQ(entry->sidecars.count("members"), 1u);

        cache_.reset();  // ~MediaCache flushes the index durably
    }

    // No coverage OR metadata sidecar anywhere under the data tree, in any
    // layout. Coverage: `<16hex>.json` (Flat/Mirror) or `<hash>/index.json`
    // (Hashed). Member/signed-url sidecars: `*.members.json`/`members.json` and
    // `*.signed-urls.json`/`signed-urls.json`. All must be folded into the index.
    fs::path dataDir = tmpDir_ / "data";
    std::regex coverageName("^[0-9a-f]{16}\\.json$");
    auto endsWith = [](const std::string& s, const std::string& suf) {
        return s.size() >= suf.size() &&
               s.compare(s.size() - suf.size(), suf.size(), suf) == 0;
    };
    if (fs::exists(dataDir)) {
        for (auto& e : fs::recursive_directory_iterator(dataDir)) {
            if (!e.is_regular_file()) continue;
            std::string name = e.path().filename().string();
            EXPECT_FALSE(std::regex_match(name, coverageName))
                << "unexpected coverage sidecar: " << e.path();
            EXPECT_NE(name, "index.json")
                << "unexpected coverage sidecar: " << e.path();
            EXPECT_FALSE(endsWith(name, "members.json"))
                << "unexpected member-map sidecar: " << e.path();
            EXPECT_FALSE(endsWith(name, "signed-urls.json"))
                << "unexpected signed-url sidecar: " << e.path();
        }
    }

    // Restart over the same basePath: coverage is reloaded from the index.
    {
        MediaCacheConfig config;
        config.basePath = tmpDir_.string();
        config.maxSizeBytes = 1'000'000;
        config.http = http_;
        cache_ = std::make_unique<MediaCache>(config);

        auto entry = cache_->getMetadata(parentCacheKey);
        ASSERT_TRUE(entry.has_value());
        EXPECT_FALSE(entry->coverage.empty());  // survived via the index record

        // And the bytes are still served (coverage hydrated RangeStore on read).
        auto vms = cache_->createVideoMemberStore(VideoMemberStoreConfig{});
        vms->note(kMaster, /*isManifest=*/true);
        auto got = vms->readRaw(segUrl);
        ASSERT_TRUE(got.has_value());
        EXPECT_EQ(*got, seg);
    }
}

// ── version parity (README composite caveat) ────────────────────────────────
// The `version` content stamp must persist on the composite parent CacheEntry
// (web parity: stored, surfaced for change-detection) and survive a restart.
TEST_F(CompositeEvictionBudgetTest, VersionStampPersistsOnParentAndSurvivesRestart) {
    const std::string segUrl = "https://cdn.example.com/seg0.ts";
    auto seg = makeData(300, 9);
    std::string parentCacheKey;

    {
        MediaCacheConfig config;
        config.basePath = tmpDir_.string();
        config.maxSizeBytes = 1'000'000;
        config.http = http_;
        cache_ = std::make_unique<MediaCache>(config);

        VideoMemberStoreConfig vmsCfg;
        vmsCfg.version = "v2";
        auto vms = cache_->createVideoMemberStore(vmsCfg);
        vms->note(kMaster, /*isManifest=*/true);
        vms->write(segUrl, seg.data(), seg.size(), MemberKind::Segment);
        parentCacheKey = vms->parentCacheKey();
        ASSERT_FALSE(parentCacheKey.empty());

        auto entry = cache_->getMetadata(parentCacheKey);
        ASSERT_TRUE(entry.has_value());
        EXPECT_EQ(entry->version, "v2");  // stamped on the parent entry

        cache_.reset();
    }

    {
        MediaCacheConfig config;
        config.basePath = tmpDir_.string();
        config.maxSizeBytes = 1'000'000;
        config.http = http_;
        cache_ = std::make_unique<MediaCache>(config);

        auto entry = cache_->getMetadata(parentCacheKey);
        ASSERT_TRUE(entry.has_value());
        EXPECT_EQ(entry->version, "v2");  // survived via the index record
    }
}
