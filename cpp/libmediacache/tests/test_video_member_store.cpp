#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/video_member_store.h>
#include <mediacache/composite_store.h>
#include <mediacache/range_store.h>
#include <mediacache/platform_http.h>
#include <nlohmann/json.hpp>
#include <filesystem>
#include <fstream>
#include <chrono>
#include <numeric>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {
int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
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
HttpResponse status(int code) {
    HttpResponse r;
    r.statusCode = code;
    return r;
}
}  // namespace

class VideoMemberStoreTest : public ::testing::Test {
protected:
    fs::path testDir_;
    std::unique_ptr<RangeStore> store_;
    std::unique_ptr<CompositeStore> composite_;
    std::shared_ptr<MockPlatformHttp> http_;

    static constexpr const char* kMaster = "https://cdn.example.com/master.m3u8";
    static constexpr const char* kSeg = "https://cdn.example.com/seg0.ts";

    void SetUp() override {
        testDir_ = fs::temp_directory_path() / "mediacache_test_vms";
        fs::remove_all(testDir_);
        store_ = std::make_unique<RangeStore>(testDir_);
        composite_ = std::make_unique<CompositeStore>(*store_);
        http_ = std::make_shared<MockPlatformHttp>();
    }
    void TearDown() override {
        composite_.reset();
        store_.reset();
        fs::remove_all(testDir_);
    }

    VideoMemberStore make(VideoMemberStoreConfig cfg = {}) {
        return VideoMemberStore(*composite_, *store_, http_, std::move(cfg));
    }
};

TEST_F(VideoMemberStoreTest, NoteEstablishesParentKeyAndMasterId) {
    auto vms = make();
    EXPECT_TRUE(vms.parentCacheKey().empty());
    vms.note(kMaster, /*isManifest=*/true);
    EXPECT_FALSE(vms.parentCacheKey().empty());
    EXPECT_EQ(vms.memberId(kMaster), "manifest");
    EXPECT_EQ(vms.memberId(kSeg), kSeg);
}

TEST_F(VideoMemberStoreTest, ExplicitCacheKeyOverridesUrlDerivedParent) {
    VideoMemberStoreConfig cfg;
    cfg.cacheKey = "my-video-id";
    auto vms = make(cfg);
    // The parent key is the explicit cacheKey, not normalizeUrl(kMaster).
    vms.note(kMaster, /*isManifest=*/true);
    EXPECT_EQ(vms.parentCacheKey(), "my-video-id");
    // URLs are still used for member ids (master → "manifest", others → URL).
    EXPECT_EQ(vms.memberId(kMaster), "manifest");
    EXPECT_EQ(vms.memberId(kSeg), kSeg);
}

TEST_F(VideoMemberStoreTest, ExplicitCacheKeyGroupsDistinctManifestUrls) {
    // Two stores over DIFFERENT manifest URLs but one shared cacheKey resolve to
    // the same composite parent, so members written via URL A read back via URL B.
    static constexpr const char* kMasterB =
        "https://cdn.example.com/master.m3u8?token=other";
    VideoMemberStoreConfig cfg;
    cfg.cacheKey = "shared-key";

    auto a = make(cfg);
    a.note(kMaster, true);
    auto seg = makeData(48, 7);
    a.write(kSeg, seg.data(), seg.size(), MemberKind::Segment);
    EXPECT_EQ(a.parentCacheKey(), "shared-key");

    auto b = make(cfg);
    b.note(kMasterB, true);
    EXPECT_EQ(b.parentCacheKey(), "shared-key");
    auto out = b.read(kSeg);  // segment written under URL A is visible under B
    ASSERT_TRUE(out.has_value());
    EXPECT_EQ(*out, seg);
}

TEST_F(VideoMemberStoreTest, ByteRangeMemberIds) {
    auto vms = make();
    vms.note(kMaster, true);
    MemberByteRange closed{0, 100, true};
    MemberByteRange open{100, 0, false};
    EXPECT_EQ(vms.memberId(kSeg, closed), std::string(kSeg) + "#0-100");
    EXPECT_EQ(vms.memberId(kSeg, open), std::string(kSeg) + "#100-");
}

