#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <chrono>
#include <filesystem>
#include <numeric>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

std::vector<uint8_t> bytesOf(const std::string& s) {
    return std::vector<uint8_t>(s.begin(), s.end());
}

std::vector<uint8_t> makeData(size_t n, uint8_t start = 0) {
    std::vector<uint8_t> v(n);
    std::iota(v.begin(), v.end(), start);
    return v;
}

HttpResponse okBody(std::vector<uint8_t> body) {
    HttpResponse r;
    r.statusCode = 200;
    r.body = std::move(body);
    return r;
}

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

}  // namespace

// Exercises MediaCache::warmVideoSection - the native mirror of the web
// get()/prefetch() composite warm path: parse HLS/DASH manifests with the
// existing HlsManager/DashManager, window the chosen variant's segments by a
// seconds range, and fetch-through each member into a single VideoMemberStore.
class WarmVideoSectionTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::shared_ptr<MockPlatformHttp> http_;
    std::unique_ptr<MediaCache> cache_;

    static constexpr const char* kBase = "https://cdn.example.com/";

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_warm";
        fs::remove_all(testDir_);
        fs::create_directories(testDir_);
        http_ = std::make_shared<MockPlatformHttp>();

        MediaCacheConfig cfg;
        cfg.basePath = testDir_.string();
        cfg.ttl = -1;
        cfg.http = http_;
        cache_ = std::make_unique<MediaCache>(cfg);
    }

    void TearDown() override {
        cache_.reset();
        fs::remove_all(testDir_);
    }

    std::unique_ptr<VideoMemberStore> makeStore(
        const std::string& strategy = CacheStrategy::CacheFirst) {
        VideoMemberStoreConfig c;
        c.strategy = strategy;
        c.manifestTtl = -1;
        c.segmentTtl = -1;
        c.keyTtl = -1;
        return cache_->createVideoMemberStore(std::move(c));
    }

    std::string url(const std::string& rel) { return std::string(kBase) + rel; }
};

TEST_F(WarmVideoSectionTest, WarmsHlsMasterMediaSecondsWindow) {
    // Master → one media playlist, 6 × 2s segments (12s total).
    http_->setResponse(url("master.m3u8"), okBody(bytesOf(
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n"
        "low.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\n"
        "high.m3u8\n")));

    const std::string media =
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:2\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXTINF:2.0,\nseg0.ts\n"
        "#EXTINF:2.0,\nseg1.ts\n"
        "#EXTINF:2.0,\nseg2.ts\n"
        "#EXTINF:2.0,\nseg3.ts\n"
        "#EXTINF:2.0,\nseg4.ts\n"
        "#EXTINF:2.0,\nseg5.ts\n"
        "#EXT-X-ENDLIST\n";
    // Highest-bitrate variant (high.m3u8) must be the one fetched.
    http_->setResponse(url("high.m3u8"), okBody(bytesOf(media)));
    for (int i = 0; i < 6; i++) {
        http_->setResponse(url("seg" + std::to_string(i) + ".ts"),
                           okBody(makeData(32, static_cast<uint8_t>(i))));
    }

    auto store = makeStore();
    // [0s, 5s): seg0 [0,2) seg1 [2,4) seg2 [4,6) overlap → 3 segments.
    auto r = cache_->warmVideoSection(*store, url("master.m3u8"), 0.0, 5.0);

    EXPECT_EQ(r.format, "hls");
    EXPECT_TRUE(r.error.empty());
    EXPECT_FALSE(r.parentCacheKey.empty());

    // Highest variant chosen; low.m3u8 never fetched.
    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 1);
    EXPECT_EQ(http_->getRequestCount(url("low.m3u8")), 0);

    // Windowed segments present; out-of-window ones absent.
    EXPECT_TRUE(store->read(url("seg0.ts")).has_value());
    EXPECT_TRUE(store->read(url("seg1.ts")).has_value());
    EXPECT_TRUE(store->read(url("seg2.ts")).has_value());
    EXPECT_FALSE(store->read(url("seg3.ts")).has_value());
    EXPECT_FALSE(store->read(url("seg5.ts")).has_value());

    // master + media + 3 segments = 5 warmed members.
    EXPECT_EQ(r.membersWarmed, 5);
    EXPECT_EQ(r.membersFailed, 0);
}

