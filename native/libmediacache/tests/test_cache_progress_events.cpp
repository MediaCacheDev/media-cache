// Phase 1 (event-emission plan §4): the first-class `CacheProgress` event and
// the newly-emitted lifecycle events `CacheEvicted` (reason-tagged) and the
// `CacheExpired`→`CacheEvicted` fold. Verifies the core push + emit-side
// coalescing + opt-in gate that native bindings now subscribe to instead of
// polling.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <mutex>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

class CacheProgressEventsTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_progress_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);
        mockHttp = std::make_shared<MockPlatformHttp>();
    }
    void TearDown() override { fs::remove_all(tmpDir); }

    std::unique_ptr<MediaCache> makeCache(int progressIntervalMs,
                                          int64_t maxSizeBytes = 10 * 1024 * 1024) {
        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = maxSizeBytes;
        config.strategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = mockHttp;
        config.cacheProgressIntervalMs = progressIntervalMs;
        return std::make_unique<MediaCache>(config);
    }

    void setBody(const std::string& url, size_t size, uint8_t fill = 0xAB) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.headers["content-length"] = std::to_string(size);
        resp.body.assign(size, fill);
        mockHttp->setResponse(url, resp);
    }
};

// ── Opt-in gate: no CacheProgress work when nobody subscribes ──────────────
TEST_F(CacheProgressEventsTest, Gated_NoListenerThenListener) {
    auto cache = makeCache(/*progressIntervalMs=*/0);

    setBody("https://ex.com/silent.mp4", 64 * 1024);
    cache->get("https://ex.com/silent.mp4");  // no listener → gated, no emits

    std::atomic<int> count{0};
    auto off = cache->eventEmitter().on(EventType::CacheProgress,
        [&](const CacheEvent&) { count++; });

    setBody("https://ex.com/watched.mp4", 64 * 1024);
    cache->get("https://ex.com/watched.mp4");
    off();

    EXPECT_GT(count.load(), 0);
}

