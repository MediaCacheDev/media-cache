// A streamed video must be visible to the same instruments as everything else:
// `MediaCache::on(...)` and `getMetrics()`.
//
// It was not. StreamingSession went straight to DownloadManager::downloadMissing,
// which emits DownloadProgress and CacheProgress but never the hit/miss/completed
// lifecycle that MetricsCollector counts — so a whole video could be probed,
// downloaded, cached and replayed while totalRequests, cacheHits, cacheMisses
// and totalBytesDownloaded all stayed at zero. Every binding (Swift, Kotlin,
// Dart) inherits this core, so every platform reported a video as free.
//
// The accounting pinned down here, matching the JS core:
//   - one session = one MediaRequested and one CacheHit *or* CacheMiss, so
//     hitRate keeps meaning "of N media items, how many came from cache" and a
//     video cannot swamp it with dozens of range "requests";
//   - one window fill = one DownloadStarted/DownloadCompleted pair however many
//     gaps it spans, carrying the summed bytes and the *mean* per-request
//     latency, so bytes and activeDownloads stay accurate as playback proceeds
//     without latency growing with fragmentation;
//   - partial coverage is a miss carrying bytesFromCache, so bandwidthSaved
//     still credits what a half-watched video genuinely saved.

#include <gtest/gtest.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <mutex>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

constexpr int64_t kFileSize = 256 * 1024;
const char* kUrl = "https://ex.com/reel.mp4";

class StreamingEventsTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_stream_events_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);
        mockHttp = std::make_shared<MockPlatformHttp>();
        mockHttp->setRangeResponse(kUrl,
                                   std::vector<uint8_t>(static_cast<size_t>(kFileSize), 0xAB));
    }
    void TearDown() override { fs::remove_all(tmpDir); }

    std::unique_ptr<MediaCache> makeCache() {
        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 10 * 1024 * 1024;
        config.defaultStrategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = mockHttp;
        return std::make_unique<MediaCache>(config);
    }
};

/// Records every event of interest, in order, thread-safely.
struct Recorder {
    std::mutex m;
    std::vector<CacheEvent> events;
    std::vector<std::function<void()>> unsubs;

    void watch(MediaCache& cache, std::initializer_list<EventType> types) {
        for (EventType t : types) {
            unsubs.push_back(cache.on(t, [this](const CacheEvent& e) {
                std::lock_guard<std::mutex> lk(m);
                events.push_back(e);
            }));
        }
    }
    std::vector<CacheEvent> of(EventType type) {
        std::lock_guard<std::mutex> lk(m);
        std::vector<CacheEvent> out;
        for (const auto& e : events) if (e.type == type) out.push_back(e);
        return out;
    }
    ~Recorder() { for (auto& u : unsubs) u(); }
};

/// The download manager is asynchronous, so settle before asserting.
void settle(int ms = 700) {
    std::this_thread::sleep_for(std::chrono::milliseconds(ms));
}

// ── One session = one request ─────────────────────────────────────────────
TEST_F(StreamingEventsTest, SessionEmitsRequestLifecycleOnTheCacheBus) {
    auto cache = makeCache();
    Recorder rec;
    rec.watch(*cache, {EventType::MediaRequested, EventType::CacheHit, EventType::CacheMiss});

    auto session = cache->createStreamingSession(kUrl, kUrl);
    session->requestRange(0, 64 * 1024);
    settle();

    EXPECT_EQ(rec.of(EventType::MediaRequested).size(), 1u);
    // Cold key, so a miss — and never both.
    EXPECT_EQ(rec.of(EventType::CacheMiss).size(), 1u);
    EXPECT_EQ(rec.of(EventType::CacheHit).size(), 0u);
}

TEST_F(StreamingEventsTest, CountsOneRequestPerSessionNotPerRange) {
    auto cache = makeCache();
    Recorder rec;
    rec.watch(*cache, {EventType::MediaRequested, EventType::DownloadStarted,
                       EventType::DownloadCompleted});

    auto session = cache->createStreamingSession(kUrl, kUrl);
    session->requestRange(0, 64 * 1024);
    settle();
    session->requestRange(64 * 1024, 128 * 1024);
    settle();
    session->requestRange(128 * 1024, kFileSize);
    settle();

    // Several windows, each its own download…
    EXPECT_GE(rec.of(EventType::DownloadStarted).size(), 2u);
    EXPECT_EQ(rec.of(EventType::DownloadCompleted).size(),
              rec.of(EventType::DownloadStarted).size());
    // …and still exactly one request against the hit rate.
    EXPECT_EQ(rec.of(EventType::MediaRequested).size(), 1u);
    EXPECT_EQ(cache->getMetrics().totalRequests, 1);
}

// ── Bytes actually reach the counters ─────────────────────────────────────
TEST_F(StreamingEventsTest, CountsTheBytesItPulled) {
    auto cache = makeCache();

    auto session = cache->createStreamingSession(kUrl, kUrl);
    session->requestRange(0, kFileSize);
    settle(1200);

    auto metrics = cache->getMetrics();
    // Read 0 before the fix, however much was downloaded.
    EXPECT_EQ(metrics.totalBytesDownloaded, kFileSize);
    EXPECT_EQ(metrics.cacheMisses, 1);
    // Started and Completed are paired, so nothing is left dangling.
    EXPECT_EQ(metrics.activeDownloads, 0);
}

