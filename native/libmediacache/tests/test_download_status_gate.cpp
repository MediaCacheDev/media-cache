// Verifies the DownloadManager's status gate: a non-2xx response (e.g. a 403
// signed-URL expiry that returns an XML error body) must NOT be written into
// the cached range. Any previously cached bytes + range index stay intact, so
// a failed/expired refetch never corrupts offline-playable content.
//
// Mirrors the JS `native-download.test.ts` "403/500 on refetch leaves the
// previously cached file intact" cases on the C++ core side.

#include <gtest/gtest.h>
#include <mediacache/download_manager.h>
#include <mediacache/event_emitter.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/platform_http.h>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <future>
#include <optional>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

class DownloadStatusGateTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::unique_ptr<RangeStore> store;
    std::unique_ptr<TeeBuffer> teeBuffer;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<DownloadManager> downloads;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_gate_test_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);
        store = std::make_unique<RangeStore>(tmpDir / "data");
        teeBuffer = std::make_unique<TeeBuffer>();
        mockHttp = std::make_shared<MockPlatformHttp>();
        downloads = std::make_unique<DownloadManager>(*store, *teeBuffer, mockHttp, 2);
        downloads->start();
    }

    void TearDown() override {
        downloads->stop();
        fs::remove_all(tmpDir);
    }

    DownloadResult drive(const std::string& url, const std::string& key,
                         std::optional<RetryPolicy> retry = std::nullopt) {
        DownloadRequest req;
        req.key = key;
        req.url = url;
        req.retryOverride = std::move(retry);
        std::promise<DownloadResult> done;
        downloads->enqueue(req, nullptr,
            [&](const DownloadResult& r) { done.set_value(r); });
        auto fut = done.get_future();
        EXPECT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
        return fut.get();
    }

    /// Single attempt, no waiting — for the cases that only care about how the
    /// outcome is reported rather than how many times it was tried.
    static RetryPolicy noRetries() {
        RetryPolicy policy;
        policy.http.enabled = false;
        policy.transport.enabled = false;
        return policy;
    }

    /// A 200 whose body is cut short after `delivered` bytes.
    void seedTruncatedBody(const std::string& url, size_t total, size_t delivered) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body.assign(total, 0xAB);
        resp.headers["content-length"] = std::to_string(total);
        mockHttp->setResponse(url, resp);
        mockHttp->setStreamFailure(url, delivered, "Connection reset by peer");
    }
};

// A 403 with an error body must not overwrite the previously cached bytes.
TEST_F(DownloadStatusGateTest, Non2xxDoesNotClobberCachedRange) {
    const std::string key = "video.mp4";
    const std::string url = "https://cdn.test/video.mp4";

    // Seed a "previously cached" payload.
    std::vector<uint8_t> original(100, 0xCC);
    store->writeRange(key, 0, original.data(), original.size());

    // The origin now returns a 403 + XML error body (signature expired).
    HttpResponse resp;
    resp.statusCode = 403;
    resp.error = "Forbidden";
    const char* xml = "<Error><Code>AccessDenied</Code></Error>";
    resp.body.assign(reinterpret_cast<const uint8_t*>(xml),
                     reinterpret_cast<const uint8_t*>(xml) + std::strlen(xml));
    mockHttp->setResponse(url, resp);

    DownloadResult dr = drive(url, key);

    // The download reports failure with the 403 status...
    EXPECT_FALSE(dr.success);
    EXPECT_EQ(dr.httpStatus, 403);

    // ...and the cached bytes are untouched (no error body bled into offset 0).
    auto read = store->readRange(key, 0, static_cast<int64_t>(original.size()));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, original);
}

// Positive control: a 200 still writes its body (the gate doesn't block success).
TEST_F(DownloadStatusGateTest, SuccessfulDownloadStillWrites) {
    const std::string key = "ok.bin";
    const std::string url = "https://cdn.test/ok.bin";

    HttpResponse resp;
    resp.statusCode = 200;
    std::vector<uint8_t> body(64, 0xAB);
    resp.headers["content-length"] = std::to_string(body.size());
    resp.body = body;
    mockHttp->setResponse(url, resp);

    DownloadResult dr = drive(url, key);

    EXPECT_TRUE(dr.success);
    EXPECT_EQ(dr.httpStatus, 200);

    auto read = store->readRange(key, 0, static_cast<int64_t>(body.size()));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, body);
}

// Headers said 200, the body died at 40 of 100 bytes. The status gate let the
// bytes through — correctly, they are real — but the download did not finish,
// and a caller told otherwise acts on a file that is not all there.
TEST_F(DownloadStatusGateTest, BodyFailureUnder2xxReportsFailure) {
    const std::string key = "partial.bin";
    const std::string url = "https://cdn.test/partial.bin";
    seedTruncatedBody(url, 100, 40);

    DownloadResult dr = drive(url, key, noRetries());

    EXPECT_FALSE(dr.success);
    EXPECT_TRUE(dr.bodyFailed);
    EXPECT_EQ(dr.errorMessage, "Connection reset by peer");
    // The status the server actually sent is preserved — callers keying on
    // 304 / 403 must not see this as something else.
    EXPECT_EQ(dr.httpStatus, 200);
    // And the bytes that did land are still reported, so "how far did it get"
    // survives into the failure.
    EXPECT_EQ(dr.bytesDownloaded, 40);
}

