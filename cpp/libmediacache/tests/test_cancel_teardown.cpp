// What a cancel has to reach.
//
// `cancel(key)` is how a player teardown, a `handle.cancel()` and a session
// abort all stop their bytes. The transfers it has to stop are not one per key:
// a streaming session keeps several ranges of the same asset moving at once,
// and AVFoundation alone will open a probe and a body request side by side.
//
// The cancel state used to be one bool per key, erased by whichever worker read
// it first. Two things followed from that, and both were live defects:
//
//   1. Of two transfers sharing a key, one saw the cancel and the other did not.
//   2. The one that did not saw its socket die under it - because we cancelled
//      it - read that as a transport failure, and *retried* it a backoff later.
//      The retry outran the session that started it: a video torn down after two
//      seconds went on to pull the whole file, minutes after the player was gone.
//
// (2) is what made an unrelated e2e case fail: V5.1 asserts that a bounded
// prefetch settles, and the resurrected download from the previous test was
// still requesting the same asset while it measured.
//
// The fix is a per-key cancel counter stamped onto each queue entry: a cancel
// bumps it, every transfer queued before the bump sees itself behind it, and
// nothing consumes the state. These tests pin both halves - the reach, and the
// refusal to retry what we ourselves killed.

#include <gtest/gtest.h>
#include <functional>
#include <cstdint>
#include <mediacache/download_manager.h>
#include <mediacache/platform_http.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <filesystem>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

/// A transfer that hands over one chunk and then holds the connection open
/// until the test releases it or `cancel()` kills it.
///
/// The cancelled ending is modelled the way the platforms actually report it:
/// the headers already arrived (so the status is a 206) and the abort surfaces
/// as an error on an otherwise-good response - `NSURLErrorCancelled` through
/// URLSession, a closed socket through OkHttp. Notably there is *no* chunk
/// after the cancel, which is the case the core used to miss.
class ParkingStreamHttp : public PlatformHttp {
public:
    std::atomic<int> streamRequests{0};

    HttpResponse execute(const HttpRequest& request) override {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body.assign(1024, 0xAB);
        resp.headers["content-length"] = std::to_string(resp.body.size());
        (void)request;
        return resp;
    }

    void executeStreaming(const HttpRequest& request,
                          std::function<void(const uint8_t*, size_t)> onChunk,
                          std::function<void(const HttpResponse&)> onComplete,
                          HeadersCallback onHeaders = nullptr) override {
        streamRequests.fetch_add(1);
        // The task exists from here, so a cancel from here on is one that
        // reaches it - snapshotting at the park below would miss a cancel that
        // arrives while the response is still being set up, which is exactly
        // when a teardown tends to fire.
        uint64_t startedAt;
        {
            std::lock_guard<std::mutex> lk(mu_);
            startedAt = cancelSeq_;
            auto range = request.headers.find("Range");
            rangesSeen_.push_back(range != request.headers.end() ? range->second : "");
        }
        arrived_.notify_all();

        std::unordered_map<std::string, std::string> headers{
            {"content-range", "bytes 0-1023/1048576"},
            {"content-length", "1024"}};
        if (onHeaders) onHeaders(206, headers);

        std::vector<uint8_t> chunk(64, 0xCD);
        if (onChunk) onChunk(chunk.data(), chunk.size());

        // Only a cancel that arrives *after* this transfer started can kill it,
        // the way a real client's `-cancel` reaches the tasks that exist when it
        // is called. Latching a single bool would make every later request fail
        // on arrival.
        bool killed = false;
        {
            std::unique_lock<std::mutex> lk(mu_);
            cv_.wait(lk, [this, startedAt] { return released_ || cancelSeq_ > startedAt; });
            killed = cancelSeq_ > startedAt;
        }

        HttpResponse resp;
        resp.statusCode = 206;
        resp.headers = headers;
        if (killed) resp.error = "cancelled";
        if (onComplete) onComplete(resp);
    }

    void cancel(const std::string& /*url*/) override {
        {
            std::lock_guard<std::mutex> lk(mu_);
            cancelSeq_++;
        }
        cv_.notify_all();
    }

    void release() {
        {
            std::lock_guard<std::mutex> lk(mu_);
            released_ = true;
        }
        cv_.notify_all();
    }

    /// Blocks until `n` transfers have reached the parking spot.
    bool waitForRequests(int n, int timeoutMs = 2000) {
        std::unique_lock<std::mutex> lk(mu_);
        return arrived_.wait_for(lk, std::chrono::milliseconds(timeoutMs),
                                 [this, n] { return streamRequests.load() >= n; });
    }

    std::vector<std::string> rangesSeen() {
        std::lock_guard<std::mutex> lk(mu_);
        return rangesSeen_;
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    std::condition_variable arrived_;
    bool released_ = false;
    uint64_t cancelSeq_ = 0;
    std::vector<std::string> rangesSeen_;
};

}  // namespace

class CancelTeardownTest : public ::testing::Test {
protected:
    static constexpr const char* kUrl = "https://example.test/video.mp4";
    static constexpr const char* kKey = "video-key";

    fs::path tmpDir;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> tee;
    std::shared_ptr<ParkingStreamHttp> http;
    std::unique_ptr<DownloadManager> manager;

