// §P1.5g — Event vs. work deduplication semantics.
//
// Verifies the target model at the C++ layer:
//   - K concurrent `StrategyEngine::get()` calls on the same cold key
//     trigger exactly 1 HTTP fetch, 1 storage write, and 1 set of
//     download-lifecycle events (DownloadStarted / DownloadCompleted /
//     CacheStored) — the *work* is coalesced.
//   - But all K callers see their own MediaRequested + CacheMiss events —
//     the *observability* is per-caller.
//   - K subsequent concurrent gets on the now-warm key are all cache hits
//     with zero extra network / storage work and zero lifecycle events.
//
// The hermetic HTTP mock blocks every request until `release()` is called,
// so all K strategy-level callers are guaranteed to be parked inside
// `fetchAndStore` before the fetch completes. This pins the leader/
// subscriber race open and makes the assertions exact.

#include <gtest/gtest.h>
#include <functional>
#include <cstdint>
#include <mediacache/strategy_engine.h>
#include <mediacache/cache_index.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/download_manager.h>
#include <mediacache/eviction_manager.h>
#include <mediacache/event_emitter.h>
#include <mediacache/platform_http.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <future>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

// Hermetic blocking HTTP: every execute() parks until release() is invoked.
// Tracks request count (should be exactly 1 for a K-way leader-gated fetch)
// and peak concurrency (should be 1 — only the leader ever reaches HTTP).
class BlockingHttp : public PlatformHttp {
public:
    std::atomic<int> requestsReceived{0};
    std::atomic<int> concurrentPeak{0};
    std::atomic<int> inFlight{0};

    void setBody(std::vector<uint8_t> b) {
        std::lock_guard<std::mutex> lk(mu_);
        body_ = std::move(b);
    }

    void release() {
        {
            std::lock_guard<std::mutex> lk(mu_);
            released_ = true;
        }
        cv_.notify_all();
    }

    HttpResponse execute(const HttpRequest& /*request*/) override {
        requestsReceived.fetch_add(1);
        const int inflight = inFlight.fetch_add(1) + 1;
        for (int peak = concurrentPeak.load();
             inflight > peak && !concurrentPeak.compare_exchange_weak(peak, inflight);) {}

        {
            std::unique_lock<std::mutex> lk(mu_);
            cv_.wait(lk, [this] { return released_; });
        }

        inFlight.fetch_sub(1);

        HttpResponse resp;
        resp.statusCode = 200;
        {
            std::lock_guard<std::mutex> lk(mu_);
            resp.body = body_;
        }
        resp.headers["content-length"] = std::to_string(resp.body.size());
        return resp;
    }

    void executeStreaming(
        const HttpRequest& request,
        std::function<void(const uint8_t*, size_t)> onChunk,
        std::function<void(const HttpResponse&)> onComplete,
        HeadersCallback onHeaders = nullptr) override {
        HttpResponse r = execute(request);
        if (onHeaders) onHeaders(r.statusCode, r.headers);
        if (onChunk && !r.body.empty()) onChunk(r.body.data(), r.body.size());
        if (onComplete) onComplete(r);
    }

    void cancel(const std::string& /*url*/) override {}

private:
    std::mutex mu_;
    std::condition_variable cv_;
    bool released_ = false;
    std::vector<uint8_t> body_;
};

}  // namespace

class ConcurrentGetsTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<CacheIndex> index;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<BlockingHttp> http;
    std::unique_ptr<DownloadManager> downloads;
    std::unique_ptr<EvictionManager> eviction;
    std::unique_ptr<EventEmitter> emitter;
    std::unique_ptr<StrategyEngine> engine;

    std::mutex eventsMutex;
    std::vector<CacheEvent> capturedEvents;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_concurrent_gets_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        index = std::make_unique<CacheIndex>((tmpDir / "index.json").string());
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        http = std::make_shared<BlockingHttp>();
        // 8 worker threads — must be > K so nothing serializes at the DM queue level.
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, http, 8);
        eviction = std::make_unique<EvictionManager>(*index, *store);
        emitter = std::make_unique<EventEmitter>();
        engine = std::make_unique<StrategyEngine>(*index, *store, *downloads, *eviction, emitter.get());

        for (int i = 0; i <= static_cast<int>(EventType::Error); i++) {
            emitter->on(static_cast<EventType>(i), [this](const CacheEvent& e) {
                std::lock_guard<std::mutex> lk(eventsMutex);
                capturedEvents.push_back(e);
            });
        }

        downloads->start();
    }

    void TearDown() override {
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    int countOfType(EventType type) {
        std::lock_guard<std::mutex> lk(eventsMutex);
        int n = 0;
        for (const auto& e : capturedEvents) if (e.type == type) ++n;
        return n;
    }

    void clearEvents() {
        std::lock_guard<std::mutex> lk(eventsMutex);
        capturedEvents.clear();
    }
};

