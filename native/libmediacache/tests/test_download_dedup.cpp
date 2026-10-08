#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/download_manager.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>
#include <chrono>
#include <atomic>
#include <mutex>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

class DownloadDedupTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> manager;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_dedup_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        manager = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 4);
        manager->start();
    }

    void TearDown() override {
        manager->stop();
        fs::remove_all(tmpDir);
    }

    void setMockResponse(const std::string& url, const std::vector<uint8_t>& body,
                         int statusCode = 200) {
        HttpResponse resp;
        resp.statusCode = statusCode;
        resp.body = body;
        mockHttp->setResponse(url, resp);
    }
};

TEST_F(DownloadDedupTest, DuplicateEnqueue_SingleNetworkRequest) {
    std::string url = "https://example.com/dedup.mp4";
    std::string cacheKey = "dedup-key";
    setMockResponse(url, {1, 2, 3, 4, 5});

    std::atomic<int> completionCount{0};

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;

    auto onComplete = [&](const DownloadResult& r) {
        EXPECT_TRUE(r.success);
        completionCount.fetch_add(1);
    };

    // Enqueue the same key 3 times
    manager->enqueue(req, nullptr, onComplete);
    manager->enqueue(req, nullptr, onComplete);
    manager->enqueue(req, nullptr, onComplete);

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    // All 3 subscribers should receive completion
    EXPECT_EQ(completionCount.load(), 3);
    // But only 1 actual network request
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(DownloadDedupTest, DuplicateEnqueue_ProgressFansOut) {
    std::string url = "https://example.com/progress.mp4";
    std::string cacheKey = "progress-key";
    setMockResponse(url, {10, 20, 30, 40, 50});

    std::atomic<int> progressCountA{0};
    std::atomic<int> progressCountB{0};
    std::atomic<int> completionCount{0};

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;

    manager->enqueue(req,
        [&](const DownloadProgress&) { progressCountA.fetch_add(1); },
        [&](const DownloadResult& r) { EXPECT_TRUE(r.success); completionCount.fetch_add(1); });

    manager->enqueue(req,
        [&](const DownloadProgress&) { progressCountB.fetch_add(1); },
        [&](const DownloadResult& r) { EXPECT_TRUE(r.success); completionCount.fetch_add(1); });

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    EXPECT_EQ(completionCount.load(), 2);
    // Both subscribers should have received the same progress events
    EXPECT_EQ(progressCountA.load(), progressCountB.load());
    EXPECT_GE(progressCountA.load(), 1);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}

TEST_F(DownloadDedupTest, DifferentKeys_NoDedupe) {
    std::string url1 = "https://example.com/a.mp4";
    std::string url2 = "https://example.com/b.mp4";
    setMockResponse(url1, {1, 2, 3});
    setMockResponse(url2, {4, 5, 6});

    std::atomic<int> completionCount{0};

    DownloadRequest req1;
    req1.cacheKey = "key-a";
    req1.url = url1;

    DownloadRequest req2;
    req2.cacheKey = "key-b";
    req2.url = url2;

    manager->enqueue(req1, nullptr,
        [&](const DownloadResult& r) { EXPECT_TRUE(r.success); completionCount.fetch_add(1); });
    manager->enqueue(req2, nullptr,
        [&](const DownloadResult& r) { EXPECT_TRUE(r.success); completionCount.fetch_add(1); });

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    EXPECT_EQ(completionCount.load(), 2);
    EXPECT_EQ(mockHttp->getRequestCount(url1), 1);
    EXPECT_EQ(mockHttp->getRequestCount(url2), 1);
}

// Cancellation is keyed, not refcounted: `cancel(key)` bumps the key's cancel
// epoch unconditionally, so one subscriber's cancel ends the shared download for
// all of them. Whatever the outcome, every registered completion callback still has
// to fire exactly once - that fan-out through `inFlight_` is what wakes a leader
// parked in `future.get()`, and orphaning those callbacks is what once turned a
// `handle.cancel()` into an indefinite teardown hang (`download_manager.cpp:817`).
TEST_F(DownloadDedupTest, CancelReachesEverySubscriberExactlyOnce) {
    std::string url = "https://example.com/partial_cancel.mp4";
    std::string cacheKey = "cancel-key";
    setMockResponse(url, {1, 2, 3, 4, 5, 6, 7, 8});

    std::atomic<int> completionCount{0};

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;

    manager->enqueue(req, nullptr,
        [&](const DownloadResult&) { completionCount.fetch_add(1); });
    manager->enqueue(req, nullptr,
        [&](const DownloadResult&) { completionCount.fetch_add(1); });

    // The second cancel is a no-op, not a second decrement - there is no count
    // to decrement.
    manager->cancel(cacheKey);
    manager->cancel(cacheKey);

    std::this_thread::sleep_for(std::chrono::milliseconds(500));

    EXPECT_EQ(completionCount.load(), 2);
}

// The same rule seen on the wire rather than in the callbacks: a transfer big
// enough to still be streaming when the cancel lands stops for both
// subscribers, and both are told why.
TEST_F(DownloadDedupTest, OneSubscribersCancelStopsTheDownloadForAll) {
    std::string url = "https://example.com/full_cancel.mp4";
    std::string cacheKey = "full-cancel-key";
    setMockResponse(url, std::vector<uint8_t>(32 * 1024 * 1024, 0xAB));

    std::mutex resultsMutex;
    std::vector<DownloadResult> results;
    auto record = [&](const DownloadResult& r) {
        std::lock_guard<std::mutex> lock(resultsMutex);
        results.push_back(r);
    };

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;

    manager->enqueue(req, nullptr, record);
    manager->enqueue(req, nullptr, record);

    std::this_thread::sleep_for(std::chrono::milliseconds(30));
    manager->cancel(cacheKey);

    std::this_thread::sleep_for(std::chrono::milliseconds(1000));

    std::lock_guard<std::mutex> lock(resultsMutex);
    ASSERT_EQ(results.size(), 2u);
    if (results[0].success) {
        GTEST_SKIP() << "download completed before the cancel landed";
    }
    for (const auto& r : results) {
        EXPECT_FALSE(r.success);
        EXPECT_EQ(r.errorMessage, "Cancelled");
    }
}

TEST_F(DownloadDedupTest, SequentialSameKey_SecondIsNewRequest) {
    std::string url = "https://example.com/sequential.mp4";
    std::string cacheKey = "seq-key";
    setMockResponse(url, {1, 2, 3});

    std::atomic<int> completionCount{0};

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;

    // First request
    manager->enqueue(req, nullptr,
        [&](const DownloadResult&) { completionCount.fetch_add(1); });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    EXPECT_EQ(completionCount.load(), 1);

    // After completion, same key should create a new download (not deduped)
    manager->enqueue(req, nullptr,
        [&](const DownloadResult&) { completionCount.fetch_add(1); });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    EXPECT_EQ(completionCount.load(), 2);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}
