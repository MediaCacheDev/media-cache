// Cancelling one caller out of several that share a download.
//
// K concurrent `get()` calls for one key are deduplicated onto a single
// transfer (see test_concurrent_gets.cpp). That makes "cancel" ambiguous: the
// caller who cancels is one of K, and the other K-1 are still waiting for the
// same bytes. Keyed on the cache key alone - which is all `cancelDownload(key)`
// can do - closing one screen aborts the same image for the nav bar and the
// menu, and since a cancelled whole-asset transfer discards its bytes
// (docs/partial-bytes-cancellation-and-coverage.md §7), they refetch from zero.
//
// So a cancel carries the caller's `requestId` and the transfer survives until
// its last interested caller lets go. The web core has always worked this way
// (`DownloadQueue.enqueue` in js/core/src/queue.ts refcounts subscribers); this
// is the C++ side catching up.
//
// The HTTP mock parks every request until released, so all K callers are
// guaranteed to be inside `fetchAndStore` when the cancel arrives. `cancel()` on
// the mock counts and releases, standing in for a real client aborting a
// connection - so `httpCancels` is a direct read on "was the transfer actually
// stopped", independent of what the callers were told.

#include <gtest/gtest.h>
#include <functional>
#include <cstdint>

#include <mediacache/event_emitter.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <mediacache/strategy_engine.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <future>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

class ParkingHttp : public PlatformHttp {
public:
    std::atomic<int> requestsReceived{0};
    std::atomic<int> httpCancels{0};
    std::atomic<int> statusCode{200};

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
        {
            std::unique_lock<std::mutex> lk(mu_);
            cv_.wait(lk, [this] { return released_; });
        }
        HttpResponse resp;
        resp.statusCode = statusCode.load();
        if (resp.statusCode >= 400) resp.error = "HTTP " + std::to_string(resp.statusCode);
        {
            std::lock_guard<std::mutex> lk(mu_);
            resp.body = body_;
        }
        resp.headers["content-length"] = std::to_string(resp.body.size());
        return resp;
    }

    void executeStreaming(const HttpRequest& request,
                          std::function<void(const uint8_t*, size_t)> onChunk,
                          std::function<void(const HttpResponse&)> onComplete,
                          HeadersCallback onHeaders = nullptr) override {
        HttpResponse r = execute(request);
        if (onHeaders) onHeaders(r.statusCode, r.headers);
        if (onChunk && !r.body.empty() && r.statusCode < 400) {
            onChunk(r.body.data(), r.body.size());
        }
        if (onComplete) onComplete(r);
    }

    // A real client aborts the connection here, so releasing is the honest
    // mock: the parked transfer ends rather than hanging until the test cleans
    // up. The count is what the tests assert on.
    void cancel(const std::string& /*url*/) override {
        httpCancels.fetch_add(1);
        release();
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    bool released_ = false;
    std::vector<uint8_t> body_;
};

}  // namespace

class CancelRefcountTest : public ::testing::Test {
protected:
    static constexpr const char* kUrl = "https://example.test/shared.bin";

    fs::path tmpDir;
    std::shared_ptr<ParkingHttp> http;
    std::unique_ptr<MediaCache> cache;