// What the DownloadManager itself does with the bytes of a failed transfer:
// it leaves them in the store, and coverage records exactly what landed.
//
// For a *ranged* transfer that is the final answer — the next request gap-fills
// around them. For a whole-asset transfer like this one it is not: nothing
// resumes from these bytes (a whole-asset request always restarts at offset 0),
// so the strategy engine discards them and the row with them, one layer up. See
// test_partial_discard.cpp, which drives the same failure through `get()`.
TEST_F(DownloadStatusGateTest, BodyFailureLeavesTheLandedBytesForTheCallerToJudge) {
    const std::string key = "resumable.bin";
    const std::string url = "https://cdn.test/resumable.bin";
    seedTruncatedBody(url, 100, 40);

    DownloadResult dr = drive(url, key, noRetries());
    ASSERT_FALSE(dr.success);

    auto landed = store->readRange(key, 0, 40);
    ASSERT_TRUE(landed.has_value());
    EXPECT_EQ(landed->size(), 40u);
    // Nothing pretends the tail is there.
    EXPECT_FALSE(store->readRange(key, 0, 100).has_value());
}

// The other side of that discriminator. A ranged transfer's partial bytes are
// the feature — a cancelled or dropped stream is what a later session resumes
// from — so its coverage is persisted even though the attempt failed.
TEST_F(DownloadStatusGateTest, RangedBodyFailurePersistsItsCoverage) {
    const std::string key = "ranged.bin";
    const std::string url = "https://cdn.test/ranged.bin";
    seedTruncatedBody(url, 100, 40);

    DownloadRequest req;
    req.key = key;
    req.url = url;
    req.rangeStart = 0;
    req.rangeEnd = 100;
    req.retryOverride = noRetries();
    std::promise<DownloadResult> done;
    downloads->enqueue(req, nullptr, [&](const DownloadResult& r) { done.set_value(r); });
    auto fut = done.get_future();
    ASSERT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
    ASSERT_FALSE(fut.get().success);

    EXPECT_EQ(store->getCachedBytes(key), 40);
    // Persisted, not just in memory: a restart has to find the warmed head.
    RangeStore reopened(tmpDir / "data");
    reopened.loadIndex(key);
    EXPECT_EQ(reopened.getCachedBytes(key), 40);
}

// A whole-asset transfer replaces the key's contents rather than adding to
// them, so it drops what was there before writing its first byte. Without that,
// a replacement shorter than the cached copy leaves the old tail behind —
// readable, and covered by a range map that only ever grows.
TEST_F(DownloadStatusGateTest, WholeAssetDownloadResetsTheObjectBeforeWriting) {
    const std::string key = "replaced.bin";
    const std::string url = "https://cdn.test/replaced.bin";

    std::vector<uint8_t> v1(100, 0xCC);
    store->writeRange(key, 0, v1.data(), v1.size());
    ASSERT_EQ(store->getCachedBytes(key), 100);

    HttpResponse v2;
    v2.statusCode = 200;
    v2.body.assign(50, 0xDD);
    v2.headers["content-length"] = "50";
    mockHttp->setResponse(url, v2);

    DownloadResult dr = drive(url, key);
    ASSERT_TRUE(dr.success);

    EXPECT_EQ(store->getCachedBytes(key), 50);
    EXPECT_FALSE(store->readRange(key, 0, 100).has_value());
    auto bytes = store->readRange(key, 0, 50);
    ASSERT_TRUE(bytes.has_value());
    EXPECT_EQ(*bytes, std::vector<uint8_t>(50, 0xDD));
}

// A dropped socket is a transport fault wearing a 2xx. Routing it by status
// would ask "is 200 retryable?", answer no, and give up after one attempt.
TEST_F(DownloadStatusGateTest, BodyFailureRetriesInTheTransportLane) {
    const std::string key = "retried.bin";
    const std::string url = "https://cdn.test/retried.bin";
    seedTruncatedBody(url, 100, 40);

    RetryPolicy policy;
    policy.http.enabled = false;
    policy.transport.maxRetries = 2;
    policy.transport.waitForReconnect = false;
    policy.transport.backoffDelayMs = 10;
    policy.transport.backoffJitter = 0.0;

    DownloadResult dr = drive(url, key, policy);

    EXPECT_FALSE(dr.success);
    EXPECT_TRUE(dr.bodyFailed);
    EXPECT_EQ(mockHttp->getRequestCount(url), 3);  // initial + 2 transport retries
}

// A 2xx that completes cleanly must stay a success — the new condition keys on
// the error string, and an empty one means nothing went wrong.
TEST_F(DownloadStatusGateTest, CleanBodyIsStillASuccess) {
    const std::string key = "whole.bin";
    const std::string url = "https://cdn.test/whole.bin";

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body.assign(100, 0xAB);
    resp.headers["content-length"] = "100";
    mockHttp->setResponse(url, resp);

    DownloadResult dr = drive(url, key, noRetries());

    EXPECT_TRUE(dr.success);
    EXPECT_FALSE(dr.bodyFailed);
    EXPECT_EQ(dr.bytesDownloaded, 100);
}