TEST_F(ConcurrentGetsTest, ColdKey_KCallersShareOneFetchAndStore) {
    const int K = 6;
    const std::string url = "https://example.test/video.bin";
    http->setBody(std::vector<uint8_t>(256, 0x42));

    // Launch K threads concurrently; each calls get() on the same cold key.
    std::vector<std::future<GetResult>> futures;
    futures.reserve(K);
    std::atomic<int> started{0};

    for (int i = 0; i < K; i++) {
        futures.push_back(std::async(std::launch::async, [&] {
            started.fetch_add(1);
            GetOptions opts;
            opts.strategy = CacheStrategy::CacheFirst;
            opts.ignoreServerHeaders = true;
            return engine->get(url, opts);
        }));
    }

    // Wait for all K callers to have entered the engine. The first one
    // becomes leader and blocks inside BlockingHttp::execute; the others
    // park on the shared_future inside fetchAndStore.
    while (started.load() < K) std::this_thread::sleep_for(std::chrono::milliseconds(1));
    // Small settling delay so subscribers definitely arrive after the leader
    // has registered the in-flight shared_future.
    std::this_thread::sleep_for(std::chrono::milliseconds(50));

    // At this point only one HTTP request should be in flight.
    EXPECT_EQ(http->inFlight.load(), 1);

    // Release the fetch — leader drains, subscribers wake up.
    http->release();

    std::vector<GetResult> results;
    for (auto& f : futures) results.push_back(f.get());

    // All K callers see the same successful, non-empty uri (they share the
    // leader's GetResult via the shared_future).
    for (int i = 0; i < K; i++) {
        EXPECT_TRUE(results[i].error.empty()) << "caller " << i << " got error: " << results[i].error;
        EXPECT_FALSE(results[i].uri.empty()) << "caller " << i << " got empty uri";
        EXPECT_EQ(results[i].sizeBytes, 256);
    }

    // ── Work is deduped ─────────────────────────────────────────────
    EXPECT_EQ(http->requestsReceived.load(), 1);
    EXPECT_EQ(http->concurrentPeak.load(), 1);

    // ── Observability is per-caller for request-level events ─────────
    EXPECT_EQ(countOfType(EventType::MediaRequested), K);
    EXPECT_EQ(countOfType(EventType::CacheMiss), K);

    // ── Observability is per-work for download-lifecycle events ──────
    EXPECT_EQ(countOfType(EventType::DownloadStarted), 1);
    EXPECT_EQ(countOfType(EventType::DownloadCompleted), 1);
    EXPECT_EQ(countOfType(EventType::DownloadFailed), 0);
    EXPECT_EQ(countOfType(EventType::CacheStored), 1);
}

TEST_F(ConcurrentGetsTest, WarmKey_KCallersAllHitCacheNoExtraWork) {
    const int K = 6;
    const std::string url = "https://example.test/warm.bin";
    http->setBody(std::vector<uint8_t>(128, 0x7E));

    // Phase 1 — populate the cache with a single blocking fetch.
    std::thread releaser([this] {
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        http->release();
    });
    GetOptions opts;
    opts.strategy = CacheStrategy::CacheFirst;
    opts.ignoreServerHeaders = true;
    GetResult warm = engine->get(url, opts);
    releaser.join();
    ASSERT_TRUE(warm.error.empty());
    ASSERT_FALSE(warm.uri.empty());

    // Reset counters so Phase 2 assertions are clean.
    const int httpRequestsAfterPhase1 = http->requestsReceived.load();
    clearEvents();

    // Phase 2 — K concurrent gets on the now-warm key.
    std::vector<std::future<GetResult>> futures;
    futures.reserve(K);
    for (int i = 0; i < K; i++) {
        futures.push_back(std::async(std::launch::async, [&] {
            GetOptions phase2Opts;
            phase2Opts.strategy = CacheStrategy::CacheFirst;
            phase2Opts.ignoreServerHeaders = true;
            return engine->get(url, phase2Opts);
        }));
    }
    for (auto& f : futures) {
        GetResult r = f.get();
        EXPECT_TRUE(r.error.empty());
        EXPECT_TRUE(r.fromCache);
        EXPECT_FALSE(r.uri.empty());
    }

    // No additional HTTP traffic on the warm path.
    EXPECT_EQ(http->requestsReceived.load(), httpRequestsAfterPhase1);

    // Per-caller request-level events stayed per-caller on the hit path.
    EXPECT_EQ(countOfType(EventType::MediaRequested), K);
    EXPECT_EQ(countOfType(EventType::CacheHit), K);
    EXPECT_EQ(countOfType(EventType::CacheMiss), 0);

    // No download-lifecycle / store events on the hit path.
    EXPECT_EQ(countOfType(EventType::DownloadStarted), 0);
    EXPECT_EQ(countOfType(EventType::DownloadCompleted), 0);
    EXPECT_EQ(countOfType(EventType::CacheStored), 0);
}
