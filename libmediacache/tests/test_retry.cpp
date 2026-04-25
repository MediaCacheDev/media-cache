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

namespace {
// Helper: make a deterministic policy (no jitter) for backoff maths.
RetryPolicy deterministicPolicy() {
    RetryPolicy p;
    p.backoffJitter = 0.0;
    p.maxBackoffDelayMs = 0;  // disable clamp so curve tests are pure
    return p;
}
}  // namespace

// --- RetryPolicy unit tests ---

TEST(RetryPolicy, ComputeBackoffFixed) {
    RetryPolicy policy = deterministicPolicy();
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 500;

    EXPECT_EQ(computeBackoffDelay(0, policy), 500);
    EXPECT_EQ(computeBackoffDelay(1, policy), 500);
    EXPECT_EQ(computeBackoffDelay(5, policy), 500);
}

TEST(RetryPolicy, ComputeBackoffExponential) {
    RetryPolicy policy = deterministicPolicy();
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 1000;

    EXPECT_EQ(computeBackoffDelay(0, policy), 1000);
    EXPECT_EQ(computeBackoffDelay(1, policy), 2000);
    EXPECT_EQ(computeBackoffDelay(2, policy), 4000);
    EXPECT_EQ(computeBackoffDelay(3, policy), 8000);
}

TEST(RetryPolicy, ComputeBackoffLinear) {
    RetryPolicy policy = deterministicPolicy();
    policy.backoff = BackoffStrategy::Linear;
    policy.backoffDelayMs = 200;

    EXPECT_EQ(computeBackoffDelay(0, policy), 200);
    EXPECT_EQ(computeBackoffDelay(1, policy), 400);
    EXPECT_EQ(computeBackoffDelay(2, policy), 600);
}

TEST(RetryPolicy, PerStatusCodeBackoffOverride) {
    RetryPolicy policy = deterministicPolicy();
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 1000;
    policy.perStatusCode[429] = {true, 5000, -1};

    EXPECT_EQ(computeBackoffDelay(0, policy, 429), 5000);
    EXPECT_EQ(computeBackoffDelay(0, policy, 500), 1000);
}

TEST(RetryPolicy, MaxBackoffDelayClampsCurve) {
    RetryPolicy policy;
    policy.backoffJitter = 0.0;
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 1000;
    policy.maxBackoffDelayMs = 5000;

    // 2^0=1000, 2^1=2000, 2^2=4000, 2^3=8000 → clamped to 5000
    EXPECT_EQ(computeBackoffDelay(0, policy), 1000);
    EXPECT_EQ(computeBackoffDelay(2, policy), 4000);
    EXPECT_EQ(computeBackoffDelay(3, policy), 5000);
    EXPECT_EQ(computeBackoffDelay(10, policy), 5000);
}

TEST(RetryPolicy, JitterStaysWithinBounds) {
    RetryPolicy policy;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 1000;
    policy.maxBackoffDelayMs = 0;  // no clamp
    policy.backoffJitter = 0.2;

    for (int i = 0; i < 200; i++) {
        auto d = computeBackoffDelay(0, policy);
        EXPECT_GE(d, 800);
        EXPECT_LE(d, 1200);
    }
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

TEST(RetryPolicy, Defaults_NoHttpRetriesButReconnectEnabled) {
    RetryPolicy policy;
    EXPECT_TRUE(policy.enabled);
    EXPECT_EQ(policy.maxRetries, 0);
    EXPECT_TRUE(policy.retryOnReconnect);
    EXPECT_EQ(policy.reconnectWaitMs, -1);
    // Bounded transport-lane retries by default — 3 attempts is enough to
    // ride out flaky DNS / TCP resets without spinning unbounded loops.
    EXPECT_EQ(policy.maxReconnectRetries, 3);
    EXPECT_DOUBLE_EQ(policy.backoffJitter, 0.2);
    EXPECT_EQ(policy.maxBackoffDelayMs, 60000);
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
    auto result = obs.waitForOnline(100);
    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Online);
}

TEST(ConnectivityObserver, WaitForOnline_Timeout) {
    ConnectivityObserver obs;
    obs.setOnline(false);

    auto start = std::chrono::steady_clock::now();
    auto result = obs.waitForOnline(100);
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
    auto result = obs.waitForOnline(5000);
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Online);
    EXPECT_LE(elapsed, 500);

    waker.join();
}

