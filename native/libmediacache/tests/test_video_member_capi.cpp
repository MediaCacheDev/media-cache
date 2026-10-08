#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/mediacache.h>
#include <filesystem>
#include <vector>
#include <string>
#include <cstring>
#include <chrono>
#include <numeric>

namespace fs = std::filesystem;

// Exercises the mc_video_member_* C-API - the per-video Layer-2 surface wrapping
// the C++ VideoMemberStore. The C-API harness has no HTTP client, so the network
// path (fetchThrough miss) is covered by the C++ test (test_video_member_store);
// here we validate the C marshalling: ids, read/write, cache-gated fetch, the
// signed-URL resolver bridge, and on-disk persistence across reload.
class VideoMemberCapiTest : public ::testing::Test {
protected:
    fs::path testDir_;
    mc_cache_t cache_ = nullptr;

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_vms_capi";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        cache_ = makeCache();
        ASSERT_NE(cache_, nullptr);
    }

    void TearDown() override {
        if (cache_) mc_destroy(cache_);
        fs::remove_all(testDir_);
    }

    mc_cache_t makeCache(
        int64_t (*resolver)(const char*, char*, int, void*) = nullptr,
        void* resolver_ctx = nullptr) {
        mc_config_t cfg;
        mc_config_init(&cfg);
        std::string base = testDir_.string();
        cfg.base_path = base.c_str();
        cfg.resolve_signed_url = resolver;
        cfg.resolve_signed_url_ctx = resolver_ctx;
        return mc_create(&cfg);
    }

    static mc_video_member_config_t baseConfig(const char* strategy = nullptr) {
        mc_video_member_config_t c;
        mc_video_member_config_init(&c);
        c.strategy = strategy;
        c.include_query_string = 1;
        return c;
    }

    static std::vector<uint8_t> makeData(size_t n, uint8_t start = 0) {
        std::vector<uint8_t> v(n);
        std::iota(v.begin(), v.end(), start);
        return v;
    }
};

// Counting resolver: writes "signed://<key>?n=<calls>" and a far-future expiry
// (expiry is epoch MILLISECONDS, matching isSignedUrlExpired) so the session
// reuses it until a force-refresh.
struct ResolverState { int calls = 0; };
static int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}
static int64_t countingResolver(const char* cacheKey, char* out, int out_size,
                                void* ctx) {
    auto* st = static_cast<ResolverState*>(ctx);
    st->calls++;
    std::string signed_ = std::string("signed://") + cacheKey +
                          "?n=" + std::to_string(st->calls);
    std::snprintf(out, static_cast<size_t>(out_size), "%s", signed_.c_str());
    return nowMs() + 600000;  // 10 min ahead → reused until force-refresh
}

