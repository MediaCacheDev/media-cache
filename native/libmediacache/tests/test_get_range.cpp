#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <fstream>
#include <numeric>
#include <thread>
#include <chrono>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {
std::vector<uint8_t> seqData(size_t n, uint8_t start = 0) {
    std::vector<uint8_t> v(n);
    std::iota(v.begin(), v.end(), start);
    return v;
}
int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

// ── Minimal MP4 builder (fast-start: ftyp + moov + mdat) so the seconds path
// has a parseable moov (mdhd timescale/duration). Mirrors the prefetch tests.
void wU32(std::vector<uint8_t>& b, uint32_t v) {
    b.push_back((v >> 24) & 0xFF); b.push_back((v >> 16) & 0xFF);
    b.push_back((v >> 8) & 0xFF);  b.push_back(v & 0xFF);
}
void wType(std::vector<uint8_t>& b, const char* t) {
    for (int i = 0; i < 4; i++) b.push_back(static_cast<uint8_t>(t[i]));
}
std::vector<uint8_t> fullBox(const char* t, const std::vector<uint8_t>& c) {
    std::vector<uint8_t> b; wU32(b, 8 + 4 + (uint32_t)c.size()); wType(b, t);
    b.push_back(0); b.push_back(0); b.push_back(0); b.push_back(0);
    b.insert(b.end(), c.begin(), c.end()); return b;
}
std::vector<uint8_t> container(const char* t,
                               const std::vector<std::vector<uint8_t>>& ch) {
    std::vector<uint8_t> content;
    for (const auto& c : ch) content.insert(content.end(), c.begin(), c.end());
    std::vector<uint8_t> b; wU32(b, 8 + (uint32_t)content.size()); wType(b, t);
    b.insert(b.end(), content.begin(), content.end()); return b;
}
std::vector<uint8_t> buildMoov(uint32_t timescale, uint32_t durationUnits) {
    std::vector<uint8_t> mdhd;
    wU32(mdhd, 0); wU32(mdhd, 0); wU32(mdhd, timescale); wU32(mdhd, durationUnits);
    std::vector<uint8_t> stsz; wU32(stsz, 0); wU32(stsz, 0);
    std::vector<uint8_t> stco; wU32(stco, 0);
    auto stbl = container("stbl", {fullBox("stsz", stsz), fullBox("stco", stco)});
    auto mdia = container("mdia", {fullBox("mdhd", mdhd), container("minf", {stbl})});
    return container("moov", {container("trak", {mdia})});
}
std::vector<uint8_t> buildFastStartMp4(uint32_t timescale, uint32_t durationUnits,
                                       size_t mdatPayload) {
    std::vector<uint8_t> f;
    std::vector<uint8_t> ftyp; wU32(ftyp, 12); wType(ftyp, "ftyp"); wU32(ftyp, 0);
    f.insert(f.end(), ftyp.begin(), ftyp.end());
    auto moov = buildMoov(timescale, durationUnits);
    f.insert(f.end(), moov.begin(), moov.end());
    std::vector<uint8_t> mdat; wU32(mdat, (uint32_t)(mdatPayload + 8));
    wType(mdat, "mdat"); mdat.resize(mdat.size() + mdatPayload, 0);
    for (size_t i = 8; i < mdat.size(); i++) mdat[i] = (uint8_t)(i & 0xFF);
    f.insert(f.end(), mdat.begin(), mdat.end());
    return f;
}
// ftyp + mdat + moov: the moov sits past the head probe, after mdat.
std::vector<uint8_t> buildMoovAtEndMp4(uint32_t timescale, uint32_t durationUnits,
                                       size_t mdatPayload) {
    std::vector<uint8_t> f;
    std::vector<uint8_t> ftyp; wU32(ftyp, 12); wType(ftyp, "ftyp"); wU32(ftyp, 0);
    f.insert(f.end(), ftyp.begin(), ftyp.end());
    std::vector<uint8_t> mdat; wU32(mdat, (uint32_t)(mdatPayload + 8));
    wType(mdat, "mdat"); mdat.resize(mdat.size() + mdatPayload, 0);
    for (size_t i = 8; i < mdat.size(); i++) mdat[i] = (uint8_t)(i & 0xFF);
    f.insert(f.end(), mdat.begin(), mdat.end());
    auto moov = buildMoov(timescale, durationUnits);
    f.insert(f.end(), moov.begin(), moov.end());
    return f;
}
}  // namespace

class GetRangeTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<StrategyEngine> engine;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_getrange_test_" +
                  std::to_string(std::hash<std::thread::id>{}(
                      std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction);
        downloads->start();
    }
    void TearDown() override {
        downloads->stop();
        engine.reset();
        downloads.reset();
        store.reset();
        fs::remove_all(tmpDir);
    }

    GetOptions rangeOpts(int64_t start, int64_t end) {
        GetOptions o;
        o.fromBytes = start;
        o.toBytes = end;
        return o;
    }

    GetOptions secondsOpts(double fromSeconds, double toSeconds) {
        GetOptions o;
        o.fromSeconds = fromSeconds;
        o.toSeconds = toSeconds;
        return o;
    }

    // Read [start, start+len) from the backing data file at `uri`.
    std::vector<uint8_t> readUri(const std::string& uri, int64_t start, int64_t len) {
        std::ifstream f(uri, std::ios::binary);
        std::vector<uint8_t> out(len);
        f.seekg(start);
        f.read(reinterpret_cast<char*>(out.data()), len);
        return out;
    }
};

TEST_F(GetRangeTest, FetchesMissingRangeAndReturnsBytes) {
    const std::string url = "https://cdn.example.com/video.mp4";
    auto full = seqData(1000, 0);
    mockHttp->setRangeResponse(url, full);

    auto r = engine->get(url, rangeOpts(100, 200));
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_FALSE(r.fromCache);
    EXPECT_EQ(r.sizeBytes, 100);

    auto bytes = readUri(r.uri, 100, 100);
    EXPECT_EQ(bytes, std::vector<uint8_t>(full.begin() + 100, full.begin() + 200));
}

TEST_F(GetRangeTest, SecondGetServesFromCache) {
    const std::string url = "https://cdn.example.com/video.mp4";
    mockHttp->setRangeResponse(url, seqData(1000));

    engine->get(url, rangeOpts(0, 256));
    int before = mockHttp->getRequestCount(url);

    auto r = engine->get(url, rangeOpts(0, 256));
    ASSERT_TRUE(r.error.empty());
    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), before);  // no new fetch
}

TEST_F(GetRangeTest, OnlyGapsAreFetched) {
    const std::string url = "https://cdn.example.com/video.mp4";
    mockHttp->setRangeResponse(url, seqData(1000));

    engine->get(url, rangeOpts(0, 100));
    int afterFirst = mockHttp->getRequestCount(url);

    // Overlaps [0,100) + new [100,300). Only the gap should be fetched.
    auto r = engine->get(url, rangeOpts(0, 300));
    ASSERT_TRUE(r.error.empty());
    EXPECT_FALSE(r.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), afterFirst + 1);

    auto full = seqData(1000);
    auto bytes = readUri(r.uri, 0, 300);
    EXPECT_EQ(bytes, std::vector<uint8_t>(full.begin(), full.begin() + 300));
}

TEST_F(GetRangeTest, CacheOnlyMissReturnsError) {
    const std::string url = "https://cdn.example.com/video.mp4";
    GetOptions o = rangeOpts(0, 100);
    o.strategy = CacheStrategy::CacheOnly;
    auto r = engine->get(url, o);
    EXPECT_FALSE(r.error.empty());
    EXPECT_TRUE(r.uri.empty());
}

TEST_F(GetRangeTest, CacheOnlyHitServesPresentWindow) {
    const std::string url = "https://cdn.example.com/video.mp4";
    auto full = seqData(500, 7);
    std::string cacheKey = engine->resolveCacheKey(url, {});
    store->writeRange(cacheKey, 0, full.data(), full.size());

    GetOptions o = rangeOpts(50, 150);
    o.strategy = CacheStrategy::CacheOnly;
    auto r = engine->get(url, o);
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_TRUE(r.fromCache);
    EXPECT_EQ(readUri(r.uri, 50, 100),
              std::vector<uint8_t>(full.begin() + 50, full.begin() + 150));
}

TEST_F(GetRangeTest, RangePersistsAcrossReload) {
    const std::string url = "https://cdn.example.com/video.mp4";
    auto full = seqData(1000);
    mockHttp->setRangeResponse(url, full);
    auto first = engine->get(url, rangeOpts(200, 400));
    ASSERT_TRUE(first.error.empty());

    // Rebuild the store over the same dir → range index must reload from disk.
    std::string cacheKey = engine->resolveCacheKey(url, {});
    auto store2 = std::make_unique<RangeStore>(tmpDir / "data");
    store2->loadIndex(cacheKey);
    EXPECT_TRUE(store2->getRangeMap(cacheKey).contains(200, 400));
    auto back = store2->readRange(cacheKey, 200, 400);
    ASSERT_TRUE(back.has_value());
    EXPECT_EQ(*back, std::vector<uint8_t>(full.begin() + 200, full.begin() + 400));
}

