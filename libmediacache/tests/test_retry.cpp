#include <gtest/gtest.h>
#include <mediacache/retry_policy.h>
#include <mediacache/connectivity_observer.h>
#include <mediacache/download_manager.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>
#include <chrono>
#include <atomic>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

// --- RetryPolicy unit tests ---

TEST(RetryPolicy, ComputeBackoffFixed) {
    RetryPolicy policy;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 500;

    EXPECT_EQ(computeBackoffDelay(0, policy), 500);
    EXPECT_EQ(computeBackoffDelay(1, policy), 500);
    EXPECT_EQ(computeBackoffDelay(5, policy), 500);
}

TEST(RetryPolicy, ComputeBackoffExponential) {
    RetryPolicy policy;
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 1000;

    EXPECT_EQ(computeBackoffDelay(0, policy), 1000);
    EXPECT_EQ(computeBackoffDelay(1, policy), 2000);
    EXPECT_EQ(computeBackoffDelay(2, policy), 4000);
    EXPECT_EQ(computeBackoffDelay(3, policy), 8000);
}

TEST(RetryPolicy, ComputeBackoffLinear) {
    RetryPolicy policy;
    policy.backoff = BackoffStrategy::Linear;
    policy.backoffDelayMs = 200;

    EXPECT_EQ(computeBackoffDelay(0, policy), 200);
    EXPECT_EQ(computeBackoffDelay(1, policy), 400);
    EXPECT_EQ(computeBackoffDelay(2, policy), 600);
}

TEST(RetryPolicy, PerStatusCodeBackoffOverride) {
    RetryPolicy policy;
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 1000;
    policy.perStatusCode[429] = {true, 5000, -1};

    EXPECT_EQ(computeBackoffDelay(0, policy, 429), 5000);
    EXPECT_EQ(computeBackoffDelay(0, policy, 500), 1000);
}

TEST(RetryPolicy, IsRetryableStatus_ServerErrors) {
    RetryPolicy policy;
    EXPECT_TRUE(isRetryableStatus(500, policy));
    EXPECT_TRUE(isRetryableStatus(502, policy));
    EXPECT_TRUE(isRetryableStatus(503, policy));
    EXPECT_TRUE(isRetryableStatus(408, policy));
    EXPECT_TRUE(isRetryableStatus(429, policy));
}

TEST(RetryPolicy, IsRetryableStatus_ClientErrors) {
    RetryPolicy policy;
    EXPECT_FALSE(isRetryableStatus(400, policy));
    EXPECT_FALSE(isRetryableStatus(401, policy));
    EXPECT_FALSE(isRetryableStatus(403, policy));
    EXPECT_FALSE(isRetryableStatus(404, policy));
}

TEST(RetryPolicy, IsRetryableStatus_PerStatusOverride) {
    RetryPolicy policy;
    policy.perStatusCode[403] = {true, 0, -1};
    policy.perStatusCode[500] = {false, 0, -1};

    EXPECT_TRUE(isRetryableStatus(403, policy));
    EXPECT_FALSE(isRetryableStatus(500, policy));
}

TEST(RetryPolicy, MaxRetriesForStatus) {
    RetryPolicy policy;
    policy.maxRetries = 3;
    policy.perStatusCode[429] = {true, 5000, 5};

    EXPECT_EQ(maxRetriesForStatus(429, policy), 5);
    EXPECT_EQ(maxRetriesForStatus(500, policy), 3);
}

// --- ConnectivityObserver tests ---

TEST(ConnectivityObserver, DefaultIsOnline) {
    ConnectivityObserver obs;
    EXPECT_TRUE(obs.isOnline());
}

TEST(ConnectivityObserver, SetOfflineThenOnline) {
    ConnectivityObserver obs;
    obs.setOnline(false);
    EXPECT_FALSE(obs.isOnline());
    obs.setOnline(true);
    EXPECT_TRUE(obs.isOnline());
}

TEST(ConnectivityObserver, WaitForOnline_AlreadyOnline) {
    ConnectivityObserver obs;
    auto result = obs.waitForOnline(std::chrono::milliseconds(100));
    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Online);
}

TEST(ConnectivityObserver, WaitForOnline_Timeout) {
    ConnectivityObserver obs;
    obs.setOnline(false);

    auto start = std::chrono::steady_clock::now();
    auto result = obs.waitForOnline(std::chrono::milliseconds(100));
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Timeout);
    EXPECT_GE(elapsed, 90);
}

TEST(ConnectivityObserver, WaitForOnline_ReconnectWakes) {
    ConnectivityObserver obs;
    obs.setOnline(false);

    std::thread waker([&obs]() {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        obs.setOnline(true);
    });

    auto start = std::chrono::steady_clock::now();
    auto result = obs.waitForOnline(std::chrono::milliseconds(5000));
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Online);
    EXPECT_LE(elapsed, 500);

    waker.join();
}