// A 3-variant HLS master (low/mid/high), each variant a 1-segment media
// playlist, registered for the variant-selection tests below.
static void setUp3VariantMaster(MockPlatformHttp& http, const std::string& base) {
    http.setResponse(base + "master.m3u8", okBody(bytesOf(
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n"
        "low.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=960x540\n"
        "mid.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\n"
        "high.m3u8\n")));
    for (const char* name : {"low", "mid", "high"}) {
        const std::string n(name);
        http.setResponse(base + n + ".m3u8", okBody(bytesOf(
            "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
            "#EXTINF:2.0,\n" + n + "-seg0.ts\n#EXT-X-ENDLIST\n")));
        http.setResponse(base + n + "-seg0.ts", okBody(makeData(16)));
    }
}

TEST_F(WarmVideoSectionTest, WarmsLowestVariantWhenRequested) {
    setUp3VariantMaster(*http_, kBase);
    auto store = makeStore();
    MediaCache::VariantSelector sel;
    sel.preference = MediaCache::VariantPreference::Lowest;
    auto r = cache_->warmVideoSection(*store, url("master.m3u8"), -1, -1, sel);

    EXPECT_EQ(r.format, "hls");
    // Lowest bitrate (low.m3u8) chosen; mid/high never fetched.
    EXPECT_EQ(http_->getRequestCount(url("low.m3u8")), 1);
    EXPECT_EQ(http_->getRequestCount(url("mid.m3u8")), 0);
    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 0);
    EXPECT_TRUE(store->read(url("low-seg0.ts")).has_value());
}

TEST_F(WarmVideoSectionTest, WarmsHighestVariantByDefault) {
    setUp3VariantMaster(*http_, kBase);
    auto store = makeStore();
    // Default selector → highest.
    auto r = cache_->warmVideoSection(*store, url("master.m3u8"));

    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 1);
    EXPECT_EQ(http_->getRequestCount(url("low.m3u8")), 0);
    EXPECT_TRUE(store->read(url("high-seg0.ts")).has_value());
}

TEST_F(WarmVideoSectionTest, WarmsBitrateCappedVariant) {
    setUp3VariantMaster(*http_, kBase);
    auto store = makeStore();
    // Cap 1_600_000 → highest at or below = mid (1.5 Mbps), not high (2.4).
    MediaCache::VariantSelector sel;
    sel.preference = MediaCache::VariantPreference::BitrateCap;
    sel.maxBitrate = 1'600'000;
    auto r = cache_->warmVideoSection(*store, url("master.m3u8"), -1, -1, sel);

    EXPECT_EQ(http_->getRequestCount(url("mid.m3u8")), 1);
    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 0);
    EXPECT_EQ(http_->getRequestCount(url("low.m3u8")), 0);
    EXPECT_TRUE(store->read(url("mid-seg0.ts")).has_value());
}

TEST_F(WarmVideoSectionTest, BitrateCapBelowAllFallsBackToLowest) {
    setUp3VariantMaster(*http_, kBase);
    auto store = makeStore();
    // Cap below every variant → fall back to lowest (matches JS semantics).
    MediaCache::VariantSelector sel;
    sel.preference = MediaCache::VariantPreference::BitrateCap;
    sel.maxBitrate = 100'000;
    auto r = cache_->warmVideoSection(*store, url("master.m3u8"), -1, -1, sel);

    EXPECT_EQ(http_->getRequestCount(url("low.m3u8")), 1);
    EXPECT_EQ(http_->getRequestCount(url("mid.m3u8")), 0);
    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 0);
    EXPECT_TRUE(store->read(url("low-seg0.ts")).has_value());
}

TEST_F(WarmVideoSectionTest, WarmsWholeVideoWhenNoWindow) {
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\na0.ts\n#EXTINF:2.0,\na1.ts\n#EXTINF:2.0,\na2.ts\n"
        "#EXT-X-ENDLIST\n";
    http_->setResponse(url("v.m3u8"), okBody(bytesOf(media)));
    for (int i = 0; i < 3; i++)
        http_->setResponse(url("a" + std::to_string(i) + ".ts"),
                           okBody(makeData(16, static_cast<uint8_t>(i))));

    auto store = makeStore();
    // No window (defaults) → whole video.
    auto r = cache_->warmVideoSection(*store, url("v.m3u8"));
    EXPECT_EQ(r.format, "hls");
    EXPECT_TRUE(store->read(url("a0.ts")).has_value());
    EXPECT_TRUE(store->read(url("a1.ts")).has_value());
    EXPECT_TRUE(store->read(url("a2.ts")).has_value());
    EXPECT_EQ(r.membersWarmed, 4);  // manifest + 3 segments
}

