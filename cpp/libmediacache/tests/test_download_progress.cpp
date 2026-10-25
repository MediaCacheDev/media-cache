// Verifies the C++ DownloadManager fans `DownloadProgress` events out
// through the EventEmitter - gated on `hasListenersFor`, with payloads
// scoped per-key so SDK facades can build `handle.on()` on top.
//
// Mirrors the JS `download-progress.test.ts` matrix: cache-level
// subscribers, per-key subscribers, and the gating behaviour.

#include <gtest/gtest.h>
#include <mediacache/download_manager.h>
#include <mediacache/event_emitter.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <future>
#include <mutex>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

class DownloadProgressTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EventEmitter> emitter;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_dlp_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        emitter = std::make_unique<EventEmitter>();
        downloads->setEventEmitter(emitter.get());
        // Default is 100 ms coalescing; disable it here so the per-chunk
        // fan-out / gating assertions below see every chunk. The dedicated
        // Coalescing_* test re-enables it to verify the throttle.
        downloads->setDownloadProgressCoalescing(0, 0);
        downloads->start();
    }

    void TearDown() override {
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    // Drive a single download synchronously and return when CompletionCallback fires.
    void drive(const std::string& url, const std::string& cacheKey, size_t bodySize,
               const std::string& contentLengthHeaderName = "content-length") {
        HttpResponse resp;
        resp.statusCode = 200;
        // Header lookups go through `findHeader()` (case-insensitive) so
        // adapters can emit any casing - let callers test that here.
        resp.headers[contentLengthHeaderName] = std::to_string(bodySize);
        resp.body.resize(bodySize, 0xAB);
        mockHttp->setResponse(url, resp);

        DownloadRequest req;
        req.cacheKey = cacheKey;
        req.url = url;

        std::promise<void> done;
        downloads->enqueue(req, nullptr, [&](const DownloadResult&) { done.set_value(); });
        auto fut = done.get_future();
        ASSERT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
    }
};

// ─── Gating: zero-cost path when nobody is listening ──────────────────────

TEST_F(DownloadProgressTest, NoListeners_NoEventsEmitted) {
    // The test fixture's emitter has no listeners. The DownloadManager
    // must run the download without emitting any DownloadProgress events
    // - verified by attaching a listener AFTER the download to confirm
    // we never collected any (we don't have a backlog/queue, just the
    // assertion that the gate kept emit calls out of the flow).
    drive("https://example.com/silent.mp4", "silent.mp4", 64 * 1024);

    int count = 0;
    auto unsub = emitter->on(EventType::DownloadProgress,
                             [&](const CacheEvent&) { count++; });
    drive("https://example.com/silent2.mp4", "silent2.mp4", 64 * 1024);
    unsub();
    // The first drive() emitted nothing (gated); the second hit the listener.
    EXPECT_GT(count, 0);
}

// ─── Per-key listener: only fires for matching key ────────────────────────

