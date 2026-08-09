#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/mediacache.h>
#include <filesystem>
#include <fstream>
#include <vector>
#include <string>
#include <cstring>
#include <numeric>

namespace fs = std::filesystem;

class CompositeCapiTest : public ::testing::Test {
protected:
    fs::path testDir_;
    mc_cache_t cache_ = nullptr;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_composite_capi";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);

        mc_config_t cfg;
        std::memset(&cfg, 0, sizeof(cfg));
        std::string base = testDir_.string();
        cfg.base_path = base.c_str();
        cfg.default_ttl = MC_TTL_UNSET;
        cache_ = mc_create(&cfg);
        ASSERT_NE(cache_, nullptr);
    }

    void TearDown() override {
        if (cache_) mc_destroy(cache_);
        fs::remove_all(testDir_);
    }

    static std::vector<uint8_t> makeData(size_t n, uint8_t start = 0) {
        std::vector<uint8_t> v(n);
        std::iota(v.begin(), v.end(), start);
        return v;
    }
};

TEST_F(CompositeCapiTest, WriteReadHasMember) {
    auto data = makeData(128, 7);
    mc_composite_write_member(cache_, "vid", "seg0", data.data(),
                              static_cast<int64_t>(data.size()), MC_TTL_UNSET);

    EXPECT_EQ(mc_composite_has_member(cache_, "vid", "seg0"), 1);
    EXPECT_EQ(mc_composite_has_member(cache_, "vid", "missing"), 0);

    std::vector<uint8_t> buf(128);
    int n = mc_composite_read_member(cache_, "vid", "seg0", buf.data(), buf.size());
    ASSERT_EQ(n, 128);
    EXPECT_EQ(buf, data);
}

TEST_F(CompositeCapiTest, ReadUnknownReturnsNegative) {
    std::vector<uint8_t> buf(16);
    EXPECT_EQ(mc_composite_read_member(cache_, "vid", "nope", buf.data(),
                                       buf.size()), -1);
}

TEST_F(CompositeCapiTest, ListMembersReportsPresence) {
    auto a = makeData(40, 1);
    auto b = makeData(60, 2);
    mc_composite_write_member(cache_, "vid", "a", a.data(), a.size(), MC_TTL_UNSET);
    mc_composite_write_member(cache_, "vid", "b", b.data(), b.size(), MC_TTL_UNSET);

    mc_member_t out[8];
    int count = mc_composite_list_members(cache_, "vid", out, 8);
    ASSERT_EQ(count, 2);

    int64_t total = 0;
    for (int i = 0; i < count; ++i) {
        EXPECT_EQ(out[i].present, 1);
        total += out[i].len;
    }
    EXPECT_EQ(total, 100);
}

TEST_F(CompositeCapiTest, EvictMemberFlipsPresence) {
    auto a = makeData(32, 1);
    mc_composite_write_member(cache_, "vid", "a", a.data(), a.size(), MC_TTL_UNSET);
    EXPECT_EQ(mc_composite_has_member(cache_, "vid", "a"), 1);

    mc_composite_evict_member(cache_, "vid", "a");
    EXPECT_EQ(mc_composite_has_member(cache_, "vid", "a"), 0);

    // Slot retained -> still listed, present:false.
    mc_member_t out[4];
    int count = mc_composite_list_members(cache_, "vid", out, 4);
    ASSERT_EQ(count, 1);
    EXPECT_EQ(out[0].present, 0);
}

TEST_F(CompositeCapiTest, ReadTruncatesToBuffer) {
    auto a = makeData(100, 5);
    mc_composite_write_member(cache_, "vid", "a", a.data(), a.size(), MC_TTL_UNSET);

    std::vector<uint8_t> small(30);
    int n = mc_composite_read_member(cache_, "vid", "a", small.data(), small.size());
    ASSERT_EQ(n, 30);
    EXPECT_EQ(std::vector<uint8_t>(a.begin(), a.begin() + 30), small);
}

TEST_F(CompositeCapiTest, ByteRangeMemberIdConvention) {
    char buf[128];
    int len = mc_composite_byte_range_member_id("https://x/v.mp4", 0, 1024, buf,
                                                sizeof(buf));
    EXPECT_EQ(std::string(buf), "https://x/v.mp4#0-1024");
    EXPECT_EQ(len, static_cast<int>(std::string("https://x/v.mp4#0-1024").size()));

    // Truncation: returns full length, writes NUL-terminated prefix.
    char tiny[8];
    int full = mc_composite_byte_range_member_id("https://x/v.mp4", 0, 1024, tiny,
                                                 sizeof(tiny));
    EXPECT_EQ(full, static_cast<int>(std::string("https://x/v.mp4#0-1024").size()));
    EXPECT_EQ(std::strlen(tiny), 7u);
}