    std::mutex eventsMutex;
    std::vector<CacheEvent> events;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_cancel_refcount_" +
                  std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);

        http = std::make_shared<ParkingHttp>();
        http->setBody(std::vector<uint8_t>(256, 0x42));

        MediaCacheConfig cfg;
        cfg.basePath = tmpDir.string();
        cfg.http = http;
        cfg.maxConcurrentDownloads = 8;
        cache = std::make_unique<MediaCache>(cfg);

        for (auto type : {EventType::DownloadCancelled, EventType::DownloadCompleted,
                          EventType::DownloadFailed}) {
            cache->on(type, [this](const CacheEvent& e) {
                std::lock_guard<std::mutex> lk(eventsMutex);
                events.push_back(e);
            });
        }
    }

    void TearDown() override {
        http->release();  // never leave a worker parked at teardown
        cache.reset();
        fs::remove_all(tmpDir);
    }

    int countOf(EventType type) {
        std::lock_guard<std::mutex> lk(eventsMutex);
        int n = 0;
        for (const auto& e : events) {
            if (e.type == type) ++n;
        }
        return n;
    }

    /// One `get()` on its own thread, identified by `requestId`.
    std::future<GetResult> getWithId(uint64_t requestId, std::atomic<int>& entered) {
        return std::async(std::launch::async, [this, requestId, &entered] {
            GetOptions opts;
            opts.strategy = CacheStrategy::CacheFirst;
            opts.ignoreServerHeaders = true;
            opts.requestId = requestId;
            entered.fetch_add(1);
            return cache->get(kUrl, opts);
        });
    }

    /// Blocks until `n` callers are registered and the leader is parked in HTTP.
    void awaitParked(std::atomic<int>& entered, int n) {
        while (entered.load() < n || http->requestsReceived.load() < 1) {
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
        // The counter is incremented before `get()`, so give the followers time
        // to actually reach the registry and the leader gate.
        std::this_thread::sleep_for(std::chrono::milliseconds(60));
    }

    std::string cacheKey() const { return cache->resolveCacheKey(kUrl); }
};

// The case this whole change exists for.
TEST_F(CancelRefcountTest, OneCallerCancellingLeavesTheOthersTheirBytes) {
    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    auto b = getWithId(2, entered);
    auto c = getWithId(3, entered);
    awaitParked(entered, 3);

    cache->cancelDownload(cacheKey(), 1);

    // Not aborted: two callers never asked for that.
    EXPECT_EQ(http->httpCancels.load(), 0);

    http->release();
    GetResult ra = a.get();
    GetResult rb = b.get();
    GetResult rc = c.get();

    // The two who did not cancel get exactly what they asked for.
    EXPECT_TRUE(rb.error.empty()) << rb.error;
    EXPECT_FALSE(rb.uri.empty());
    EXPECT_EQ(rb.sizeBytes, 256);
    EXPECT_TRUE(rc.error.empty()) << rc.error;
    EXPECT_FALSE(rc.uri.empty());

    // And so does the one who cancelled, at this layer: the C++ `get()` is a
    // blocking call that was already sharing the leader's result. Reporting the
    // cancellation to *that* caller is the SDK handle's job, which flips to
    // cancelled locally without waiting for the core (Handle.kt:287,
    // Handle.swift:251, Handle.ts:345). The core's contract here is only that
    // the bytes are not thrown away underneath the others.
    EXPECT_TRUE(ra.error.empty()) << ra.error;

    EXPECT_EQ(http->requestsReceived.load(), 1);
    // Nothing happened to the download, so nothing is announced about it.
    EXPECT_EQ(countOf(EventType::DownloadCancelled), 0);
    EXPECT_EQ(countOf(EventType::DownloadCompleted), 1);
    EXPECT_TRUE(cache->has(kUrl));
}

TEST_F(CancelRefcountTest, TheLastCallerToCancelStopsTheDownload) {
    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    auto b = getWithId(2, entered);
    auto c = getWithId(3, entered);
    awaitParked(entered, 3);

    cache->cancelDownload(cacheKey(), 1);
    cache->cancelDownload(cacheKey(), 2);
    EXPECT_EQ(http->httpCancels.load(), 0);

    cache->cancelDownload(cacheKey(), 3);

    GetResult ra = a.get();
    GetResult rb = b.get();
    GetResult rc = c.get();

    // Nobody wanted it, so it stopped - and everyone waiting is told.
    EXPECT_EQ(http->httpCancels.load(), 1);
    EXPECT_FALSE(ra.error.empty());
    EXPECT_FALSE(rb.error.empty());
    EXPECT_FALSE(rc.error.empty());
    EXPECT_EQ(countOf(EventType::DownloadCancelled), 1);

    // The partial bytes go with it, and the key is not left claiming to hold
    // something - the defect that the discard rule fixed, which must survive
    // being routed through the refcount.
    EXPECT_FALSE(cache->has(kUrl));
}