TEST_F(VideoMemberCapiTest, CreateDestroyAndParentKey) {
    auto cfg = baseConfig();
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    ASSERT_NE(vms, nullptr);

    char cacheKey[256] = {0};
    EXPECT_EQ(mc_video_member_parent_cache_key(vms, cacheKey, sizeof(cacheKey)), 0);  // empty pre-note

    mc_video_member_note(vms, "https://cdn/v.m3u8", /*is_manifest=*/1);
    int len = mc_video_member_parent_cache_key(vms, cacheKey, sizeof(cacheKey));
    EXPECT_GT(len, 0);
    EXPECT_GT(std::strlen(cacheKey), 0u);

    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, ExplicitCacheKeyDrivesParentKey) {
    auto cfg = baseConfig();
    cfg.cache_key = "custom-parent";
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    ASSERT_NE(vms, nullptr);

    // Parent key is the explicit cache_key regardless of the noted manifest URL.
    mc_video_member_note(vms, "https://cdn/v.m3u8?token=abc", /*is_manifest=*/1);
    char cacheKey[256] = {0};
    int len = mc_video_member_parent_cache_key(vms, cacheKey, sizeof(cacheKey));
    EXPECT_GT(len, 0);
    EXPECT_STREQ(cacheKey, "custom-parent");

    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, MemberIdSchemeMatchesWeb) {
    auto cfg = baseConfig();
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    const char* master = "https://cdn/v.m3u8";
    mc_video_member_note(vms, master, 1);

    char id[256];
    // Master manifest → "manifest".
    mc_video_member_id(vms, master, -1, -1, id, sizeof(id));
    EXPECT_STREQ(id, "manifest");

    // Other URL → the raw URL.
    mc_video_member_id(vms, "https://cdn/seg1.ts", -1, -1, id, sizeof(id));
    EXPECT_STREQ(id, "https://cdn/seg1.ts");

    // Closed byte range → "#start-end".
    mc_video_member_id(vms, "https://cdn/v.mp4", 0, 1024, id, sizeof(id));
    EXPECT_STREQ(id, "https://cdn/v.mp4#0-1024");

    // Open-ended (to_bytes < 0) → "#start-".
    mc_video_member_id(vms, "https://cdn/v.mp4", 100, -1, id, sizeof(id));
    EXPECT_STREQ(id, "https://cdn/v.mp4#100-");

    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, WriteReadRoundtrip) {
    auto cfg = baseConfig();
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    auto data = makeData(200, 3);
    mc_video_member_write(vms, "https://cdn/seg0.ts", data.data(), data.size(),
                          MC_MEMBER_SEGMENT, -1, -1);

    std::vector<uint8_t> buf(200);
    int n = mc_video_member_read(vms, "https://cdn/seg0.ts", -1, -1, buf.data(),
                                 buf.size());
    ASSERT_EQ(n, 200);
    EXPECT_EQ(buf, data);

    // Unknown member → -1.
    EXPECT_EQ(mc_video_member_read(vms, "https://cdn/nope.ts", -1, -1, buf.data(),
                                   buf.size()),
              -1);
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, ReadReturnsFullLengthAndTruncates) {
    auto cfg = baseConfig();
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    auto data = makeData(100, 5);
    mc_video_member_write(vms, "https://cdn/seg.ts", data.data(), data.size(),
                          MC_MEMBER_SEGMENT, -1, -1);

    // Probe-friendly: copies what fits but returns the FULL length so the caller
    // can size a buffer (unlike mc_composite_read_member's truncate-return).
    std::vector<uint8_t> small(30);
    int n = mc_video_member_read(vms, "https://cdn/seg.ts", -1, -1, small.data(),
                                 small.size());
    EXPECT_EQ(n, 100);
    EXPECT_EQ(std::vector<uint8_t>(data.begin(), data.begin() + 30), small);

    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, FetchThroughServesCachedMemberWithoutNetwork) {
    auto cfg = baseConfig();  // CacheFirst
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    auto data = makeData(64, 9);
    mc_video_member_write(vms, "https://cdn/seg.ts", data.data(), data.size(),
                          MC_MEMBER_SEGMENT, -1, -1);

    std::vector<uint8_t> buf(64);
    int n = mc_video_member_fetch_through(vms, "https://cdn/seg.ts",
                                          MC_MEMBER_SEGMENT, -1, -1, buf.data(),
                                          buf.size());
    ASSERT_EQ(n, 64);
    EXPECT_EQ(buf, data);
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, FetchThroughCacheOnlyMissReturnsNegative) {
    auto cfg = baseConfig("cache-only");
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    std::vector<uint8_t> buf(64);
    int n = mc_video_member_fetch_through(vms, "https://cdn/missing.ts",
                                          MC_MEMBER_SEGMENT, -1, -1, buf.data(),
                                          buf.size());
    EXPECT_EQ(n, -1);  // cache-only miss → graceful failure, no exception
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, SignUrlResolvesReusesAndForceRefreshes) {
    ResolverState st;
    auto cfg = baseConfig();
    cfg.resolve_signed_url = countingResolver;
    cfg.resolve_signed_url_ctx = &st;
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    char url[256];
    int len = mc_video_member_sign_url(vms, "https://cdn/seg.ts", 0, url,
                                       sizeof(url));
    EXPECT_GT(len, 0);
    EXPECT_STREQ(url, "signed://https://cdn/seg.ts?n=1");
    EXPECT_EQ(st.calls, 1);

    // Reused while unexpired - resolver not called again.
    mc_video_member_sign_url(vms, "https://cdn/seg.ts", 0, url, sizeof(url));
    EXPECT_STREQ(url, "signed://https://cdn/seg.ts?n=1");
    EXPECT_EQ(st.calls, 1);

    // force_refresh re-resolves.
    mc_video_member_sign_url(vms, "https://cdn/seg.ts", 1, url, sizeof(url));
    EXPECT_STREQ(url, "signed://https://cdn/seg.ts?n=2");
    EXPECT_EQ(st.calls, 2);

    // invalidate → next sign re-resolves.
    mc_video_member_invalidate_signed_url(vms, "https://cdn/seg.ts");
    mc_video_member_sign_url(vms, "https://cdn/seg.ts", 0, url, sizeof(url));
    EXPECT_EQ(st.calls, 3);

    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, SignUrlNoResolverReturnsUrlUnchanged) {
    auto cfg = baseConfig();  // no resolver, cache has none either
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    char url[256];
    int len = mc_video_member_sign_url(vms, "https://cdn/seg.ts", 0, url,
                                       sizeof(url));
    EXPECT_STREQ(url, "https://cdn/seg.ts");
    EXPECT_EQ(len, static_cast<int>(std::strlen("https://cdn/seg.ts")));
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, InheritsCacheLevelResolver) {
    // Rebuild the cache WITH a cache-level resolver; the member store leaves its
    // own resolver NULL and must inherit it.
    mc_destroy(cache_);
    ResolverState st;
    cache_ = makeCache(countingResolver, &st);
    ASSERT_NE(cache_, nullptr);

    auto cfg = baseConfig();  // resolve_signed_url == NULL → inherit
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    char url[256];
    mc_video_member_sign_url(vms, "https://cdn/seg.ts", 0, url, sizeof(url));
    EXPECT_STREQ(url, "signed://https://cdn/seg.ts?n=1");
    EXPECT_EQ(st.calls, 1);
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, MembersPersistAcrossReload) {
    {
        auto cfg = baseConfig();
        mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
        mc_video_member_note(vms, "https://cdn/v.m3u8", 1);
        auto data = makeData(150, 11);
        mc_video_member_write(vms, "https://cdn/seg7.ts", data.data(),
                              data.size(), MC_MEMBER_SEGMENT, -1, -1);
        mc_video_member_destroy(vms);
    }

    // Reload the whole cache from disk, re-note the same master, read the member.
    mc_destroy(cache_);
    cache_ = makeCache();
    ASSERT_NE(cache_, nullptr);

    auto cfg = baseConfig();
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    std::vector<uint8_t> buf(150);
    int n = mc_video_member_read(vms, "https://cdn/seg7.ts", -1, -1, buf.data(),
                                 buf.size());
    ASSERT_EQ(n, 150);
    EXPECT_EQ(buf, makeData(150, 11));
    mc_video_member_destroy(vms);
}