TEST_F(CompositeCapiTest, TtlForwardedToMember) {
    auto a = makeData(16, 1);
    mc_composite_write_member(cache_, "vid", "a", a.data(), a.size(),
                              /*ttl_sec=*/90);
    // Round-trips through storage and is still present/readable.
    EXPECT_EQ(mc_composite_has_member(cache_, "vid", "a"), 1);
}

// Range fields on mc_get route into the offset path. Exercised cache-only
// (no network in the C-API test harness): seed the whole resource via mc_put,
// then read a sub-window back through a ranged mc_get.
TEST_F(CompositeCapiTest, GetRangeCacheOnlyServesWindow) {
    const char* url = "https://x/video.mp4";
    auto data = makeData(500, 0);
    char key[256];
    int rc = mc_put(cache_, url, data.data(),
                    static_cast<int64_t>(data.size()), nullptr, key, sizeof(key));
    ASSERT_EQ(rc, 0);  // mc_put returns 0 on success; key written to key_out

    mc_get_options_t o;
    std::memset(&o, 0, sizeof(o));
    o.strategy = 3;        // CacheOnly
    o.strategy_set = 1;
    o.priority = 1;        // Normal
    o.include_query_string = -1;
    o.ttl = MC_TTL_UNSET;
    o.range_start = 100;
    o.range_end = 200;     // exclusive → 100 bytes

    mc_get_result_t r = mc_get(cache_, url, &o);
    ASSERT_NE(r.uri, nullptr);
    EXPECT_EQ(r.size_bytes, 100);
    EXPECT_EQ(r.from_cache, 1);

    std::ifstream f(r.uri, std::ios::binary);
    ASSERT_TRUE(f.good());
    std::vector<uint8_t> got(100);
    f.seekg(100);
    f.read(reinterpret_cast<char*>(got.data()), 100);
    EXPECT_EQ(got, std::vector<uint8_t>(data.begin() + 100, data.begin() + 200));
}

// A miss with no cached bytes + CacheOnly returns an empty uri (no crash).
TEST_F(CompositeCapiTest, GetRangeCacheOnlyMissReturnsNoUri) {
    mc_get_options_t o;
    std::memset(&o, 0, sizeof(o));
    o.strategy = 3;  // CacheOnly
    o.strategy_set = 1;
    o.priority = 1;
    o.include_query_string = -1;
    o.ttl = MC_TTL_UNSET;
    o.range_start = 0;
    o.range_end = 64;

    mc_get_result_t r = mc_get(cache_, "https://x/missing.mp4", &o);
    EXPECT_TRUE(r.uri == nullptr || r.uri[0] == '\0');
}

// ── Layer-1 offset-addressed chunks (write/read/ranges/evict) ───────────────

TEST_F(CompositeCapiTest, Layer1WriteReadChunk) {
    auto a = makeData(64, 10);
    auto b = makeData(64, 200);
    // Two non-contiguous chunks under one parent key.
    mc_composite_write_chunk(cache_, "vid1", 0,   a.data(), (int64_t)a.size());
    mc_composite_write_chunk(cache_, "vid1", 256, b.data(), (int64_t)b.size());

    std::vector<uint8_t> buf(64);
    int n = mc_composite_read_chunk(cache_, "vid1", 0, 64, buf.data(), buf.size());
    ASSERT_EQ(n, 64);
    EXPECT_EQ(buf, a);

    n = mc_composite_read_chunk(cache_, "vid1", 256, 64, buf.data(), buf.size());
    ASSERT_EQ(n, 64);
    EXPECT_EQ(buf, b);

    // A gap (not written) is not fully present → -1.
    EXPECT_EQ(mc_composite_read_chunk(cache_, "vid1", 100, 64, buf.data(), buf.size()), -1);
}

TEST_F(CompositeCapiTest, Layer1GetRangesAndEvictChunk) {
    auto a = makeData(64, 10);
    auto b = makeData(64, 200);
    mc_composite_write_chunk(cache_, "vid2", 0,   a.data(), (int64_t)a.size());
    mc_composite_write_chunk(cache_, "vid2", 256, b.data(), (int64_t)b.size());

    int64_t ranges[8];
    int pairs = mc_composite_get_ranges(cache_, "vid2", ranges, 4);
    ASSERT_EQ(pairs, 2);
    EXPECT_EQ(ranges[0], 0);   EXPECT_EQ(ranges[1], 64);
    EXPECT_EQ(ranges[2], 256); EXPECT_EQ(ranges[3], 320);

    // Evict the first chunk → only the second range remains.
    mc_composite_evict_chunk(cache_, "vid2", 0, 64);
    pairs = mc_composite_get_ranges(cache_, "vid2", ranges, 4);
    ASSERT_EQ(pairs, 1);
    EXPECT_EQ(ranges[0], 256); EXPECT_EQ(ranges[1], 320);

    std::vector<uint8_t> buf(64);
    EXPECT_EQ(mc_composite_read_chunk(cache_, "vid2", 0, 64, buf.data(), buf.size()), -1);
}