    std::mutex resultsMutex;
    std::vector<DownloadResult> results;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_cancel_teardown_" +
                  std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);

        store = std::make_unique<RangeStore>(tmpDir / "data");
        tee = std::make_unique<TeeBuffer>();
        http = std::make_shared<ParkingStreamHttp>();
    }

    void TearDown() override {
        http->release();
        if (manager) manager->stop();
        manager.reset();
        fs::remove_all(tmpDir);
    }

    /// A short, jitter-free backoff so a retry - the thing these tests are
    /// watching for - would show up well inside their wait rather than after it.
    void startManager(int workers) {
        RetryPolicy policy;
        policy.transport.enabled = true;
        policy.transport.maxRetries = 3;
        policy.transport.waitForReconnect = false;
        policy.transport.backoff = BackoffStrategy::Fixed;
        policy.transport.backoffDelayMs = 50;
        policy.transport.backoffJitter = 0.0;
        manager = std::make_unique<DownloadManager>(*store, *tee, http, workers, policy);
        manager->start();
    }

    void enqueueRange(int64_t start, int64_t end) {
        DownloadRequest req;
        req.cacheKey = kKey;
        req.url = kUrl;
        req.fromBytes = start;
        req.toBytes = end;
        manager->enqueue(req, nullptr, [this](const DownloadResult& r) {
            std::lock_guard<std::mutex> lk(resultsMutex);
            results.push_back(r);
        });
    }

    std::vector<DownloadResult> snapshot() {
        std::lock_guard<std::mutex> lk(resultsMutex);
        return results;
    }

    bool waitForResults(size_t n, int timeoutMs = 3000) {
        const auto deadline = std::chrono::steady_clock::now() +
                              std::chrono::milliseconds(timeoutMs);
        while (std::chrono::steady_clock::now() < deadline) {
            if (snapshot().size() >= n) return true;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        return false;
    }
};

// The regression. Two ranges of one asset are streaming - the ordinary shape of
// a video session - and the session is torn down. Both must stop, and neither
// may come back: the count of transfers the server saw stays where it was.
TEST_F(CancelTeardownTest, CancelStopsEveryTransferSharingTheKey) {
    startManager(/*workers*/ 4);

    enqueueRange(0, 262144);
    enqueueRange(262144, 524288);
    ASSERT_TRUE(http->waitForRequests(2)) << "both ranges should be streaming";

    manager->cancel(kKey);

    ASSERT_TRUE(waitForResults(2)) << "both transfers must report an outcome";
    for (const auto& r : snapshot()) {
        EXPECT_FALSE(r.success);
        EXPECT_EQ(r.errorMessage, "Cancelled");
    }

    // Well past the 50 ms backoff a retry would have waited.
    std::this_thread::sleep_for(std::chrono::milliseconds(400));
    EXPECT_EQ(http->streamRequests.load(), 2)
        << "a cancelled transfer must not be retried: " << [this] {
               std::string s;
               for (const auto& r : http->rangesSeen()) s += "[" + r + "]";
               return s;
           }();
}

// The half that made the leak long-lived. One transfer, cancelled by us: the
// platform reports that as a plain transport error, and the retry lane used to
// take it at face value and re-issue the request - to nobody.
TEST_F(CancelTeardownTest, OurOwnCancelIsNotATransportFailureToRetry) {
    startManager(/*workers*/ 2);

    enqueueRange(0, 1048576);
    ASSERT_TRUE(http->waitForRequests(1));

    manager->cancel(kKey);

    ASSERT_TRUE(waitForResults(1));
    EXPECT_EQ(snapshot()[0].errorMessage, "Cancelled");

    std::this_thread::sleep_for(std::chrono::milliseconds(400));
    EXPECT_EQ(http->streamRequests.load(), 1);
}

// Work still in the queue when the cancel lands is just as cancelled as work on
// the wire - it never reaches the network at all. With one worker the second
// range is queued behind the first, which is where a consumed flag used to let
// it slip through.
TEST_F(CancelTeardownTest, QueuedWorkIsCancelledTooNotJustTheTransferInFlight) {
    startManager(/*workers*/ 1);

    enqueueRange(0, 262144);
    ASSERT_TRUE(http->waitForRequests(1));
    enqueueRange(262144, 524288);

    manager->cancel(kKey);

    ASSERT_TRUE(waitForResults(2));
    for (const auto& r : snapshot()) {
        EXPECT_EQ(r.errorMessage, "Cancelled");
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(400));
    EXPECT_EQ(http->streamRequests.load(), 1) << "the queued range never went out";
}

// The other direction, and the reason the cancel state is a counter rather than
// a sticky flag: a cancel speaks about the transfers alive when it is called.
// A player that re-mounts on the same key a moment later - V1.11's second pass,
// every seek back into a released session - must download normally.
TEST_F(CancelTeardownTest, WorkQueuedAfterACancelStillRuns) {
    startManager(/*workers*/ 4);

    enqueueRange(0, 262144);
    ASSERT_TRUE(http->waitForRequests(1));
    manager->cancel(kKey);
    ASSERT_TRUE(waitForResults(1));

    enqueueRange(262144, 524288);
    ASSERT_TRUE(http->waitForRequests(2)) << "the new session's range must go out";
    http->release();

    ASSERT_TRUE(waitForResults(2));
    EXPECT_TRUE(snapshot()[1].success) << "error: " << snapshot()[1].errorMessage;
}
