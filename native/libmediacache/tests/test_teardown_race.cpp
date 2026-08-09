// Teardown-race barriers (use-after-free hardening).
//
// Binding layers (React Native / Flutter / Capacitor on Android + iOS, and the
// C ABI) call get()/put()/prefetch() on their own worker threads or GCD queues
// while holding only a raw pointer to the cache. If the host frees the cache
// while one of those calls is still on the wire, the native call dereferences
// freed subsystems — the use-after-free that aborted the Android instrumented
// suite (SIGABRT in EventEmitter::emit on a destroyed mutex).
//
// `~MediaCache` now drains before tearing subsystems down:
//   • Barrier 1 — in-flight *synchronous* public calls (get/put/warm/...),
//   • Barrier 2 — detached `getAsync`/`prefetch` worker threads,
//   • Barrier 3 — detached adaptive prefetch warms (pre-existing).
//
// These tests pin barriers 1 and 2: with a hermetic blocking HTTP holding an
// operation open, `~MediaCache` MUST block until the operation is released,
// and MUST NOT crash. Without the barriers, the destructor would race ahead
// and free subsystems out from under the in-flight call.

#include <gtest/gtest.h>
#include <functional>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <memory>
#include <mutex>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

// Every request parks in execute() until release() is called. Lets a test hold
// a get()/prefetch() open across a concurrent cache teardown.
class BlockingHttp : public PlatformHttp {
public:
    std::atomic<int> requestsReceived{0};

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

std::unique_ptr<MediaCache> makeCache(const fs::path& dir,
                                      std::shared_ptr<PlatformHttp> http) {
    MediaCacheConfig cfg;
    cfg.basePath = dir.string();
    cfg.maxSizeBytes = 100 * 1024 * 1024;
    cfg.http = std::move(http);
    return std::make_unique<MediaCache>(cfg);
}

class TeardownRaceTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<BlockingHttp> http;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
            ("mc_teardown_race_" +
             std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())) +
             "_" + std::to_string(reinterpret_cast<uintptr_t>(this)));
        fs::create_directories(tmpDir);
        http = std::make_shared<BlockingHttp>();
        http->setBody(std::vector<uint8_t>(256, 0x42));
    }

    void TearDown() override {
        std::error_code ec;
        fs::remove_all(tmpDir, ec);
    }
};

// Barrier 1: destroying the cache while a synchronous get() is parked inside
// the HTTP layer must block until that get() returns, then complete cleanly.
TEST_F(TeardownRaceTest, DestroyWaitsForInFlightSyncGet) {
    auto cache = makeCache(tmpDir, http);

    std::atomic<bool> getReturned{false};
    std::thread getter([&] {
        GetOptions opts;
        opts.strategy = CacheStrategy::CacheFirst;
        opts.ignoreServerHeaders = true;
        cache->get("https://example.test/clip.bin", opts);
        getReturned.store(true);
    });

    // Wait until the get() is genuinely on the wire (parked in HTTP).
    while (http->requestsReceived.load() == 0) {
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    std::atomic<bool> destroyDone{false};
    std::thread destroyer([&] {
        cache.reset();  // ~MediaCache — must block in Barrier 1
        destroyDone.store(true);
    });

    // The destructor must be blocked while the get() is still in flight.
    std::this_thread::sleep_for(std::chrono::milliseconds(150));
    EXPECT_FALSE(destroyDone.load())
        << "~MediaCache returned while a get() was still in flight (UAF risk)";
    EXPECT_FALSE(getReturned.load());

    // Release the fetch: the get() completes, then the destructor drains.
    http->release();
    destroyer.join();
    getter.join();

    EXPECT_TRUE(getReturned.load());
    EXPECT_TRUE(destroyDone.load());
}

// Regression: cancelDownload() must wake a leader parked in `future.get()`.
//
// The RN Android e2e case `handle.cancel(): non-blocking, flips status` hung
// for 30s after the drain barrier landed: `DownloadManager::cancel()` erased
// the key's inFlight_ entry (dropping the leader's completion callback), so
// the worker's cancelled-completion fan-out found nothing to call and the
// leader slept in `future.get()` forever — which Barrier 1 then converted
// into an indefinite ~MediaCache hang. Pin the fix: cancel while the entry is
// still QUEUED (worker busy), and the leader must still be completed.
TEST_F(TeardownRaceTest, CancelQueuedDownloadWakesParkedLeader) {
    // Single download worker: the first get() occupies it, guaranteeing the
    // second get()'s queue entry is still queued when the cancel lands.
    MediaCacheConfig cfg;
    cfg.basePath = tmpDir.string();
    cfg.maxSizeBytes = 100 * 1024 * 1024;
    cfg.http = http;
    cfg.maxConcurrentDownloads = 1;
    auto cache = std::make_unique<MediaCache>(cfg);

    GetOptions opts;
    opts.strategy = CacheStrategy::CacheFirst;
    opts.ignoreServerHeaders = true;

    std::thread occupier([&] {
        cache->get("https://example.test/occupier.bin", opts);
    });
    while (http->requestsReceived.load() == 0) {
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    const std::string url = "https://example.test/cancelled.bin";
    std::atomic<bool> getterReturned{false};
    std::thread getter([&] {
        cache->get(url, opts);
        getterReturned.store(true);
    });

    // Let the getter enqueue its DownloadRequest and park in future.get().
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    EXPECT_FALSE(getterReturned.load());

    cache->cancelDownload(url);

    // Release the occupier: the worker finishes it, dequeues the cancelled
    // entry, and must fan the "Cancelled" completion out to the parked leader.
    http->release();

    for (int i = 0; i < 500 && !getterReturned.load(); ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    EXPECT_TRUE(getterReturned.load())
        << "cancelDownload() dropped the leader's completion callback; "
           "get() never returned (teardown would hang on Barrier 1)";

    occupier.join();
    getter.join();
    cache.reset();  // must not hang: no in-flight ops remain
}

// Barrier 2: destroying the cache while a fire-and-forget prefetch() batch is
// still running its detached getAsync worker threads must block until those
// threads drain, then complete cleanly (no use-after-free on the subsystems
// the threads reference).
TEST_F(TeardownRaceTest, DestroyWaitsForInFlightPrefetch) {
    auto cache = makeCache(tmpDir, http);

    std::vector<std::string> urls;
    for (int i = 0; i < 8; ++i) {
        urls.push_back("https://example.test/warm_" + std::to_string(i) + ".bin");
    }
    cache->prefetch(urls);  // fire-and-forget → detached getAsync threads

    // Wait until at least one prefetch fetch is parked in HTTP.
    while (http->requestsReceived.load() == 0) {
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }

    std::atomic<bool> destroyDone{false};
    std::thread destroyer([&] {
        cache.reset();  // ~MediaCache — must block in Barrier 2 (stopAsync)
        destroyDone.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(150));
    EXPECT_FALSE(destroyDone.load())
        << "~MediaCache returned while a prefetch worker was still in flight";

    http->release();
    destroyer.join();
    EXPECT_TRUE(destroyDone.load());
}

}  // namespace
