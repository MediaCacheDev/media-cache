#include <gtest/gtest.h>
#include <functional>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <chrono>
#include <filesystem>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

// ---------------------------------------------------------------------------
// Exercises MediaCache::prefetchStream - the detached, feed-style head-warm
// verb (native analogue of web `cache.stream()` without `attach()`). Reuses the
// synthetic-MP4 builders from the auto-prefetch suite against a range-serving
// mock HTTP. The key invariants under test:
//   - it registers a first-class cache entry (never orphaned bytes);
//   - it warms the head by bytes or seconds, then forgets the session;
//   - a later createStreamingSession for the same key resumes from the cache;
//   - the detached session is released (no handle handed back).
// ---------------------------------------------------------------------------
namespace {

void writeU32BE(std::vector<uint8_t>& buf, uint32_t v) {
    buf.push_back((v >> 24) & 0xFF);
    buf.push_back((v >> 16) & 0xFF);
    buf.push_back((v >> 8) & 0xFF);
    buf.push_back(v & 0xFF);
}
void writeType(std::vector<uint8_t>& buf, const char* type) {
    for (int i = 0; i < 4; i++) buf.push_back(static_cast<uint8_t>(type[i]));
}
std::vector<uint8_t> fullBox(const char* type, const std::vector<uint8_t>& content) {
    std::vector<uint8_t> box;
    writeU32BE(box, 8 + 4 + static_cast<uint32_t>(content.size()));
    writeType(box, type);
    box.push_back(0);
    box.push_back(0); box.push_back(0); box.push_back(0);
    box.insert(box.end(), content.begin(), content.end());
    return box;
}
std::vector<uint8_t> container(const char* type,
                               const std::vector<std::vector<uint8_t>>& children) {
    std::vector<uint8_t> content;
    for (const auto& c : children) content.insert(content.end(), c.begin(), c.end());
    std::vector<uint8_t> box;
    writeU32BE(box, 8 + static_cast<uint32_t>(content.size()));
    writeType(box, type);
    box.insert(box.end(), content.begin(), content.end());
    return box;
}
std::vector<uint8_t> buildMoov(uint32_t timescale, uint32_t durationUnits) {
    std::vector<uint8_t> mdhd;
    writeU32BE(mdhd, 0);
    writeU32BE(mdhd, 0);
    writeU32BE(mdhd, timescale);
    writeU32BE(mdhd, durationUnits);
    std::vector<uint8_t> stsz;
    writeU32BE(stsz, 0);
    writeU32BE(stsz, 0);
    std::vector<uint8_t> stco;
    writeU32BE(stco, 0);
    auto stbl = container("stbl", {fullBox("stsz", stsz), fullBox("stco", stco)});
    auto minf = container("minf", {stbl});
    auto mdia = container("mdia", {fullBox("mdhd", mdhd), minf});
    auto trak = container("trak", {mdia});
    return container("moov", {trak});
}
std::vector<uint8_t> mdatBox(size_t payloadSize) {
    std::vector<uint8_t> buf;
    writeU32BE(buf, static_cast<uint32_t>(payloadSize + 8));
    writeType(buf, "mdat");
    buf.resize(buf.size() + payloadSize, 0);
    return buf;
}
std::vector<uint8_t> ftypBox() {
    std::vector<uint8_t> buf;
    writeU32BE(buf, 12);
    writeType(buf, "ftyp");
    writeU32BE(buf, 0);
    return buf;
}
void append(std::vector<uint8_t>& dst, const std::vector<uint8_t>& src) {
    dst.insert(dst.end(), src.begin(), src.end());
}
std::vector<uint8_t> buildFastStartMp4(uint32_t timescale, uint32_t durationUnits,
                                       size_t mdatPayload) {
    std::vector<uint8_t> f;
    append(f, ftypBox());
    append(f, buildMoov(timescale, durationUnits));
    append(f, mdatBox(mdatPayload));
    return f;
}
std::vector<uint8_t> buildMoovAtEndMp4(uint32_t timescale, uint32_t durationUnits,
                                       size_t mdatPayload) {
    std::vector<uint8_t> f;
    append(f, ftypBox());
    append(f, mdatBox(mdatPayload));
    append(f, buildMoov(timescale, durationUnits));
    return f;
}

}  // namespace

class PrefetchStreamTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> http;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_pfstream_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);
        http = std::make_shared<MockPlatformHttp>();
    }
    void TearDown() override { fs::remove_all(tmpDir); }

    std::unique_ptr<MediaCache> makeCache(VideoPrefetchDefaults defaults = {}) {
        MediaCacheConfig cfg;
        cfg.basePath = tmpDir.string();
        cfg.maxSizeBytes = 32 * 1024 * 1024;
        cfg.strategy = CacheStrategy::CacheFirst;
        cfg.maxConcurrentDownloads = 2;
        cfg.http = http;
        cfg.videoPrefetch = defaults;
        return std::make_unique<MediaCache>(cfg);
    }

    // Largest contiguous prefix [0, n) currently cached for `cacheKey`.
    static int64_t headBytes(MediaCache& cache, const std::string& cacheKey) {
        int64_t covered = 0;
        for (const auto& r : cache.getBufferedRanges(cacheKey)) {
            if (r.fromBytes <= covered && r.toBytes > covered) covered = r.toBytes;
        }
        return covered;
    }

    static bool waitFor(const std::function<bool()>& pred, int timeoutMs = 4000) {
        auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(timeoutMs);
        while (std::chrono::steady_clock::now() < deadline) {
            if (pred()) return true;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        return pred();
    }
};

TEST_F(PrefetchStreamTest, RegistersEntryAndWarmsHeadByBytes) {
    const std::string url = "https://ex.com/feed_bytes.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    cache->prefetchStream(url, url, /*bytes=*/120000, /*seconds=*/0);

    // The entry is registered immediately - never orphaned bytes.
    EXPECT_TRUE(cache->getMetadata(url).has_value());
    // …and the head warms in the background.
    EXPECT_TRUE(waitFor([&] { return headBytes(*cache, url) >= 110000; }));
}

TEST_F(PrefetchStreamTest, WarmsHeadBySecondsViaFastStartMoov) {
    const std::string url = "https://ex.com/feed_seconds.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    cache->prefetchStream(url, url, /*bytes=*/0, /*seconds=*/8);

    // 150KB is well past the 64KB probe → moov was parsed + the window resolved.
    EXPECT_TRUE(waitFor([&] { return headBytes(*cache, url) >= 150000; }));
}

TEST_F(PrefetchStreamTest, WarmsHeadBySecondsViaMoovAtEnd) {
    const std::string url = "https://ex.com/feed_moovend.mp4";
    http->setRangeResponse(url, buildMoovAtEndMp4(1000, 10000, 240000));
    auto cache = makeCache();

    cache->prefetchStream(url, url, /*bytes=*/0, /*seconds=*/8);

    // Non-faststart: the detached session must survive its async trailing-moov
    // fetch (proving the completion guard kept it alive across the chain).
    EXPECT_TRUE(waitFor([&] { return headBytes(*cache, url) >= 150000; }));
}

TEST_F(PrefetchStreamTest, FallsBackToCacheLevelDefaults) {
    const std::string url = "https://ex.com/feed_default.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));

    VideoPrefetchDefaults defaults;
    defaults.prefetchBytes = 120000;
    auto cache = makeCache(defaults);

    // No explicit verb args / config → the cache-level default warms the head.
    cache->prefetchStream(url, url);
    EXPECT_TRUE(waitFor([&] { return headBytes(*cache, url) >= 110000; }));
}

TEST_F(PrefetchStreamTest, LaterSessionResumesFromWarmedHead) {
    const std::string url = "https://ex.com/feed_resume.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    cache->prefetchStream(url, url, /*bytes=*/120000);
    ASSERT_TRUE(waitFor([&] { return headBytes(*cache, url) >= 110000; }));

    // The user taps the item: a real session for the same key finds the head
    // already cached (no extra fetch needed for the warmed prefix).
    auto session = cache->createStreamingSession(url, url, StreamingConfig{});
    EXPECT_TRUE(session->hasRange(0, 110000));
}

TEST_F(PrefetchStreamTest, ManyConcurrentFeedWarmsDoNotCrash) {
    auto cache = makeCache();
    std::vector<std::string> urls;
    for (int i = 0; i < 12; ++i) {
        std::string u = "https://ex.com/feed_item_" + std::to_string(i) + ".mp4";
        http->setRangeResponse(u, buildFastStartMp4(1000, 10000, 240000));
        urls.push_back(u);
    }
    // Warm a whole feed of items, fire-and-forget.
    for (const auto& u : urls) cache->prefetchStream(u, u, /*bytes=*/80000);

    for (const auto& u : urls) {
        EXPECT_TRUE(waitFor([&] { return cache->getMetadata(u).has_value(); }));
        EXPECT_TRUE(waitFor([&] { return headBytes(*cache, u) >= 70000; }));
    }
    // Destroying the cache here must not deadlock/crash even though detached
    // warms may still be unwinding (teardown ordering of the detached registry).
}

TEST_F(PrefetchStreamTest, NoPrefetchStillRegistersEntry) {
    const std::string url = "https://ex.com/feed_none.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    // No bytes/seconds anywhere → entry is registered, head stays cold beyond
    // the cheap probe (parity with `cache.stream()` registering the manifest).
    cache->prefetchStream(url, url);
    EXPECT_TRUE(waitFor([&] { return cache->getMetadata(url).has_value(); }));
}