TEST_F(WarmVideoSectionTest, WarmsHlsInitAndKeysOnce) {
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXT-X-MAP:URI=\"init.mp4\"\n"
        "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n"
        "#EXTINF:2.0,\ne0.m4s\n"
        "#EXTINF:2.0,\ne1.m4s\n"
        "#EXT-X-ENDLIST\n";
    http_->setResponse(url("enc.m3u8"), okBody(bytesOf(media)));
    http_->setResponse(url("init.mp4"), okBody(makeData(48)));
    http_->setResponse(url("key.bin"), okBody(makeData(16, 200)));
    http_->setResponse(url("e0.m4s"), okBody(makeData(20, 1)));
    http_->setResponse(url("e1.m4s"), okBody(makeData(20, 2)));

    auto store = makeStore();
    auto r = cache_->warmVideoSection(*store, url("enc.m3u8"), 0.0, 10.0);

    EXPECT_TRUE(store->read(url("init.mp4")).has_value());
    EXPECT_TRUE(store->read(url("key.bin")).has_value());
    EXPECT_TRUE(store->read(url("e0.m4s")).has_value());
    EXPECT_TRUE(store->read(url("e1.m4s")).has_value());
    // The shared key is fetched exactly once for both segments.
    EXPECT_EQ(http_->getRequestCount(url("key.bin")), 1);
    // manifest + init + key + 2 segments = 5.
    EXPECT_EQ(r.membersWarmed, 5);
}

TEST_F(WarmVideoSectionTest, WarmsHlsByteRangeSegments) {
    // Single backing file sliced by EXT-X-BYTERANGE.
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\n#EXT-X-BYTERANGE:100@0\nall.ts\n"
        "#EXTINF:2.0,\n#EXT-X-BYTERANGE:100@100\nall.ts\n"
        "#EXT-X-ENDLIST\n";
    http_->setResponse(url("br.m3u8"), okBody(bytesOf(media)));
    http_->setRangeResponse(url("all.ts"), makeData(200));

    auto store = makeStore();
    auto r = cache_->warmVideoSection(*store, url("br.m3u8"), 0.0, 1.0);
    EXPECT_TRUE(r.error.empty());
    // Only the first byte-range slice [0,100) is in the [0s,1s) window.
    MemberByteRange first{0, 100, true};
    EXPECT_TRUE(store->read(url("all.ts"), first).has_value());
}

TEST_F(WarmVideoSectionTest, WarmsDashSecondsWindow) {
    const std::string mpd =
        "<?xml version=\"1.0\"?>\n"
        "<MPD mediaPresentationDuration=\"PT12S\" type=\"static\">\n"
        "  <Period>\n"
        "    <AdaptationSet contentType=\"video\" mimeType=\"video/mp4\">\n"
        "      <SegmentTemplate media=\"seg-$Number$.m4s\" "
        "initialization=\"init.m4s\" startNumber=\"1\" duration=\"2000\" "
        "timescale=\"1000\"/>\n"
        "      <Representation id=\"v0\" bandwidth=\"800000\" width=\"640\" "
        "height=\"360\" codecs=\"avc1\"/>\n"
        "      <Representation id=\"v1\" bandwidth=\"2400000\" width=\"1280\" "
        "height=\"720\" codecs=\"avc1\"/>\n"
        "    </AdaptationSet>\n"
        "  </Period>\n"
        "</MPD>\n";
    http_->setResponse(url("manifest.mpd"), okBody(bytesOf(mpd)));
    http_->setResponse(url("init.m4s"), okBody(makeData(40)));
    for (int i = 1; i <= 6; i++)
        http_->setResponse(url("seg-" + std::to_string(i) + ".m4s"),
                           okBody(makeData(24, static_cast<uint8_t>(i))));

    auto store = makeStore();
    // [0s, 5s): startTimes 0,2,4 → segments 1,2,3.
    auto r = cache_->warmVideoSection(*store, url("manifest.mpd"), 0.0, 5.0);

    EXPECT_EQ(r.format, "dash");
    EXPECT_TRUE(r.error.empty());
    EXPECT_TRUE(store->read(url("init.m4s")).has_value());
    EXPECT_TRUE(store->read(url("seg-1.m4s")).has_value());
    EXPECT_TRUE(store->read(url("seg-2.m4s")).has_value());
    EXPECT_TRUE(store->read(url("seg-3.m4s")).has_value());
    EXPECT_FALSE(store->read(url("seg-4.m4s")).has_value());
    // manifest + init + 3 segments = 5.
    EXPECT_EQ(r.membersWarmed, 5);
}