// ── A warm replay is a hit that costs nothing ─────────────────────────────
TEST_F(StreamingEventsTest, FullyCachedReplayIsAHitAndCostsNoRequests) {
    auto cache = makeCache();
    {
        auto warm = cache->createStreamingSession(kUrl, kUrl);
        warm->requestRange(0, kFileSize);
        settle(1200);
    }
    const int callsAfterWarm = mockHttp->getRequestCount(kUrl);

    Recorder rec;
    rec.watch(*cache, {EventType::CacheHit, EventType::CacheMiss});
    auto replay = cache->createStreamingSession(kUrl, kUrl);
    replay->requestRange(0, kFileSize);
    settle();

    auto hits = rec.of(EventType::CacheHit);
    ASSERT_EQ(hits.size(), 1u);
    EXPECT_EQ(hits.front().sizeBytes, kFileSize);
    EXPECT_EQ(rec.of(EventType::CacheMiss).size(), 0u);
    // The point of the whole library: the replay reached the network not at all.
    EXPECT_EQ(mockHttp->getRequestCount(kUrl), callsAfterWarm);
}

// ── Partial coverage: a miss that still credits the cached bytes ──────────
TEST_F(StreamingEventsTest, PartiallyCachedSessionIsAMissThatCreditsCachedBytes) {
    auto cache = makeCache();
    const int64_t warmed = 64 * 1024;
    {
        auto warm = cache->createStreamingSession(kUrl, kUrl);
        warm->requestRange(0, warmed);
        settle();
    }

    Recorder rec;
    rec.watch(*cache, {EventType::CacheHit, EventType::CacheMiss});
    const int64_t servedBefore = cache->getMetrics().totalBytesServedFromCache;

    auto second = cache->createStreamingSession(kUrl, kUrl);
    second->requestRange(0, kFileSize);
    settle(1200);

    // Still needed the network, so: a miss.
    auto misses = rec.of(EventType::CacheMiss);
    ASSERT_EQ(misses.size(), 1u);
    EXPECT_EQ(rec.of(EventType::CacheHit).size(), 0u);
    // But those bytes really were saved, and bandwidthSaved should say so.
    EXPECT_EQ(misses.front().bytesFromCache, warmed);
    EXPECT_EQ(cache->getMetrics().totalBytesServedFromCache, servedBefore + warmed);
}

// ── An already-cached window emits no phantom download ────────────────────
TEST_F(StreamingEventsTest, CachedWindowEmitsNoDownloadAndLeavesActiveBalanced) {
    auto cache = makeCache();
    auto session = cache->createStreamingSession(kUrl, kUrl);
    session->requestRange(0, 64 * 1024);
    settle();

    Recorder rec;
    rec.watch(*cache, {EventType::DownloadStarted, EventType::DownloadCompleted});
    // Same window again — nothing is missing, so nothing should be reported.
    session->requestRange(0, 64 * 1024);
    settle();

    EXPECT_EQ(rec.of(EventType::DownloadStarted).size(), 0u);
    EXPECT_EQ(rec.of(EventType::DownloadCompleted).size(), 0u);
    EXPECT_EQ(cache->getMetrics().activeDownloads, 0);
}

// ── avgNetworkLatencyMs has to mean per-request latency ───────────────────
//
// Two ways it stopped meaning that:
//
//   1. StrategyEngine emitted DownloadCompleted without setting latencyMs at
//      all, so every ordinary get() contributed the default 0 while still
//      counting — enough plain traffic and the average reads as zero.
//   2. A streamed window fill reported the wall time of the whole fill. One
//      fill is deliberately one download, but its gaps are separate requests,
//      so the figure grew with how fragmented the file happened to be and with
//      time spent queued behind other downloads — neither of which is latency.

TEST_F(StreamingEventsTest, PlainGetReportsItsRequestLatency) {
    mockHttp->setRequestDelay(kUrl, 40);
    auto cache = makeCache();

    cache->get(kUrl);
    settle(1200);

    const auto metrics = cache->getMetrics();
    ASSERT_EQ(metrics.completedDownloads, 1);
    // The point is that it is reported at all — 0 was the bug.
    EXPECT_GT(metrics.avgNetworkLatencyMs, 20.0);
}

TEST_F(StreamingEventsTest, FragmentedFillReportsPerRequestLatencyNotItsSpan) {
    constexpr int kDelayMs = 30;
    mockHttp->setRequestDelay(kUrl, kDelayMs);
    auto cache = makeCache();

    auto session = cache->createStreamingSession(kUrl, kUrl);
    // Enough stripes that the span and the mean are far apart: the gaps run two
    // at a time (maxConcurrentDownloads), so ~7 gaps span ~4 × kDelayMs while
    // the mean stays at ~1 ×. Fewer stripes and both figures satisfy the same
    // bound, which would make this pass whichever number was reported.
    const int64_t base = 100 * 1024;
    const int64_t stripe = 8192;
    for (int i = 0; i < 7; i++) {
        session->requestRange(base + i * stripe, base + i * stripe + 1024);
        settle(400);
    }

    Recorder rec;
    rec.watch(*cache, {EventType::DownloadCompleted});
    const int requestsBefore = mockHttp->getRequestCount(kUrl);

    session->requestRange(base, base + 7 * stripe);
    settle(3000);

    const int gapRequests = mockHttp->getRequestCount(kUrl) - requestsBefore;
    ASSERT_GT(gapRequests, 5);
    // Still one download for the whole fill.
    ASSERT_EQ(rec.of(EventType::DownloadCompleted).size(), 1u);

    const double reported = rec.of(EventType::DownloadCompleted).front().latencyMs;
    EXPECT_GT(reported, kDelayMs * 0.5);
    // A span-based figure would be several times this.
    EXPECT_LT(reported, kDelayMs * 2.0);
}

}  // namespace