TEST(ConnectivityObserver, WaitForOnline_Aborted) {
    ConnectivityObserver obs;
    obs.setOnline(false);

    std::atomic<bool> shouldAbort{false};

    std::thread aborter([&]() {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        shouldAbort.store(true);
        obs.wakeWaiters();
    });

    auto start = std::chrono::steady_clock::now();
    auto result = obs.waitForOnline(5000, [&] { return shouldAbort.load(); });
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Aborted);
    EXPECT_LE(elapsed, 500);

    aborter.join();
}

TEST(ConnectivityObserver, WaitForOnline_Unbounded) {
    ConnectivityObserver obs;
    obs.setOnline(false);

    std::thread waker([&obs]() {
        std::this_thread::sleep_for(std::chrono::milliseconds(80));
        obs.setOnline(true);
    });

    // -1 = unbounded
    auto result = obs.waitForOnline(-1);
    EXPECT_EQ(result, ConnectivityObserver::WaitResult::Online);
    waker.join();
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

TEST_F(DownloadRetryTest, DefaultHttpLane_NoRetriesOn500) {
    // New default: maxRetries=0, so HTTP errors never retry by default even
    // when policy is enabled.
    RetryPolicy policy;  // all defaults

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/default.mp4", failResp);

    std::atomic<bool> completed{false};

    DownloadRequest req;
    req.key = "default-key";
    req.url = "https://example.com/default.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();

    EXPECT_TRUE(completed.load());
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/default.mp4"), 1);
}

TEST_F(DownloadRetryTest, RetryEnabled_RetriesOnServerError) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 2;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 50;
    policy.backoffJitter = 0.0;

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
    policy.backoffJitter = 0.0;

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

TEST_F(DownloadRetryTest, ExponentialBackoff_DelayIncreases) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 2;
    policy.backoff = BackoffStrategy::Exponential;
    policy.backoffDelayMs = 100;
    policy.backoffJitter = 0.0;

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

    std::this_thread::sleep_for(std::chrono::milliseconds(1000));
    manager->stop();

    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    EXPECT_TRUE(completed.load());
    EXPECT_GE(elapsed, 250);
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/backoff.mp4"), 3);
}

// --- New tests: request-level override, cancellation, events ---

TEST_F(DownloadRetryTest, PerRequestRetryOverride_WinsOverCacheDefault) {
    // Cache policy: no retries.
    RetryPolicy cachePolicy;
    cachePolicy.enabled = true;
    cachePolicy.maxRetries = 0;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, cachePolicy);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/override.mp4", failResp);

    // Per-request override: retry twice with short backoff.
    RetryPolicy itemPolicy;
    itemPolicy.enabled = true;
    itemPolicy.maxRetries = 2;
    itemPolicy.backoff = BackoffStrategy::Fixed;
    itemPolicy.backoffDelayMs = 20;
    itemPolicy.backoffJitter = 0.0;

    DownloadRequest req;
    req.key = "override-key";
    req.url = "https://example.com/override.mp4";
    req.retryOverride = itemPolicy;

    std::atomic<bool> completed{false};
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    manager->stop();

    EXPECT_TRUE(completed.load());
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/override.mp4"), 3);
}

TEST_F(DownloadRetryTest, CancelDuringBackoff_StopsFurtherAttempts) {
    // Cancel drops the only subscriber, so no completion callback fires by
    // design. We verify the interrupt by checking that the worker wakes up
    // from the long backoff sleep before it would otherwise elapse — a
    // second unrelated request on the same worker pool completes quickly.
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 5;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 10000;  // long sleep
    policy.backoffJitter = 0.0;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, /*workers*/ 1, policy);
    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/cancel-backoff.mp4", failResp);

    HttpResponse okResp;
    okResp.statusCode = 200;
    okResp.body = {0xAA};
    mockHttp->setResponse("https://example.com/followup.mp4", okResp);

    DownloadRequest first;
    first.key = "cancel-key";
    first.url = "https://example.com/cancel-backoff.mp4";
    manager->enqueue(first, nullptr, nullptr);

    // Let first attempt fail and enter backoff.
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    manager->cancel("cancel-key");

    // Enqueue a followup on the same (single) worker. If the worker is still
    // asleep in the 10s backoff, this second request stalls.
    std::atomic<bool> followupDone{false};
    DownloadRequest followup;
    followup.key = "followup-key";
    followup.url = "https://example.com/followup.mp4";
    auto start = std::chrono::steady_clock::now();
    manager->enqueue(followup, nullptr, [&](const DownloadResult&) {
        followupDone.store(true);
    });

    for (int i = 0; i < 100 && !followupDone.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - start).count();

    manager->stop();

    EXPECT_TRUE(followupDone.load());
    EXPECT_LT(elapsed, 2000);
    // The cancelled request should NOT have been retried.
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/cancel-backoff.mp4"), 1);
}