// ── TTL: 0 is a value, not an absence ──────────────────────────────────────
//
// The initialisers exist because a zero-filled struct would otherwise ask for
// "expire immediately" on every TTL field. Once a caller starts from them, a 0
// they set themselves has to survive the trip to the parent entry - that is
// what makes the next read revalidate the manifest.

TEST_F(VideoMemberCapiTest, InitialisersLeaveTtlsUnset) {
    mc_config_t cfg;
    std::memset(&cfg, 0xAB, sizeof(cfg));  // start from garbage, not zeroes
    mc_config_init(&cfg);
    EXPECT_EQ(cfg.ttl, MC_TTL_UNSET);
    EXPECT_EQ(cfg.base_path, nullptr);  // everything else still zeroed

    mc_get_options_t opts;
    std::memset(&opts, 0xAB, sizeof(opts));
    mc_get_options_init(&opts);
    EXPECT_EQ(opts.ttl, MC_TTL_UNSET);

    mc_video_member_config_t vcfg;
    std::memset(&vcfg, 0xAB, sizeof(vcfg));
    mc_video_member_config_init(&vcfg);
    EXPECT_EQ(vcfg.ttl_sec, MC_TTL_UNSET);
    EXPECT_EQ(vcfg.manifest_ttl_sec, MC_TTL_UNSET);
    EXPECT_EQ(vcfg.segment_ttl_sec, MC_TTL_UNSET);
    EXPECT_EQ(vcfg.key_ttl_sec, MC_TTL_UNSET);
    EXPECT_EQ(vcfg.strategy, nullptr);

    // NULL is a no-op rather than a crash.
    mc_config_init(nullptr);
    mc_get_options_init(nullptr);
    mc_video_member_config_init(nullptr);
}

TEST_F(VideoMemberCapiTest, ParentTtlZeroExpiresImmediately) {
    auto cfg = baseConfig();
    cfg.cache_key = "zero-ttl-video";
    cfg.ttl_sec = 0;
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    ASSERT_NE(vms, nullptr);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    auto data = makeData(64);
    mc_video_member_write(vms, "https://cdn/seg0.ts", data.data(), data.size(),
                          MC_MEMBER_SEGMENT, -1, -1);

    mc_entry_t entry{};
    ASSERT_EQ(mc_get_entry(cache_, "zero-ttl-video", &entry), 1);
    EXPECT_NE(entry.expires_at, 0);  // 0 here would mean "never expires"
    EXPECT_LE(entry.expires_at, nowMs());
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, ParentTtlUnsetLeavesNoExpiry) {
    auto cfg = baseConfig();  // ttl_sec left at MC_TTL_UNSET by the initialiser
    cfg.cache_key = "unset-ttl-video";
    mc_video_member_t vms = mc_video_member_create(cache_, &cfg);
    ASSERT_NE(vms, nullptr);
    mc_video_member_note(vms, "https://cdn/v.m3u8", 1);

    auto data = makeData(64);
    mc_video_member_write(vms, "https://cdn/seg0.ts", data.data(), data.size(),
                          MC_MEMBER_SEGMENT, -1, -1);

    mc_entry_t entry{};
    ASSERT_EQ(mc_get_entry(cache_, "unset-ttl-video", &entry), 1);
    EXPECT_EQ(entry.expires_at, 0);
    mc_video_member_destroy(vms);
}

TEST_F(VideoMemberCapiTest, NullArgsAreSafe) {
    EXPECT_EQ(mc_video_member_create(nullptr, nullptr), nullptr);
    auto cfg = baseConfig();
    EXPECT_EQ(mc_video_member_create(cache_, nullptr), nullptr);
    EXPECT_EQ(mc_video_member_create(nullptr, &cfg), nullptr);

    // Verbs on a NULL handle must not crash.
    mc_video_member_note(nullptr, "x", 1);
    char buf[16];
    EXPECT_EQ(mc_video_member_parent_cache_key(nullptr, buf, sizeof(buf)), 0);
    EXPECT_EQ(mc_video_member_read(nullptr, "x", -1, -1, nullptr, 0), -1);
    mc_video_member_destroy(nullptr);
}