TEST_F(VideoMemberStoreTest, WriteReadRoundtrip) {
    auto vms = make();
    vms.note(kMaster, true);
    auto data = makeData(64, 3);
    vms.write(kSeg, data.data(), data.size(), MemberKind::Segment);
    auto out = vms.read(kSeg);
    ASSERT_TRUE(out.has_value());
    EXPECT_EQ(*out, data);
}

TEST_F(VideoMemberStoreTest, FetchThroughCacheMissThenServesFromCache) {
    auto vms = make();
    vms.note(kMaster, true);
    auto data = makeData(128, 1);
    http_->setResponse(kSeg, okBody(data));

    auto first = vms.fetchThrough(kSeg, MemberKind::Segment);
    EXPECT_EQ(first, data);
    EXPECT_EQ(http_->getRequestCount(kSeg), 1);

    auto second = vms.fetchThrough(kSeg, MemberKind::Segment);
    EXPECT_EQ(second, data);
    EXPECT_EQ(http_->getRequestCount(kSeg), 1);  // served from cache
}

TEST_F(VideoMemberStoreTest, CacheOnlyThrowsOnMiss) {
    VideoMemberStoreConfig cfg;
    cfg.strategy = CacheStrategy::CacheOnly;
    auto vms = make(cfg);
    vms.note(kMaster, true);
    EXPECT_THROW(vms.fetchThrough(kSeg, MemberKind::Segment), MemberHttpError);
}

TEST_F(VideoMemberStoreTest, NetworkOnlyNeverStoresMembers) {
    VideoMemberStoreConfig cfg;
    cfg.strategy = CacheStrategy::NetworkOnly;
    auto vms = make(cfg);
    vms.note(kMaster, true);
    auto data = makeData(32, 5);
    http_->setResponse(kSeg, okBody(data));

    EXPECT_FALSE(vms.shouldWriteCache());
    EXPECT_EQ(vms.fetchThrough(kSeg, MemberKind::Segment), data);
    EXPECT_FALSE(vms.readRaw(kSeg).has_value());
}

TEST_F(VideoMemberStoreTest, NetworkFirstFallsBackToCacheOnError) {
    VideoMemberStoreConfig cfg;
    cfg.strategy = CacheStrategy::NetworkFirst;
    auto vms = make(cfg);
    vms.note(kMaster, true);

    auto cached = makeData(40, 9);
    vms.write(kSeg, cached.data(), cached.size(), MemberKind::Segment);

    http_->setResponse(kSeg, status(500));  // network fails
    auto out = vms.fetchThrough(kSeg, MemberKind::Segment);
    EXPECT_EQ(out, cached);  // fell back to cache
}