// ── Push: ranges/bytes grow from 0, monotonic, terminal reaches full size ──
TEST_F(CacheProgressEventsTest, PushGrowsMonotonicallyToFullSize) {
    auto cache = makeCache(/*progressIntervalMs=*/0);  // no coalescing → per chunk

    const size_t body = 64 * 1024;
    setBody("https://ex.com/v.mp4", body);

    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = cache->eventEmitter().onForCacheKey(
        EventType::CacheProgress, "https://ex.com/v.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    cache->get("https://ex.com/v.mp4");
    off();

    ASSERT_GE(events.size(), 2u) << "expected multiple pushes with no coalescing";
    for (size_t i = 1; i < events.size(); ++i) {
        EXPECT_GE(events[i].bytesReceived, events[i - 1].bytesReceived);
    }
    EXPECT_EQ(events.back().bytesReceived, static_cast<int64_t>(body));
    for (const auto& e : events) EXPECT_EQ(e.cacheKey, "https://ex.com/v.mp4");
}

// ── includeRanges gate: ranges only built when a subscriber asks for them ──
TEST_F(CacheProgressEventsTest, RangesOmittedWhenNotRequested) {
    auto cache = makeCache(/*progressIntervalMs=*/0);
    const size_t body = 64 * 1024;
    setBody("https://ex.com/nr.mp4", body);

    std::mutex m;
    std::vector<CacheEvent> events;
    // wantsRanges defaults to false → payload carries scalars + delta only.
    auto off = cache->eventEmitter().onForCacheKey(
        EventType::CacheProgress, "https://ex.com/nr.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    cache->get("https://ex.com/nr.mp4");
    off();

    ASSERT_GE(events.size(), 1u);
    for (const auto& e : events) EXPECT_TRUE(e.ranges.empty());
}

TEST_F(CacheProgressEventsTest, RangesIncludedWhenRequested) {
    auto cache = makeCache(/*progressIntervalMs=*/0);
    const size_t body = 64 * 1024;
    setBody("https://ex.com/wr.mp4", body);

    std::mutex m;
    std::vector<CacheEvent> events;
    // wantsRanges=true → producer attaches the merged buffered range set.
    auto off = cache->eventEmitter().onForCacheKey(
        EventType::CacheProgress, "https://ex.com/wr.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); },
        /*wantsRanges=*/true);

    cache->get("https://ex.com/wr.mp4");
    off();

    ASSERT_GE(events.size(), 1u);
    // Terminal push carries the full contiguous coverage [0, body).
    const auto& last = events.back();
    ASSERT_FALSE(last.ranges.empty());
    int64_t covered = 0;
    for (const auto& r : last.ranges) covered += (r.toBytes - r.fromBytes);
    EXPECT_EQ(covered, static_cast<int64_t>(body));
    EXPECT_EQ(last.ranges.front().fromBytes, 0);
}

// ── Emit-side coalescing: fewer CacheProgress than raw write chunks ────────
TEST_F(CacheProgressEventsTest, CoalescingCollapsesFastChunks) {
    // Large interval: a fast in-memory download lands all chunks within one
    // window so the coalescer collapses them (leading emit + terminal flush).
    auto cache = makeCache(/*progressIntervalMs=*/10000);

    const size_t body = 256 * 1024;  // 16 write chunks
    setBody("https://ex.com/big.mp4", body);

    std::atomic<int> progressCount{0};
    std::atomic<int> downloadCount{0};
    auto offP = cache->eventEmitter().on(EventType::CacheProgress,
        [&](const CacheEvent&) { progressCount++; });
    auto offD = cache->eventEmitter().on(EventType::DownloadProgress,
        [&](const CacheEvent&) { downloadCount++; });

    cache->get("https://ex.com/big.mp4");
    offP();
    offD();

    EXPECT_GT(downloadCount.load(), progressCount.load())
        << "coalescer should collapse many write chunks into few emits";
    EXPECT_GE(progressCount.load(), 1);
}

// ── CacheEvicted (reason "size") on size-budget reclaim ───────────────────
TEST_F(CacheProgressEventsTest, SizeEvictionEmitsReasonSize) {
    // Small budget so the second store forces the first out.
    auto cache = makeCache(/*progressIntervalMs=*/0, /*maxSizeBytes=*/128 * 1024);

    std::mutex m;
    std::vector<CacheEvent> evicted;
    auto off = cache->eventEmitter().on(EventType::CacheEvicted,
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); evicted.push_back(e); });

    setBody("https://ex.com/a.mp4", 100 * 1024, 0x01);
    setBody("https://ex.com/b.mp4", 100 * 1024, 0x02);
    cache->get("https://ex.com/a.mp4");
    cache->get("https://ex.com/b.mp4");  // pushes total over 128KB → evict a
    off();

    ASSERT_FALSE(evicted.empty());
    bool sawSize = false;
    for (const auto& e : evicted) if (e.reason == "size") sawSize = true;
    EXPECT_TRUE(sawSize);
    EXPECT_GT(evicted.front().freedBytes, 0);
}

// ── CacheExpired folds into CacheEvicted (reason "ttl") on sweep ──────────
TEST_F(CacheProgressEventsTest, ExpiryEmitsCacheEvictedReasonTtl) {
    auto cache = makeCache(/*progressIntervalMs=*/0);

    std::mutex m;
    std::vector<CacheEvent> evicted;
    auto off = cache->eventEmitter().on(EventType::CacheEvicted,
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); evicted.push_back(e); });

    setBody("https://ex.com/exp.mp4", 4 * 1024);
    GetOptions opts;
    opts.ttl = 0;  // expire immediately
    cache->get("https://ex.com/exp.mp4", opts);

    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    cache->runProactiveSweep();  // reaps expired → CacheEvicted reason "ttl"
    off();

    bool sawTtl = false;
    for (const auto& e : evicted) if (e.reason == "ttl") sawTtl = true;
    EXPECT_TRUE(sawTtl);
}

}  // namespace
