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
// Synthetic MP4 builders (mirror test_mp4_parser.cpp's box helpers) so we can
// exercise the auto-prefetch probe→parse-moov→resolve→warm continuation end to
// end against a range-serving mock HTTP.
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
    box.push_back(0);  // version
    box.push_back(0); box.push_back(0); box.push_back(0);  // flags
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

// A minimal but valid moov carrying one track with the given timescale/duration.
std::vector<uint8_t> buildMoov(uint32_t timescale, uint32_t durationUnits) {
    std::vector<uint8_t> mdhd;
    writeU32BE(mdhd, 0);              // creation
    writeU32BE(mdhd, 0);              // modification
    writeU32BE(mdhd, timescale);      // timescale
    writeU32BE(mdhd, durationUnits);  // duration

    std::vector<uint8_t> stsz;
    writeU32BE(stsz, 0);  // variable
    writeU32BE(stsz, 0);  // sample_count

    std::vector<uint8_t> stco;
    writeU32BE(stco, 0);  // 0 chunks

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
    writeU32BE(buf, 0);  // 4-byte payload
    return buf;
}

void append(std::vector<uint8_t>& dst, const std::vector<uint8_t>& src) {
    dst.insert(dst.end(), src.begin(), src.end());
}

// ftyp + moov + mdat (streaming-optimised / faststart)
std::vector<uint8_t> buildFastStartMp4(uint32_t timescale, uint32_t durationUnits,
                                       size_t mdatPayload) {
    std::vector<uint8_t> f;
    append(f, ftypBox());
    append(f, buildMoov(timescale, durationUnits));
    append(f, mdatBox(mdatPayload));
    return f;
}

// ftyp + mdat + moov (non-faststart, moov trails the media)
std::vector<uint8_t> buildMoovAtEndMp4(uint32_t timescale, uint32_t durationUnits,
                                       size_t mdatPayload) {
    std::vector<uint8_t> f;
    append(f, ftypBox());
    append(f, mdatBox(mdatPayload));
    append(f, buildMoov(timescale, durationUnits));
    return f;
}

}  // namespace

class AutoPrefetchTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> http;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_autopf_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);
        http = std::make_shared<MockPlatformHttp>();
    }
    void TearDown() override { fs::remove_all(tmpDir); }

    std::unique_ptr<MediaCache> makeCache(VideoPrefetchDefaults defaults = {}) {
        MediaCacheConfig cfg;
        cfg.basePath = tmpDir.string();
        cfg.maxSizeBytes = 32 * 1024 * 1024;
        cfg.defaultStrategy = CacheStrategy::CacheFirst;
        cfg.maxConcurrentDownloads = 2;
        cfg.http = http;
        cfg.videoPrefetch = defaults;
        return std::make_unique<MediaCache>(cfg);
    }

    // Poll `pred` until true or the deadline lapses.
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

TEST_F(AutoPrefetchTest, PrefetchBytesWarmsHeadImmediately) {
    const std::string url = "https://ex.com/bytes.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    StreamingConfig cfg;
    cfg.prefetchBytes = 120000;
    auto session = cache->createStreamingSession(url, url, cfg);

    // 120KB warmed from byte 0 - far past the 64KB minimum probe window.
    EXPECT_TRUE(waitFor([&] { return session->hasRange(0, 110000); }));
}

TEST_F(AutoPrefetchTest, PrefetchSecondsResolvesViaFastStartMoov) {
    const std::string url = "https://ex.com/faststart.mp4";
    // 10s video, 240KB media. 8s → ~0.8 * total ≈ 192KB warmed.
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    StreamingConfig cfg;
    cfg.prefetchSeconds = 8;
    auto session = cache->createStreamingSession(url, url, cfg);

    // 150KB is well past the 64KB probe, proving moov was parsed and the
    // seconds window was resolved + warmed.
    EXPECT_TRUE(waitFor([&] { return session->hasRange(0, 150000); }));
}

TEST_F(AutoPrefetchTest, PrefetchSecondsResolvesViaMoovAtEnd) {
    const std::string url = "https://ex.com/moovatend.mp4";
    http->setRangeResponse(url, buildMoovAtEndMp4(1000, 10000, 240000));
    auto cache = makeCache();

    StreamingConfig cfg;
    cfg.prefetchSeconds = 8;
    auto session = cache->createStreamingSession(url, url, cfg);

    // moov isn't in the head probe here - the continuation must fetch the
    // trailing region, parse it, then warm the resolved window.
    EXPECT_TRUE(waitFor([&] { return session->hasRange(0, 150000); }));
}

TEST_F(AutoPrefetchTest, CacheLevelDefaultBytesApplyWhenSessionUnset) {
    const std::string url = "https://ex.com/cachedefault.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));

    VideoPrefetchDefaults defaults;
    defaults.prefetchBytes = 120000;
    auto cache = makeCache(defaults);

    // No per-session prefetch → cache-level default should warm the head.
    auto session = cache->createStreamingSession(url, url, StreamingConfig{});
    EXPECT_TRUE(waitFor([&] { return session->hasRange(0, 110000); }));
}

TEST_F(AutoPrefetchTest, SessionOverrideWinsOverCacheDefault) {
    const std::string url = "https://ex.com/override.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));

    VideoPrefetchDefaults defaults;
    defaults.prefetchBytes = 8;  // tiny cache-level default
    auto cache = makeCache(defaults);

    StreamingConfig cfg;
    cfg.prefetchBytes = 120000;  // session override should win
    auto session = cache->createStreamingSession(url, url, cfg);
    EXPECT_TRUE(waitFor([&] { return session->hasRange(0, 110000); }));
}

TEST_F(AutoPrefetchTest, NoPrefetchLeavesHeadCold) {
    const std::string url = "https://ex.com/noprefetch.mp4";
    http->setRangeResponse(url, buildFastStartMp4(1000, 10000, 240000));
    auto cache = makeCache();

    auto session = cache->createStreamingSession(url, url, StreamingConfig{});
    // Give any stray warm a chance to (not) happen.
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    EXPECT_FALSE(session->hasRange(0, 1000));
}