// The guard against naive counting. A handle that cancels twice, or one whose
// `get()` has already returned, must not decrement on anyone else's behalf.
TEST_F(CancelRefcountTest, ARepeatedCancelIsNotASecondWithdrawal) {
    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    auto b = getWithId(2, entered);
    awaitParked(entered, 2);

    cache->cancelDownload(cacheKey(), 1);
    cache->cancelDownload(cacheKey(), 1);
    cache->cancelDownload(cacheKey(), 1);

    EXPECT_EQ(http->httpCancels.load(), 0);
    http->release();

    EXPECT_TRUE(b.get().error.empty());
    a.get();
    EXPECT_EQ(countOf(EventType::DownloadCancelled), 0);
    EXPECT_TRUE(cache->has(kUrl));
}

TEST_F(CancelRefcountTest, AnUnrecognisedIdCancelsNothingWhileOthersWait) {
    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    auto b = getWithId(2, entered);
    awaitParked(entered, 2);

    cache->cancelDownload(cacheKey(), 99999);

    EXPECT_EQ(http->httpCancels.load(), 0);
    http->release();

    EXPECT_TRUE(a.get().error.empty());
    EXPECT_TRUE(b.get().error.empty());
    EXPECT_TRUE(cache->has(kUrl));
}

// A failure is a property of the download, not of one caller's interest, so it
// fans out to everyone - unchanged, and the regression guard for reading the
// refcount as "make cancellation and failure symmetric".
TEST_F(CancelRefcountTest, AFailureStillReachesEveryCaller) {
    http->statusCode.store(500);

    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    auto b = getWithId(2, entered);
    auto c = getWithId(3, entered);
    awaitParked(entered, 3);
    http->release();

    EXPECT_FALSE(a.get().error.empty());
    EXPECT_FALSE(b.get().error.empty());
    EXPECT_FALSE(c.get().error.empty());
    EXPECT_EQ(countOf(EventType::DownloadFailed), 1);
}

// The imperative form keeps its old meaning: stop this download, whoever is
// waiting. `cache.cancelDownload(url)` is a statement about the transfer;
// `handle.cancel()` is a statement about one caller's interest.
TEST_F(CancelRefcountTest, TheUnconditionalCancelStillStopsEverything) {
    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    auto b = getWithId(2, entered);
    auto c = getWithId(3, entered);
    awaitParked(entered, 3);

    cache->cancelDownload(cacheKey());

    EXPECT_EQ(http->httpCancels.load(), 1);
    EXPECT_FALSE(a.get().error.empty());
    EXPECT_FALSE(b.get().error.empty());
    EXPECT_FALSE(c.get().error.empty());
    EXPECT_EQ(countOf(EventType::DownloadCancelled), 1);
    EXPECT_FALSE(cache->has(kUrl));
}

// A prefetch is a standing request for those bytes with no handle to cancel it,
// so it registers anonymously and holds the transfer up. Closing the screen that
// happened to share the download does not abandon the warm-up.
TEST_F(CancelRefcountTest, APrefetchHoldsTheDownloadUpAgainstAHandleCancel) {
    GetOptions shared;
    shared.ignoreServerHeaders = true;
    cache->prefetch(std::vector<std::string>{kUrl}, shared);

    // Wait for the prefetch to become the leader and park in HTTP.
    while (http->requestsReceived.load() < 1) {
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    awaitParked(entered, 1);

    cache->cancelDownload(cacheKey(), 1);

    // One anonymous caller left, so the transfer stands.
    EXPECT_EQ(http->httpCancels.load(), 0);
    http->release();

    a.get();
    EXPECT_EQ(countOf(EventType::DownloadCancelled), 0);
    EXPECT_TRUE(cache->has(kUrl));
}

// Once the shared fetch is over, every registration is gone, so a late cancel
// behaves like a cancel for a key nobody is fetching: unconditional, and a
// no-op in practice.
TEST_F(CancelRefcountTest, ACancelAfterTheFetchFinishedIsHarmless) {
    http->release();

    std::atomic<int> entered{0};
    auto a = getWithId(1, entered);
    ASSERT_TRUE(a.get().error.empty());

    cache->cancelDownload(cacheKey(), 1);
    EXPECT_TRUE(cache->has(kUrl));
    EXPECT_EQ(countOf(EventType::DownloadCancelled), 0);
}