TEST_F(DownloadRetryTest, RetryEvents_EmitScheduledAndExhausted) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 2;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 20;
    policy.backoffJitter = 0.0;

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy);

    std::mutex eventMtx;
    std::vector<RetryEvent> events;
    manager->setRetryEventCallback([&](const RetryEvent& ev) {
        std::lock_guard<std::mutex> lk(eventMtx);
        events.push_back(ev);
    });

    manager->start();

    HttpResponse failResp;
    failResp.statusCode = 500;
    mockHttp->setResponse("https://example.com/events.mp4", failResp);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "events-key";
    req.url = "https://example.com/events.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    manager->stop();

    std::lock_guard<std::mutex> lk(eventMtx);
    EXPECT_TRUE(completed.load());
    // Expect 2 Scheduled events (one per retry) + 1 Exhausted.
    int scheduled = 0, exhausted = 0;
    for (const auto& ev : events) {
        if (ev.kind == RetryEventKind::Scheduled) scheduled++;
        if (ev.kind == RetryEventKind::Exhausted) exhausted++;
        EXPECT_EQ(ev.lane, "http");
    }
    EXPECT_EQ(scheduled, 2);
    EXPECT_EQ(exhausted, 1);
}

TEST_F(DownloadRetryTest, TransportLane_ReconnectWaitsAndResumes) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 0;  // no HTTP retries
    policy.retryOnReconnect = true;
    policy.reconnectWaitMs = -1;  // unbounded
    policy.maxReconnectRetries = 2;
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 10;
    policy.backoffJitter = 0.0;

    ConnectivityObserver connectivity;
    connectivity.setOnline(false);

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, &connectivity);

    std::mutex eventMtx;
    std::vector<RetryEvent> events;
    manager->setRetryEventCallback([&](const RetryEvent& ev) {
        std::lock_guard<std::mutex> lk(eventMtx);
        events.push_back(ev);
    });
    manager->start();

    // First call produces a transport-level failure (no HTTP status), then
    // after reconnect succeed.
    HttpResponse transportFail;
    transportFail.statusCode = 0;  // transport failure
    transportFail.error = "network unreachable";
    mockHttp->setResponse("https://example.com/reconnect.mp4", transportFail);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "reconnect-key";
    req.url = "https://example.com/reconnect.mp4";

    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    // Give the manager a beat to enter the reconnect wait.
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    // Swap in a success response, then flip online.
    HttpResponse ok;
    ok.statusCode = 200;
    ok.body = {0x1, 0x2};
    mockHttp->setResponse("https://example.com/reconnect.mp4", ok);
    connectivity.setOnline(true);

    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    manager->stop();

    EXPECT_TRUE(completed.load());
    std::lock_guard<std::mutex> lk(eventMtx);
    bool sawWaiting = false, sawResumed = false;
    for (const auto& ev : events) {
        if (ev.kind == RetryEventKind::ReconnectWaiting) sawWaiting = true;
        if (ev.kind == RetryEventKind::ReconnectResumed) sawResumed = true;
    }
    EXPECT_TRUE(sawWaiting);
    EXPECT_TRUE(sawResumed);
}