TEST_F(VideoMemberStoreTest, SignedUrlResolvedAndReusedAcrossFetches) {
    int calls = 0;
    VideoMemberStoreConfig cfg;
    cfg.strategy = CacheStrategy::NetworkOnly;  // disable cache reads
    cfg.resolveSignedUrl = [&](const std::string& cacheKey) {
        ++calls;
        return SignedUrlResult{cacheKey + "?sig=1", nowMs() + 600'000};
    };
    auto vms = make(cfg);
    vms.note(kMaster, true);

    auto data = makeData(50, 2);
    http_->setResponse(std::string(kSeg) + "?sig=1", okBody(data));

    EXPECT_EQ(vms.fetchThrough(kSeg, MemberKind::Segment), data);
    EXPECT_EQ(vms.fetchThrough(kSeg, MemberKind::Segment), data);

    EXPECT_EQ(calls, 1);  // signature reused
    EXPECT_EQ(http_->getRequestCount(std::string(kSeg) + "?sig=1"), 2);
}

TEST_F(VideoMemberStoreTest, SignedUrl403ReResolvesOnce) {
    int calls = 0;
    VideoMemberStoreConfig cfg;
    cfg.resolveSignedUrl = [&](const std::string& cacheKey) {
        ++calls;
        return SignedUrlResult{cacheKey + "?sig=" + std::to_string(calls),
                               nowMs() + 600'000};
    };
    auto vms = make(cfg);
    vms.note(kMaster, true);

    auto data = makeData(70, 4);
    http_->setResponse(std::string(kSeg) + "?sig=1", status(403));  // stale
    http_->setResponse(std::string(kSeg) + "?sig=2", okBody(data));  // refreshed

    auto out = vms.fetchThrough(kSeg, MemberKind::Segment);
    EXPECT_EQ(out, data);
    EXPECT_EQ(calls, 2);  // one free re-resolve
}

TEST_F(VideoMemberStoreTest, SignedUrlsPersistAcrossReload) {
    int callsA = 0;
    VideoMemberStoreConfig cfgA;
    cfgA.resolveSignedUrl = [&](const std::string& cacheKey) {
        ++callsA;
        return SignedUrlResult{cacheKey + "?sig=A", nowMs() + 600'000};
    };
    {
        auto vmsA = make(cfgA);
        vmsA.note(kMaster, true);
        EXPECT_EQ(vmsA.signUrl(kSeg), std::string(kSeg) + "?sig=A");
        EXPECT_EQ(callsA, 1);
    }

    // A fresh store over the same dir + parent key reuses the persisted
    // signature without calling its (different) resolver.
    int callsB = 0;
    VideoMemberStoreConfig cfgB;
    cfgB.resolveSignedUrl = [&](const std::string& cacheKey) {
        ++callsB;
        return SignedUrlResult{cacheKey + "?sig=B", nowMs() + 600'000};
    };
    auto vmsB = make(cfgB);
    vmsB.note(kMaster, true);
    EXPECT_EQ(vmsB.signUrl(kSeg), std::string(kSeg) + "?sig=A");
    EXPECT_EQ(callsB, 0);
}

TEST_F(VideoMemberStoreTest, SignedUrlSidecarSchema) {
    VideoMemberStoreConfig cfg;
    cfg.resolveSignedUrl = [&](const std::string& cacheKey) {
        return SignedUrlResult{cacheKey + "?sig=X", nowMs() + 600'000};
    };
    auto vms = make(cfg);
    vms.note(kMaster, true);
    vms.signUrl(kSeg);

    auto path = store_->metadataPath(vms.parentCacheKey(), "signed-urls");
    std::ifstream f(path);
    ASSERT_TRUE(f.good());
    std::string content((std::istreambuf_iterator<char>(f)),
                        std::istreambuf_iterator<char>());
    auto j = nlohmann::json::parse(content);
    ASSERT_TRUE(j.is_object());
    ASSERT_TRUE(j.contains(kSeg));
    EXPECT_EQ(j[kSeg]["url"].get<std::string>(), std::string(kSeg) + "?sig=X");
    EXPECT_GT(j[kSeg]["expiresAt"].get<int64_t>(), 0);
}

TEST_F(VideoMemberStoreTest, RangeFetchSendsInclusiveRangeHeader) {
    auto vms = make();
    vms.note(kMaster, true);

    auto full = makeData(200, 0);
    http_->setRangeResponse(kSeg, full);

    MemberFetchOptions opts;
    opts.range = MemberByteRange{10, 50, true};  // [10,50) exclusive
    auto out = vms.fetchThrough(kSeg, MemberKind::Segment, opts);

    // 40 bytes returned: the mock honours bytes=10-49.
    ASSERT_EQ(out.size(), 40u);
    EXPECT_EQ(out.front(), full[10]);
    EXPECT_EQ(out.back(), full[49]);

    // Re-read from cache under the ranged member id.
    auto cached = vms.read(kSeg, MemberByteRange{10, 50, true});
    ASSERT_TRUE(cached.has_value());
    EXPECT_EQ(*cached, out);
}