TEST_F(WarmVideoSectionTest, ParentEntryGetsRequestDefaults) {
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\ns0.ts\n#EXT-X-ENDLIST\n";
    http_->setResponse(url("v.m3u8"), okBody(bytesOf(media)));
    http_->setResponse(url("s0.ts"), okBody(makeData(16)));

    // Full composite/CacheRequestOptions surface on the member store.
    VideoMemberStoreConfig cfg;
    cfg.pinned = true;
    cfg.tags = {"show:42", "season:1"};
    cfg.priority = DownloadPriority::High;
    cfg.prioritySet = true;
    cfg.ttl = 3600;
    cfg.format = "hls";
    auto store = cache_->createVideoMemberStore(std::move(cfg));

    auto r = cache_->warmVideoSection(*store, url("v.m3u8"));
    ASSERT_FALSE(r.parentCacheKey.empty());

    // The parent entry must carry the configured request defaults.
    auto meta = cache_->getMetadata(r.parentCacheKey);
    ASSERT_TRUE(meta.has_value());
    EXPECT_TRUE(meta->pinned);
    EXPECT_EQ(meta->tags,
              (std::vector<std::string>{"show:42", "season:1"}));
    EXPECT_EQ(meta->priority, static_cast<int>(DownloadPriority::High));
    EXPECT_GT(meta->expiresAt, 0);
    EXPECT_EQ(meta->chunkType, "hls");
}

// A cache-level `ttl` of 0 means "expire immediately" on this path too,
// exactly as it does for get(): the parent entry is written, and starts out
// stale, so the next read revalidates. Reading 0 as "no expiry" - which the
// arithmetic here used to do, while the per-call `ttl` beside it got it right -
// left a manifest cached under `ttl: 0` outliving every revalidation it
// was configured to force.
TEST_F(WarmVideoSectionTest, ParentEntryHonoursZeroCacheTtl) {
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\ns0.ts\n#EXT-X-ENDLIST\n";
    http_->setResponse(url("zero.m3u8"), okBody(bytesOf(media)));
    http_->setResponse(url("s0.ts"), okBody(makeData(16)));

    MediaCacheConfig zeroCfg;
    zeroCfg.basePath = (testDir_ / "zero-ttl").string();
    zeroCfg.ttl = 0;
    zeroCfg.http = http_;
    MediaCache zeroCache(zeroCfg);

    // No per-call TTL: `VideoMemberStoreConfig::ttl` defaults to kTtlUnset, so
    // the cache default is what decides.
    auto store = zeroCache.createVideoMemberStore(VideoMemberStoreConfig{});
    auto r = zeroCache.warmVideoSection(*store, url("zero.m3u8"));
    ASSERT_FALSE(r.parentCacheKey.empty());

    auto meta = zeroCache.getMetadata(r.parentCacheKey);
    ASSERT_TRUE(meta.has_value());
    // 0 is the sentinel for "never expires", so that is the one value it cannot
    // be - and the expiry has to be in the past, not the future.
    EXPECT_NE(meta->expiresAt, 0);
    EXPECT_LE(meta->expiresAt, nowMs());
}

TEST_F(WarmVideoSectionTest, ParentEntryDefaultsToHighestStrategyPersist) {
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\ns0.ts\n#EXT-X-ENDLIST\n";
    http_->setResponse(url("v2.m3u8"), okBody(bytesOf(media)));
    http_->setResponse(url("s0.ts"), okBody(makeData(16)));

    VideoMemberStoreConfig cfg;
    cfg.strategy = CacheStrategy::NetworkFirst;
    auto store = cache_->createVideoMemberStore(std::move(cfg));
    auto r = cache_->warmVideoSection(*store, url("v2.m3u8"));
    ASSERT_FALSE(r.parentCacheKey.empty());

    auto meta = cache_->getMetadata(r.parentCacheKey);
    ASSERT_TRUE(meta.has_value());
    // Strategy is always persisted on the parent (it gates member reads/writes).
    EXPECT_EQ(meta->strategy, CacheStrategy::NetworkFirst);
}

TEST_F(WarmVideoSectionTest, ParentEntryNotCreatedOnSoftMiss) {
    // Unreachable manifest → no member materialised → no parent index entry.
    auto store = makeStore();
    auto r = cache_->warmVideoSection(*store, url("missing2.m3u8"));
    if (!r.parentCacheKey.empty()) {
        EXPECT_FALSE(cache_->getMetadata(r.parentCacheKey).has_value());
    }
}