TEST_F(DownloadRetryTest, TransportLane_ReconnectTimeout) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.retryOnReconnect = true;
    policy.reconnectWaitMs = 150;  // short timeout
    policy.maxReconnectRetries = 2;
    policy.backoffJitter = 0.0;

    ConnectivityObserver connectivity;
    connectivity.setOnline(false);

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, &connectivity);

    std::mutex eventMtx;
    std::vector<RetryEvent> events;
    manager->setRetryEventCallback([&](const RetryEvent& ev) {
        std::lock_guard<std::mutex> lk(eventMtx);
        events.push_back(ev);
    });
    manager->start();

    HttpResponse transportFail;
    transportFail.statusCode = 0;
    transportFail.error = "no network";
    mockHttp->setResponse("https://example.com/timeout.mp4", transportFail);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "timeout-key";
    req.url = "https://example.com/timeout.mp4";
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    manager->stop();

    EXPECT_TRUE(completed.load());
    std::lock_guard<std::mutex> lk(eventMtx);
    bool sawTimeout = false;
    for (const auto& ev : events) {
        if (ev.kind == RetryEventKind::ReconnectTimeout) sawTimeout = true;
    }
    EXPECT_TRUE(sawTimeout);
}

// `retryOnReconnect: false` skips the wait-for-online step but still retries
// with backoff, bounded by `maxReconnectRetries`. Mirrors the JS contract in
// `retry.test.ts`: "skips wait-for-online when retryOnReconnect is disabled
// but still does bounded backoff retries". To disable transport retries
// entirely, callers set `maxReconnectRetries: 0` (or `enabled: false`).
TEST_F(DownloadRetryTest, TransportLane_RetryOnReconnectFalseSkipsOnlineWait) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 0;
    policy.retryOnReconnect = false;   // explicit opt-out of online-wait
    policy.maxReconnectRetries = 2;    // 2 backoff retries
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 10;
    policy.backoffJitter = 0.0;

    // Even with the device reporting offline, retryOnReconnect=false must
    // skip waitForOnline() and proceed straight to the backoff sleep.
    ConnectivityObserver connectivity;
    connectivity.setOnline(false);

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, &connectivity);

    std::mutex eventMtx;
    std::vector<RetryEvent> events;
    manager->setRetryEventCallback([&](const RetryEvent& ev) {
        std::lock_guard<std::mutex> lk(eventMtx);
        events.push_back(ev);
    });
    manager->start();

    HttpResponse transportFail;
    transportFail.statusCode = 0;
    transportFail.error = "ECONNREFUSED";
    mockHttp->setResponse("https://example.com/no-online-wait.mp4", transportFail);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "no-online-wait-key";
    req.url = "https://example.com/no-online-wait.mp4";
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();

    EXPECT_TRUE(completed.load());
    // Initial + 2 backoff retries = 3 total HTTP attempts.
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/no-online-wait.mp4"), 3);

    std::lock_guard<std::mutex> lk(eventMtx);
    int exhaustedTransport = 0;
    int scheduledTransport = 0;
    int reconnectEvents = 0;
    for (const auto& ev : events) {
        if (ev.lane == "transport") {
            if (ev.kind == RetryEventKind::Exhausted) exhaustedTransport++;
            if (ev.kind == RetryEventKind::Scheduled) scheduledTransport++;
            if (ev.kind == RetryEventKind::ReconnectWaiting ||
                ev.kind == RetryEventKind::ReconnectResumed ||
                ev.kind == RetryEventKind::ReconnectTimeout) reconnectEvents++;
        }
    }
    EXPECT_EQ(exhaustedTransport, 1);
    EXPECT_EQ(scheduledTransport, 2) << "two backoff retries should be scheduled";
    EXPECT_EQ(reconnectEvents, 0)
        << "no reconnect lifecycle events when retryOnReconnect is false";
}