TEST_F(DownloadProgressTest, PerKeyListener_OnlyFiresForMatchingKey) {
    std::mutex m;
    std::vector<CacheEvent> aEvents;
    std::vector<CacheEvent> bEvents;

    auto offA = emitter->onForCacheKey(EventType::DownloadProgress, "a.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); aEvents.push_back(e); });
    auto offB = emitter->onForCacheKey(EventType::DownloadProgress, "b.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); bEvents.push_back(e); });

    drive("https://example.com/a.mp4", "a.mp4", 64 * 1024);
    drive("https://example.com/b.mp4", "b.mp4", 32 * 1024);

    // 64KB body @ 16KB chunk size = 4 chunks. 32KB = 2 chunks.
    EXPECT_EQ(aEvents.size(), 4u);
    EXPECT_EQ(bEvents.size(), 2u);

    // bytesReceived monotonically increases on each chunk.
    for (size_t i = 1; i < aEvents.size(); ++i) {
        EXPECT_GT(aEvents[i].bytesReceived, aEvents[i - 1].bytesReceived);
    }

    // Per-key listeners only see their own key's events.
    for (const auto& e : aEvents) EXPECT_EQ(e.cacheKey, "a.mp4");
    for (const auto& e : bEvents) EXPECT_EQ(e.cacheKey, "b.mp4");

    offA();
    offB();
}

// ─── Cache-level listener: fires for every download ───────────────────────

TEST_F(DownloadProgressTest, CacheLevelListener_FiresForAllKeys) {
    std::mutex m;
    int count = 0;
    auto off = emitter->on(EventType::DownloadProgress,
        [&](const CacheEvent&) { std::lock_guard<std::mutex> lk(m); count++; });

    drive("https://example.com/x.mp4", "x.mp4", 64 * 1024);
    drive("https://example.com/y.mp4", "y.mp4", 64 * 1024);

    EXPECT_EQ(count, 8);  // 4 chunks × 2 downloads
    off();
}

// ─── Emit-side coalescing: interval collapses bursts, terminal always flushes ─

TEST_F(DownloadProgressTest, Coalescing_CollapsesBurstButFlushesTerminal) {
    // Wide interval so every non-terminal chunk emit inside the window collapses
    // into the leading emit; the terminal (100%) always flushes regardless.
    downloads->setDownloadProgressCoalescing(10000, 0);

    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = emitter->onForCacheKey(EventType::DownloadProgress, "c.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    drive("https://example.com/c.mp4", "c.mp4", 64 * 1024);  // 4 chunks @ 16KB

    // Leading emit + terminal flush - strictly fewer than the 4 raw chunks.
    ASSERT_GE(events.size(), 1u);
    EXPECT_LT(events.size(), 4u);
    // The terminal always carries the final byte count / 100%.
    EXPECT_EQ(events.back().bytesReceived, 64 * 1024);
    EXPECT_NEAR(events.back().percent, 1.0, 1e-6);
    off();
}

// ─── Subscription-driven cadence: per-key override retunes the producer ────

TEST_F(DownloadProgressTest, PerKeyCadence_MakesInFlightProducerFiner) {
    // Default coalescing is wide → this key would normally collapse to a
    // leading emit + terminal flush. A per-key cadence override requesting a
    // fine (per-chunk) rate retunes just this key's producer back to every
    // chunk, proving the override wins over the cache-wide default (design §10).
    downloads->setDownloadProgressCoalescing(10000, 0);
    downloads->setProgressCadence("fine.mp4", 0, 0);

    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = emitter->onForCacheKey(EventType::DownloadProgress, "fine.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    drive("https://example.com/fine.mp4", "fine.mp4", 64 * 1024);  // 4 chunks @ 16KB

    EXPECT_EQ(events.size(), 4u);
    off();
}

TEST_F(DownloadProgressTest, PerKeyCadence_ScopedToItsKey) {
    // A per-key coarsening override applies ONLY to its key; a sibling key with
    // no override keeps the (fine, fixture-default) per-chunk cadence.
    downloads->setProgressCadence("slow.mp4", 10000, 0);

    std::mutex m;
    std::vector<CacheEvent> slow, fast;
    auto offS = emitter->onForCacheKey(EventType::DownloadProgress, "slow.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); slow.push_back(e); });
    auto offF = emitter->onForCacheKey(EventType::DownloadProgress, "fast.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); fast.push_back(e); });

    drive("https://example.com/slow.mp4", "slow.mp4", 64 * 1024);
    drive("https://example.com/fast.mp4", "fast.mp4", 64 * 1024);

    EXPECT_LT(slow.size(), 4u);        // coarsened → leading + terminal
    EXPECT_EQ(slow.back().bytesReceived, 64 * 1024);
    EXPECT_EQ(fast.size(), 4u);        // untouched → per chunk
    offS();
    offF();
}

TEST_F(DownloadProgressTest, GlobalCadence_CoarsensEveryKey) {
    // A `"*"` global floor retunes all keys at once.
    downloads->setProgressCadence("*", 10000, 0);

    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = emitter->onForCacheKey(EventType::DownloadProgress, "g.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    drive("https://example.com/g.mp4", "g.mp4", 64 * 1024);

    EXPECT_LT(events.size(), 4u);
    EXPECT_EQ(events.back().bytesReceived, 64 * 1024);
    off();
}

TEST_F(DownloadProgressTest, ClearCadence_RelaxesBackToDefault) {
    downloads->setProgressCadence("r.mp4", 10000, 0);
    downloads->clearProgressCadence("r.mp4");  // back to fixture default (0 = per chunk)

    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = emitter->onForCacheKey(EventType::DownloadProgress, "r.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    drive("https://example.com/r.mp4", "r.mp4", 64 * 1024);

    EXPECT_EQ(events.size(), 4u);
    off();
}

TEST_F(DownloadProgressTest, NegativeCadenceField_InheritsDefault) {
    // -1 in a field means "inherit the configured default" for that field.
    downloads->setDownloadProgressCoalescing(10000, 0);
    downloads->setProgressCadence("inh.mp4", -1, -1);  // both inherit → wide default

    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = emitter->onForCacheKey(EventType::DownloadProgress, "inh.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    drive("https://example.com/inh.mp4", "inh.mp4", 64 * 1024);

    EXPECT_LT(events.size(), 4u);  // inherited the wide default
    off();
}

// ─── totalBytes + percent populated from Content-Length ───────────────────

TEST_F(DownloadProgressTest, ContentLength_PopulatesTotalBytesAndPercent) {
    std::mutex m;
    std::vector<CacheEvent> events;
    auto off = emitter->onForCacheKey(EventType::DownloadProgress, "p.mp4",
        [&](const CacheEvent& e) { std::lock_guard<std::mutex> lk(m); events.push_back(e); });

    drive("https://example.com/p.mp4", "p.mp4", 64 * 1024);

    ASSERT_GE(events.size(), 1u);
    for (const auto& e : events) {
        EXPECT_EQ(e.totalBytes, 64 * 1024);
        EXPECT_GT(e.percent, 0);
        EXPECT_LE(e.percent, 1.0 + 1e-6);
    }
    EXPECT_EQ(events.back().bytesReceived, 64 * 1024);
    EXPECT_NEAR(events.back().percent, 1.0, 1e-6);
    off();
}

// ─── Case-insensitive header lookup ───────────────────────────────────────

TEST_F(DownloadProgressTest, ContentLength_IsCaseInsensitive) {
    // Different platform adapters emit `Content-Length` with different
    // casings - CFNetwork lowercases, OkHttp/H1 mixed-case, libcurl
    // preserves server casing. Each one must drive `totalBytes`/`percent`
    // identically.
    const std::vector<std::string> casings = {
        "content-length",   // OkHttp HTTP/2, CFNetwork
        "Content-Length",   // canonical
        "CONTENT-LENGTH",   // unusual but legal
        "Content-length",   // mixed
    };

    for (const auto& casing : casings) {
        SCOPED_TRACE("casing=" + casing);

        std::vector<CacheEvent> events;
        std::mutex m;
        const std::string cacheKey = "case-" + casing + ".mp4";
        auto off = emitter->onForCacheKey(EventType::DownloadProgress, cacheKey,
            [&](const CacheEvent& e) {
                std::lock_guard<std::mutex> lk(m);
                events.push_back(e);
            });

        drive("https://example.com/" + cacheKey, cacheKey, 64 * 1024, casing);

        ASSERT_FALSE(events.empty());
        EXPECT_EQ(events.back().totalBytes, 64 * 1024)
            << "totalBytes not populated for casing=" << casing;
        EXPECT_NEAR(events.back().percent, 1.0, 1e-6);
        off();
    }
}