TEST(ConnectivityObserver, WaitForOnline_Aborted) {
    ConnectivityObserver obs;
    obs.setOnline(false);

    std::atomic<bool> keepRunning{true};

    std::thread aborter([&keepRunning]() {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        keepRunning.store(false);
    });

    auto start = std::chrono::steady_clock::now();
    auto result = obs.waitForOnline(std::chrono::milliseconds(5000), &keepRunning);
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Aborted);
    EXPECT_LE(elapsed, 500);

    aborter.join();
}

// --- DownloadManager retry integration tests ---

class DownloadRetryTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_retry_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
    }

    void TearDown() override {
        fs::remove_all(tmpDir);
    }
};

TEST_F(DownloadRetryTest, NoRetry_FailsImmediately) {
    RetryPolicy policy;
    policy.enabled = false;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/fail.mp4", failResp);

    std::atomic<bool> completed{false};
    bool wasSuccess = false;

    DownloadRequest req;
    req.key = "fail-key";
    req.url = "https://example.com/fail.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult& r) {
        wasSuccess = r.success;
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();

    EXPECT_TRUE(completed.load());
    EXPECT_FALSE(wasSuccess);
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/fail.mp4"), 1);
}

TEST_F(DownloadRetryTest, RetryEnabled_RetriesOnServerError) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 2;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 50;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/retry.mp4", failResp);

    std::atomic<bool> completed{false};

    DownloadRequest req;
    req.key = "retry-key";
    req.url = "https://example.com/retry.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    manager->stop();

    EXPECT_TRUE(completed.load());
    // 1 initial + 2 retries = 3 total
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/retry.mp4"), 3);
}

TEST_F(DownloadRetryTest, RetryEnabled_NoRetryOn404) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 3;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 50;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);
    manager->start();

    HttpResponse notFoundResp;
    notFoundResp.statusCode = 404;
    mockHttp->setResponse("https://example.com/notfound.mp4", notFoundResp);

    std::atomic<bool> completed{false};
    int httpStatus = 0;

    DownloadRequest req;
    req.key = "notfound-key";
    req.url = "https://example.com/notfound.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult& r) {
        httpStatus = r.httpStatus;
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();

    EXPECT_TRUE(completed.load());
    EXPECT_EQ(httpStatus, 404);
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/notfound.mp4"), 1);
}

TEST_F(DownloadRetryTest, RetryEnabled_SucceedsOnFirstTry) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 3;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 50;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);
    manager->start();

    HttpResponse okResp;
    okResp.statusCode = 200;
    okResp.body = {1, 2, 3};
    mockHttp->setResponse("https://example.com/ok.mp4", okResp);

    std::atomic<bool> completed{false};
    bool wasSuccess = false;

    DownloadRequest req;
    req.key = "ok-key";
    req.url = "https://example.com/ok.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult& r) {
        wasSuccess = r.success;
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();

    EXPECT_TRUE(completed.load());
    EXPECT_TRUE(wasSuccess);
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/ok.mp4"), 1);
}

TEST_F(DownloadRetryTest, RetryWithConnectivity_WaitsForReconnect) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 2;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 10;
    policy.retryOnReconnect = true;

    ConnectivityObserver connectivity;
    connectivity.setOnline(false);

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, &connectivity);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/reconnect.mp4", failResp);

    std::atomic<bool> completed{false};

    DownloadRequest req;
    req.key = "reconnect-key";
    req.url = "https://example.com/reconnect.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    // First attempt runs immediately (connectivity not checked on attempt 0).
    // After failure, retry loop checks connectivity — it's offline, so it waits.
    std::this_thread::sleep_for(std::chrono::milliseconds(300));

    // Come back online — retry should now proceed
    connectivity.setOnline(true);

    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    manager->stop();

    EXPECT_TRUE(completed.load());
    EXPECT_GE(mockHttp->getRequestCount("https://example.com/reconnect.mp4"), 2);
}

TEST_F(DownloadRetryTest, ExponentialBackoff_DelayIncreases) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 2;
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 100;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 503;
    mockHttp->setResponse("https://example.com/backoff.mp4", failResp);

    std::atomic<bool> completed{false};

    DownloadRequest req;
    req.key = "backoff-key";
    req.url = "https://example.com/backoff.mp4";

    auto start = std::chrono::steady_clock::now();
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    // 100ms + 200ms backoff delays + request time = should take >250ms
    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    manager->stop();

    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_TRUE(completed.load());
    EXPECT_GE(elapsed, 250);
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/backoff.mp4"), 3);
}