// `maxReconnectRetries: 0` is the explicit "no transport retries" knob —
// equivalent to JS `retry.test.ts` "fails fast when maxReconnectRetries is 0".
TEST_F(DownloadRetryTest, TransportLane_MaxReconnectRetriesZeroFailsFast) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 0;
    policy.retryOnReconnect = true;    // even with online-wait opted in,
    policy.maxReconnectRetries = 0;    // 0 means no transport retries at all
    policy.backoffJitter = 0.0;

    ConnectivityObserver connectivity;
    connectivity.setOnline(true);

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, &connectivity);

    std::mutex eventMtx;
    std::vector<RetryEvent> events;
    manager->setRetryEventCallback([&](const RetryEvent& ev) {
        std::lock_guard<std::mutex> lk(eventMtx);
        events.push_back(ev);
    });
    manager->start();

    HttpResponse transportFail;
    transportFail.statusCode = 0;
    transportFail.error = "ECONNREFUSED";
    mockHttp->setResponse("https://example.com/no-retry.mp4", transportFail);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "no-retry-key";
    req.url = "https://example.com/no-retry.mp4";
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(150));
    manager->stop();

    EXPECT_TRUE(completed.load()) << "maxReconnectRetries:0 must not block";
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/no-retry.mp4"), 1)
        << "exactly one attempt — no retries";

    std::lock_guard<std::mutex> lk(eventMtx);
    int exhaustedTransport = 0, scheduledTransport = 0, reconnectEvents = 0;
    for (const auto& ev : events) {
        if (ev.lane != "transport") continue;
        if (ev.kind == RetryEventKind::Exhausted) exhaustedTransport++;
        if (ev.kind == RetryEventKind::Scheduled) scheduledTransport++;
        if (ev.kind == RetryEventKind::ReconnectWaiting ||
            ev.kind == RetryEventKind::ReconnectResumed ||
            ev.kind == RetryEventKind::ReconnectTimeout) reconnectEvents++;
    }
    EXPECT_EQ(exhaustedTransport, 1);
    EXPECT_EQ(scheduledTransport, 0);
    EXPECT_EQ(reconnectEvents, 0);
}

// Fallback path: `retryOnReconnect: true` but no ConnectivityObserver wired.
// Without an observer to wait on, the engine reduces to plain bounded
// backoff. Same external behaviour as `retryOnReconnect: false`.
TEST_F(DownloadRetryTest, TransportLane_NoObserverFallsBackToBoundedBackoff) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 0;
    policy.retryOnReconnect = true;
    policy.maxReconnectRetries = 2;    // explicit cap required for fallback
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 10;
    policy.backoffJitter = 0.0;

    // No connectivity observer passed.
    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, /*observer=*/nullptr);

    manager->start();

    HttpResponse transportFail;
    transportFail.statusCode = 0;
    transportFail.error = "no dns";
    mockHttp->setResponse("https://example.com/no-obs.mp4", transportFail);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "no-obs-key";
    req.url = "https://example.com/no-obs.mp4";
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();

    EXPECT_TRUE(completed.load());
    // 1 initial + 2 retries = 3 attempts total, then exhausted.
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/no-obs.mp4"), 3);
}

// Regression: with observer + `retryOnReconnect: true` + `maxReconnectRetries: -1`
// default the engine stays parked in `waitForOnline()` indefinitely — it must
// not silently degrade into a tight no-op loop that burns CPU.
TEST_F(DownloadRetryTest, TransportLane_UnboundedReconnectParksIndefinitely) {
    RetryPolicy policy;
    policy.enabled = true;
    policy.maxRetries = 0;
    policy.retryOnReconnect = true;
    policy.reconnectWaitMs = -1;
    policy.maxReconnectRetries = -1;   // unbounded reconnect attempts
    // Tight backoff so the post-reconnect retry actually fires inside the
    // 300ms test window — semantics, not delay calibration, are what we
    // care about here.
    policy.backoff = BackoffStrategy::Fixed;
    policy.backoffDelayMs = 10;
    policy.backoffJitter = 0.0;

    ConnectivityObserver connectivity;
    connectivity.setOnline(false);

    auto manager = std::make_unique<DownloadManager>(
        *store, *teeBuffer, mockHttp, 2, policy, &connectivity);
    manager->start();

    HttpResponse transportFail;
    transportFail.statusCode = 0;
    transportFail.error = "offline";
    mockHttp->setResponse("https://example.com/parked.mp4", transportFail);

    std::atomic<bool> completed{false};
    DownloadRequest req;
    req.key = "parked-key";
    req.url = "https://example.com/parked.mp4";
    manager->enqueue(req, nullptr, [&](const DownloadResult&) {
        completed.store(true);
    });

    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    EXPECT_FALSE(completed.load()) << "must still be waiting for reconnect";
    EXPECT_EQ(mockHttp->getRequestCount("https://example.com/parked.mp4"), 1)
        << "should have made exactly one fetch attempt and be parked";

    // Flip online — the engine should wake, retry, and (still failing) fail.
    HttpResponse ok;
    ok.statusCode = 200;
    ok.body = {0x1};
    mockHttp->setResponse("https://example.com/parked.mp4", ok);
    connectivity.setOnline(true);

    std::this_thread::sleep_for(std::chrono::milliseconds(300));
    manager->stop();
    EXPECT_TRUE(completed.load());
}
