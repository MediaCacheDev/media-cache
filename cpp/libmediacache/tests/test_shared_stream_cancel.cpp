// Several streaming sessions on one file, and one of them going idle.
//
// A session going idle cancels the key's downloads to stop spending bandwidth,
// and a cancel reaches every download for the key - whichever session asked for
// it. With two readers of one file, the one leaving took the other's download
// with it, and that reader then waited for bytes nobody was fetching. Players
// overlap like this whenever a view is remounted (the new one opens before the
// old one closes) and whenever two views show the same clip.
//
// So the cancel waits for the key's last reader.

#include <gtest/gtest.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

constexpr int64_t kFileSize = 256 * 1024;
constexpr int64_t kWindow = 64 * 1024;
const char* kUrl = "https://ex.com/clip.webm";

class SharedStreamCancelTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> http;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_shared_stream_cancel_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        http = std::make_shared<MockPlatformHttp>();
        http->setRangeResponse(kUrl, std::vector<uint8_t>(static_cast<size_t>(kFileSize), 0xAB));

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 10 * 1024 * 1024;
        config.strategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = http;
        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    /// Waits for `[from, to)` to be stored, or gives up after `ms`.
    bool waitForRange(StreamingSession& session, int64_t from, int64_t to, int ms = 3000) {
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms);
        while (std::chrono::steady_clock::now() < deadline) {
            if (session.hasRange(from, to)) return true;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        return session.hasRange(from, to);
    }
};

}  // namespace

TEST_F(SharedStreamCancelTest, AReaderGoingIdleLeavesTheOtherReadersDownload) {
    auto first = cache->createStreamingSession(kUrl, kUrl);
    first->requestRange(0, kWindow);
    ASSERT_TRUE(waitForRange(*first, 0, kWindow));

    http->setRequestDelay(kUrl, 300);
    auto second = cache->createStreamingSession(kUrl, kUrl);
    second->requestRange(kWindow, 2 * kWindow);
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    first->playerIdle();

    EXPECT_TRUE(waitForRange(*second, kWindow, 2 * kWindow));
}

// A stream opened with a head prefetch reads too, before any window is asked for.
TEST_F(SharedStreamCancelTest, AStreamWarmingItsHeadKeepsItWhenAnotherGoesIdle) {
    http->setRequestDelay(kUrl, 300);
    StreamingConfig warm;
    warm.prefetchBytes = kWindow;
    auto first = cache->createStreamingSession(kUrl, kUrl, warm);
    auto second = cache->createStreamingSession(kUrl, kUrl, warm);
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    first->playerIdle();

    EXPECT_TRUE(waitForRange(*second, 0, kWindow));
}

TEST_F(SharedStreamCancelTest, AClosedReaderNoLongerHoldsTheDownloadOpen) {
    {
        auto gone = cache->createStreamingSession(kUrl, kUrl);
        gone->requestRange(0, kWindow);
        ASSERT_TRUE(waitForRange(*gone, 0, kWindow));
    }

    http->setRequestDelay(kUrl, 300);
    auto last = cache->createStreamingSession(kUrl, kUrl);
    last->requestRange(kWindow, 2 * kWindow);
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    last->playerIdle();

    std::this_thread::sleep_for(std::chrono::milliseconds(600));
    EXPECT_FALSE(last->hasRange(kWindow, 2 * kWindow));
}

TEST_F(SharedStreamCancelTest, TheLastReaderGoingIdleStillCancels) {
    http->setRequestDelay(kUrl, 300);
    auto first = cache->createStreamingSession(kUrl, kUrl);
    auto second = cache->createStreamingSession(kUrl, kUrl);
    first->requestRange(0, kWindow);
    second->requestRange(0, kWindow);
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    first->playerIdle();
    second->playerIdle();

    std::this_thread::sleep_for(std::chrono::milliseconds(600));
    EXPECT_FALSE(second->hasRange(0, kWindow));
}