TEST_F(GetRangeTest, SignedUrlResolvedForRange) {
    const std::string url = "https://cdn.example.com/video.mp4";
    const std::string signed_ = url + "?sig=1";
    auto full = seqData(1000);
    mockHttp->setRangeResponse(signed_, full);

    int calls = 0;
    GetOptions o = rangeOpts(0, 128);
    o.resolveSignedUrl = [&](const std::string&) {
        ++calls;
        return SignedUrlResult{signed_, nowMs() + 600'000};
    };
    auto r = engine->get(url, o);
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(calls, 1);
    EXPECT_GT(mockHttp->getRequestCount(signed_), 0);
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);  // raw url never fetched
}

TEST_F(GetRangeTest, SignedUrl403ReResolvesOnceForRange) {
    const std::string url = "https://cdn.example.com/video.mp4";
    auto full = seqData(1000);

    // Pre-seed a stale (but unexpired) signed URL on the entry so the next get
    // reuses it, gets a 403, and earns one free re-resolve.
    std::string cacheKey = engine->resolveCacheKey(url, {});
    CacheEntry seed;
    seed.cacheKey = cacheKey;
    seed.url = url + "?sig=stale";
    seed.signedUrlExpiresAt = nowMs() + 600'000;
    seed.createdAt = nowMs();
    index->put(seed);

    HttpResponse forbidden;
    forbidden.statusCode = 403;
    mockHttp->setResponse(url + "?sig=stale", forbidden);
    mockHttp->setRangeResponse(url + "?sig=fresh", full);

    int calls = 0;
    GetOptions o = rangeOpts(0, 64);
    o.resolveSignedUrl = [&](const std::string&) {
        ++calls;
        return SignedUrlResult{url + "?sig=fresh", nowMs() + 600'000};
    };
    auto r = engine->get(url, o);
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(calls, 1);  // one free re-resolve after the reused 403
    auto bytes = readUri(r.uri, 0, 64);
    EXPECT_EQ(bytes, std::vector<uint8_t>(full.begin(), full.begin() + 64));
}

TEST_F(GetRangeTest, SegmentedRangeStoresAndReadsButOmitsUri) {
    const std::string url = "https://cdn.example.com/video.mp4";
    auto full = seqData(1000, 0);
    mockHttp->setRangeResponse(url, full);

    // Parent key in segmented mode (e.g. the video's storage shape): bytes fan
    // across .seg.N files, so there's no contiguous file to return as a uri.
    std::string cacheKey = engine->resolveCacheKey(url, {});
    store->setStorageMode(cacheKey, VideoStorageMode::Segmented, /*segmentSize=*/256);

    auto r = engine->get(url, rangeOpts(100, 400));
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(r.sizeBytes, 300);
    EXPECT_TRUE(r.uri.empty());  // segmented → no whole-asset path

    // Bytes are correctly stored + readable across segment files via the
    // offset read (the canonical cross-mode path).
    std::vector<uint8_t> buf(300);
    int n = store->readRangeInto(cacheKey, 100, 400, buf.data(), buf.size());
    ASSERT_EQ(n, 300);
    EXPECT_EQ(buf, std::vector<uint8_t>(full.begin() + 100, full.begin() + 400));

    // A cache-first re-get also serves (and still omits the uri).
    auto r2 = engine->get(url, rangeOpts(100, 400));
    EXPECT_TRUE(r2.fromCache);
    EXPECT_TRUE(r2.uri.empty());
}

TEST_F(GetRangeTest, ResolvesSecondsWindowViaMoovForProgressiveMp4) {
    const std::string url = "https://cdn.example.com/indexed.mp4";
    // 2s clip (timescale 1000, duration 2000), fast-start moov within the head
    // probe. mdat ~100 KiB → file is comfortably past the 64 KiB probe.
    auto mp4 = buildFastStartMp4(1000, 2000, 100 * 1024);
    mockHttp->setRangeResponse(url, mp4);

    const int64_t total = static_cast<int64_t>(mp4.size());
    // [0s, 1s) of a 2s file → [0, total/2) (proportional, no keyframe table).
    // (The head probe may pre-warm part of the window, so `fromCache` is not
    // asserted here - only the resolved size + bytes matter.)
    auto r = engine->get(url, secondsOpts(0.0, 1.0));
    ASSERT_TRUE(r.error.empty()) << r.error;
    EXPECT_EQ(r.sizeBytes, total / 2);

    auto bytes = readUri(r.uri, 0, total / 2);
    EXPECT_EQ(bytes, std::vector<uint8_t>(mp4.begin(), mp4.begin() + total / 2));
}

// Network-only writes nothing on the seconds path either: the head probe, the
// moov fetch and the window itself all go from the origin into memory.
TEST_F(GetRangeTest, NetworkOnlySecondsWindowComesFromTheOriginIntoMemory) {
    const std::string url = "https://cdn.example.com/indexed.mp4";
    auto mp4 = buildFastStartMp4(1000, 2000, 100 * 1024);
    mockHttp->setRangeResponse(url, mp4);
    const int64_t total = static_cast<int64_t>(mp4.size());

    GetOptions o = secondsOpts(0.0, 1.0);
    o.strategy = CacheStrategy::NetworkOnly;
    auto r = engine->get(url, o);
    ASSERT_TRUE(r.error.empty()) << r.error;
    ASSERT_TRUE(r.body);
    EXPECT_TRUE(r.uri.empty());
    EXPECT_EQ(r.sizeBytes, total / 2);
    EXPECT_EQ(*r.body, std::vector<uint8_t>(mp4.begin(), mp4.begin() + total / 2));

    const std::string cacheKey = engine->resolveCacheKey(url, {});
    EXPECT_FALSE(index->get(cacheKey).has_value()) << "network-only must not create an entry";
    EXPECT_EQ(store->getCachedBytes(cacheKey), 0) << "network-only must not write the probes";
}

TEST_F(GetRangeTest, NetworkOnlySecondsWindowFetchesATrailingMoovIntoMemory) {
    const std::string url = "https://cdn.example.com/moov-at-end.mp4";
    auto mp4 = buildMoovAtEndMp4(1000, 2000, 100 * 1024);
    mockHttp->setRangeResponse(url, mp4);
    const int64_t total = static_cast<int64_t>(mp4.size());

    GetOptions o = secondsOpts(1.0, 2.0);
    o.strategy = CacheStrategy::NetworkOnly;
    auto r = engine->get(url, o);
    ASSERT_TRUE(r.error.empty()) << r.error;
    ASSERT_TRUE(r.body);
    EXPECT_EQ(r.sizeBytes, total - total / 2);
    EXPECT_EQ(*r.body, std::vector<uint8_t>(mp4.begin() + total / 2, mp4.end()));

    const std::string cacheKey = engine->resolveCacheKey(url, {});
    EXPECT_FALSE(index->get(cacheKey).has_value());
    EXPECT_EQ(store->getCachedBytes(cacheKey), 0);
}

TEST_F(GetRangeTest, SecondsWindowSoftMissesForNonMp4) {
    const std::string url = "https://cdn.example.com/not-a-video.bin";
    mockHttp->setRangeResponse(url, seqData(1000));  // no moov

    // Unresolvable seconds → soft miss: empty uri AND empty error (web `null`).
    auto r = engine->get(url, secondsOpts(0.0, 1.0));
    EXPECT_TRUE(r.uri.empty());
    EXPECT_TRUE(r.error.empty());
    EXPECT_FALSE(r.fromCache);
}

TEST_F(GetRangeTest, SecondsWindowCacheOnlyMissIsSoft) {
    const std::string url = "https://cdn.example.com/indexed.mp4";
    // Nothing cached; cache-only must not hit the network → soft miss.
    GetOptions o = secondsOpts(0.0, 1.0);
    o.strategy = CacheStrategy::CacheOnly;
    auto r = engine->get(url, o);
    EXPECT_TRUE(r.uri.empty());
    EXPECT_TRUE(r.error.empty());
    EXPECT_EQ(mockHttp->getRequestCount(url), 0);  // no network under cache-only
}

TEST_F(GetRangeTest, EntryRegisteredNotCompleteForPartialRange) {
    const std::string url = "https://cdn.example.com/video.mp4";
    mockHttp->setRangeResponse(url, seqData(1000));
    engine->get(url, rangeOpts(0, 100));

    std::string cacheKey = engine->resolveCacheKey(url, {});
    auto e = index->get(cacheKey);
    ASSERT_TRUE(e.has_value());
    EXPECT_FALSE(e->complete);            // never whole-file complete on a range
    EXPECT_GE(e->totalSize, 1000);        // learned from Content-Range
    EXPECT_EQ(e->cachedBytes, 100);
}