TEST_F(WarmVideoSectionTest, SoftMissOnUnreachableManifest) {
    // No response registered → manifest fetch fails → soft miss, no throw.
    auto store = makeStore();
    auto r = cache_->warmVideoSection(*store, url("missing.m3u8"), 0.0, 5.0);
    EXPECT_TRUE(r.error.empty());
    EXPECT_EQ(r.membersWarmed, 0);
    EXPECT_EQ(r.membersFailed, 0);
}

TEST_F(WarmVideoSectionTest, BestEffortCountsFailedSegments) {
    const std::string media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\nok.ts\n#EXTINF:2.0,\nbad.ts\n"
        "#EXT-X-ENDLIST\n";
    http_->setResponse(url("p.m3u8"), okBody(bytesOf(media)));
    http_->setResponse(url("ok.ts"), okBody(makeData(10)));
    // bad.ts has no registered response → its fetchThrough fails.

    auto store = makeStore();
    auto r = cache_->warmVideoSection(*store, url("p.m3u8"), 0.0, 10.0);
    EXPECT_TRUE(r.error.empty());
    EXPECT_TRUE(store->read(url("ok.ts")).has_value());
    EXPECT_FALSE(store->read(url("bad.ts")).has_value());
    EXPECT_EQ(r.membersFailed, 1);
    EXPECT_EQ(r.membersWarmed, 2);  // manifest + ok.ts
}

// ── prefetchStream adaptive routing (warm⇄playback bitrate coherence) ────────
// prefetchStream on an HLS/DASH URL routes to warmVideoSection on a detached
// thread, honouring the requested rendition - so a feed-style prewarm caches
// the same variant the player's ABR cap will select (design §5). The warm is
// async, so we poll the mock's request counts.
namespace {
bool waitForCount(MockPlatformHttp& http, const std::string& u, int atLeast,
                  int timeoutMs = 4000) {
    auto deadline = std::chrono::steady_clock::now() +
                    std::chrono::milliseconds(timeoutMs);
    while (std::chrono::steady_clock::now() < deadline) {
        if (http.getRequestCount(u) >= atLeast) return true;
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return http.getRequestCount(u) >= atLeast;
}
}  // namespace

TEST_F(WarmVideoSectionTest, PrefetchStreamAdaptiveWarmsLowestRendition) {
    setUp3VariantMaster(*http_, kBase);

    // bitrate: "lowest" → VariantPreference::Lowest (1).
    cache_->prefetchStream(url("master.m3u8"), url("master.m3u8"),
                           /*bytes=*/0, /*seconds=*/0, StreamingConfig{},
                           /*variantPreference=*/1, /*maxBitrate=*/-1);

    // Detached warm fetches the master + the lowest media playlist + its seg.
    ASSERT_TRUE(waitForCount(*http_, url("low-seg0.ts"), 1));
    EXPECT_GE(http_->getRequestCount(url("low.m3u8")), 1);
    // Higher renditions are never touched.
    EXPECT_EQ(http_->getRequestCount(url("mid.m3u8")), 0);
    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 0);
    EXPECT_EQ(http_->getRequestCount(url("high-seg0.ts")), 0);
}

TEST_F(WarmVideoSectionTest, PrefetchStreamAdaptiveHonoursBitrateCap) {
    setUp3VariantMaster(*http_, kBase);

    // Cap at 1.6 Mbps → highest at-or-below = mid (1.5 Mbps); high excluded.
    cache_->prefetchStream(url("master.m3u8"), url("master.m3u8"),
                           /*bytes=*/0, /*seconds=*/0, StreamingConfig{},
                           /*variantPreference=*/2, /*maxBitrate=*/1600000);

    ASSERT_TRUE(waitForCount(*http_, url("mid-seg0.ts"), 1));
    EXPECT_EQ(http_->getRequestCount(url("high.m3u8")), 0);
    EXPECT_EQ(http_->getRequestCount(url("low-seg0.ts")), 0);
}

TEST_F(WarmVideoSectionTest, PrefetchStreamProgressiveUrlIsNotRouted) {
    // A non-adaptive URL falls through to the progressive head-warm - the
    // adaptive router must ignore it (no manifest parse / member warm).
    http_->setRangeResponse(url("clip.mp4"), makeData(4096));
    cache_->prefetchStream(url("clip.mp4"), url("clip.mp4"), /*bytes=*/1024);
    // The entry is registered by the progressive path; no HLS members exist.
    EXPECT_TRUE(waitForCount(*http_, url("clip.mp4"), 1));
}
