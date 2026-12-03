// Verifies the DownloadManager's status gate: a non-2xx response (e.g. a 403
// signed-URL expiry that returns an XML error body) must NOT be written into
// the cached range. Any previously cached bytes + range index stay intact, so
// a failed/expired refetch never corrupts offline-playable content.
//
// Mirrors the JS `native-download.test.ts` "403/500 on refetch leaves the
// previously cached file intact" cases on the C++ core side.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/download_manager.h>
#include <mediacache/event_emitter.h>
#include <mediacache/logging.h>
#include <mediacache/range_store.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/platform_http.h>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <future>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

struct Record {
    int level = 0;
    std::string event;
    std::vector<std::pair<std::string, std::string>> fields;

    std::string field(const std::string& key) const {
        for (const auto& f : fields) {
            if (f.first == key) return f.second;
        }
        return {};
    }
};

/// Captures records off a `LogTarget` so a test can assert what the core said,
/// not just what it returned.
class Recorder {
public:
    static void callback(int level, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<Recorder*>(userData);
        Record r;
        r.level = level;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            std::string value;
            switch (f.type) {
                case MC_FIELD_STR: value = f.s != nullptr ? f.s : ""; break;
                case MC_FIELD_I64: value = std::to_string(f.i); break;
                case MC_FIELD_F64: value = std::to_string(f.d); break;
                case MC_FIELD_BOOL: value = f.i != 0 ? "true" : "false"; break;
                default: break;
            }
            r.fields.emplace_back(f.key != nullptr ? f.key : "", value);
        }
        std::lock_guard<std::mutex> lock(self->mutex_);
        self->records_.push_back(std::move(r));
    }

    bool find(const std::string& event, Record* out = nullptr) const {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& r : records_) {
            if (r.event == event) {
                if (out != nullptr) *out = r;
                return true;
            }
        }
        return false;
    }

private:
    mutable std::mutex mutex_;
    std::vector<Record> records_;
};

}  // namespace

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

    DownloadResult drive(const std::string& url, const std::string& cacheKey,
                         std::optional<RetryPolicy> retry = std::nullopt) {
        DownloadRequest req;
        req.cacheKey = cacheKey;
        req.url = url;
        req.retryOverride = std::move(retry);
        std::promise<DownloadResult> done;
        downloads->enqueue(req, nullptr,
            [&](const DownloadResult& r) { done.set_value(r); });
        auto fut = done.get_future();
        EXPECT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
        return fut.get();
    }

    /// Single attempt, no waiting - for the cases that only care about how the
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

// Whoever hears a download's outcome may read the queue state at once (the RN
// store refreshes stats() on the completion event), and nothing follows the
// last completion to correct a read that still counted it as active.
TEST_F(DownloadStatusGateTest, OutcomeIsDeliveredAfterTheDownloadStopsCountingAsActive) {
    HttpResponse ok;
    ok.statusCode = 200;
    ok.body.assign(16, 0x11);
    mockHttp->setResponse("https://cdn.test/ok.bin", ok);
    HttpResponse forbidden;
    forbidden.statusCode = 403;
    forbidden.error = "Forbidden";
    mockHttp->setResponse("https://cdn.test/forbidden.bin", forbidden);

    for (const auto& [url, cacheKey] : {std::pair<std::string, std::string>{"https://cdn.test/ok.bin", "ok.bin"},
                                        {"https://cdn.test/forbidden.bin", "forbidden.bin"}}) {
        DownloadRequest req;
        req.cacheKey = cacheKey;
        req.url = url;
        req.retryOverride = noRetries();
        std::promise<int> activeWhenDelivered;
        downloads->enqueue(req, nullptr, [&](const DownloadResult&) {
            activeWhenDelivered.set_value(downloads->getQueueState().active);
        });
        auto fut = activeWhenDelivered.get_future();
        ASSERT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
        EXPECT_EQ(fut.get(), 0) << cacheKey;
    }
}

// A 403 with an error body must not overwrite the previously cached bytes.
TEST_F(DownloadStatusGateTest, Non2xxDoesNotClobberCachedRange) {
    const std::string cacheKey = "video.mp4";
    const std::string url = "https://cdn.test/video.mp4";

    // Seed a "previously cached" payload.
    std::vector<uint8_t> original(100, 0xCC);
    store->writeRange(cacheKey, 0, original.data(), original.size());

    // The origin now returns a 403 + XML error body (signature expired).
    HttpResponse resp;
    resp.statusCode = 403;
    resp.error = "Forbidden";
    const char* xml = "<Error><Code>AccessDenied</Code></Error>";
    resp.body.assign(reinterpret_cast<const uint8_t*>(xml),
                     reinterpret_cast<const uint8_t*>(xml) + std::strlen(xml));
    mockHttp->setResponse(url, resp);

    DownloadResult dr = drive(url, cacheKey);

    // The download reports failure with the 403 status...
    EXPECT_FALSE(dr.success);
    EXPECT_EQ(dr.httpStatus, 403);

    // ...and the cached bytes are untouched (no error body bled into offset 0).
    auto read = store->readRange(cacheKey, 0, static_cast<int64_t>(original.size()));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, original);
}

// Positive control: a 200 still writes its body (the gate doesn't block success).
TEST_F(DownloadStatusGateTest, SuccessfulDownloadStillWrites) {
    const std::string cacheKey = "ok.bin";
    const std::string url = "https://cdn.test/ok.bin";

    HttpResponse resp;
    resp.statusCode = 200;
    std::vector<uint8_t> body(64, 0xAB);
    resp.headers["content-length"] = std::to_string(body.size());
    resp.body = body;
    mockHttp->setResponse(url, resp);

    DownloadResult dr = drive(url, cacheKey);

    EXPECT_TRUE(dr.success);
    EXPECT_EQ(dr.httpStatus, 200);

    auto read = store->readRange(cacheKey, 0, static_cast<int64_t>(body.size()));
    ASSERT_TRUE(read.has_value());
    EXPECT_EQ(*read, body);
}

// Headers said 200, the body died at 40 of 100 bytes. The status gate let the
// bytes through - correctly, they are real - but the download did not finish,
// and a caller told otherwise acts on a file that is not all there.
TEST_F(DownloadStatusGateTest, BodyFailureUnder2xxReportsFailure) {
    const std::string cacheKey = "partial.bin";
    const std::string url = "https://cdn.test/partial.bin";
    seedTruncatedBody(url, 100, 40);

    DownloadResult dr = drive(url, cacheKey, noRetries());

    EXPECT_FALSE(dr.success);
    EXPECT_TRUE(dr.bodyFailed);
    EXPECT_EQ(dr.errorMessage, "Connection reset by peer");
    // The status the server actually sent is preserved - callers keying on
    // 304 / 403 must not see this as something else.
    EXPECT_EQ(dr.httpStatus, 200);
    // And the bytes that did land are still reported, so "how far did it get"
    // survives into the failure.
    EXPECT_EQ(dr.bytesDownloaded, 40);
}

// What the DownloadManager itself does with the bytes of a failed transfer:
// it leaves them in the store, and coverage records exactly what landed.
//
// For a *ranged* transfer that is the final answer - the next request gap-fills
// around them. For a whole-asset transfer like this one it is not: nothing
// resumes from these bytes (a whole-asset request always restarts at offset 0),
// so the strategy engine discards them and the row with them, one layer up. See
// test_partial_discard.cpp, which drives the same failure through `get()`.
TEST_F(DownloadStatusGateTest, BodyFailureLeavesTheLandedBytesForTheCallerToJudge) {
    const std::string cacheKey = "resumable.bin";
    const std::string url = "https://cdn.test/resumable.bin";
    seedTruncatedBody(url, 100, 40);

    DownloadResult dr = drive(url, cacheKey, noRetries());
    ASSERT_FALSE(dr.success);

    auto landed = store->readRange(cacheKey, 0, 40);
    ASSERT_TRUE(landed.has_value());
    EXPECT_EQ(landed->size(), 40u);
    // Nothing pretends the tail is there.
    EXPECT_FALSE(store->readRange(cacheKey, 0, 100).has_value());
}

// The other side of that discriminator. A ranged transfer's partial bytes are
// the feature - a cancelled or dropped stream is what a later session resumes
// from - so its coverage is persisted even though the attempt failed.
TEST_F(DownloadStatusGateTest, RangedBodyFailurePersistsItsCoverage) {
    const std::string cacheKey = "ranged.bin";
    const std::string url = "https://cdn.test/ranged.bin";
    seedTruncatedBody(url, 100, 40);

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;
    req.fromBytes = 0;
    req.toBytes = 100;
    req.retryOverride = noRetries();
    std::promise<DownloadResult> done;
    downloads->enqueue(req, nullptr, [&](const DownloadResult& r) { done.set_value(r); });
    auto fut = done.get_future();
    ASSERT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
    ASSERT_FALSE(fut.get().success);

    EXPECT_EQ(store->getCachedBytes(cacheKey), 40);
    // Persisted, not just in memory: a restart has to find the warmed head.
    RangeStore reopened(tmpDir / "data");
    reopened.loadIndex(cacheKey);
    EXPECT_EQ(reopened.getCachedBytes(cacheKey), 40);
}

// A whole-asset transfer replaces the key's contents rather than adding to
// them, so it drops what was there before writing its first byte. Without that,
// a replacement shorter than the cached copy leaves the old tail behind -
// readable, and covered by a range map that only ever grows.
TEST_F(DownloadStatusGateTest, WholeAssetDownloadResetsTheObjectBeforeWriting) {
    const std::string cacheKey = "replaced.bin";
    const std::string url = "https://cdn.test/replaced.bin";

    std::vector<uint8_t> v1(100, 0xCC);
    store->writeRange(cacheKey, 0, v1.data(), v1.size());
    ASSERT_EQ(store->getCachedBytes(cacheKey), 100);

    HttpResponse v2;
    v2.statusCode = 200;
    v2.body.assign(50, 0xDD);
    v2.headers["content-length"] = "50";
    mockHttp->setResponse(url, v2);

    DownloadResult dr = drive(url, cacheKey);
    ASSERT_TRUE(dr.success);

    EXPECT_EQ(store->getCachedBytes(cacheKey), 50);
    EXPECT_FALSE(store->readRange(cacheKey, 0, 100).has_value());
    auto bytes = store->readRange(cacheKey, 0, 50);
    ASSERT_TRUE(bytes.has_value());
    EXPECT_EQ(*bytes, std::vector<uint8_t>(50, 0xDD));
}

// A dropped socket is a transport fault wearing a 2xx. Routing it by status
// would ask "is 200 retryable?", answer no, and give up after one attempt.
TEST_F(DownloadStatusGateTest, BodyFailureRetriesInTheTransportLane) {
    const std::string cacheKey = "retried.bin";
    const std::string url = "https://cdn.test/retried.bin";
    seedTruncatedBody(url, 100, 40);

    RetryPolicy policy;
    policy.http.enabled = false;
    policy.transport.maxRetries = 2;
    policy.transport.waitForReconnect = false;
    policy.transport.backoffDelayMs = 10;
    policy.transport.backoffJitter = 0.0;

    DownloadResult dr = drive(url, cacheKey, policy);

    EXPECT_FALSE(dr.success);
    EXPECT_TRUE(dr.bodyFailed);
    EXPECT_EQ(mockHttp->getRequestCount(url), 3);  // initial + 2 transport retries
}

// ── Callbacks may not throw into the HTTP layer ─────────────────────────────
//
// The chunk, complete and headers callbacks are invoked by the platform HTTP
// implementation from inside a C frame (libcurl's write callback) or a delegate
// thread. An exception unwinding out of one of those is undefined behaviour,
// and the callbacks reach the store, the tee and app-supplied callbacks - none
// of which this code gets to assume are noexcept. So the throw is contained and
// the attempt is failed instead.

// The per-request progress callback belongs to the app, runs inside the chunk
// callback, and is the easiest way in for a throw that a real deployment would
// get from a storage adapter.
TEST_F(DownloadStatusGateTest, AThrowingChunkCallbackFailsTheAttemptInsteadOfUnwinding) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    downloads->setLog(log::Logger(std::shared_ptr<log::LogTarget>(
        &target, [](log::LogTarget*) {})));

    const std::string cacheKey = "throwing.bin";
    const std::string url = "https://cdn.test/throwing.bin";

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body.assign(100, 0xAB);
    resp.headers["content-length"] = "100";
    mockHttp->setResponse(url, resp);

    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;
    req.retryOverride = noRetries();
    std::promise<DownloadResult> done;
    downloads->enqueue(
        req,
        [](const DownloadProgress&) { throw std::runtime_error("listener exploded"); },
        [&](const DownloadResult& r) { done.set_value(r); });
    auto fut = done.get_future();

    // The process is still here, and the completion callback still fired: a
    // throw that escaped would have taken both.
    ASSERT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
    DownloadResult dr = fut.get();

    // Not reported as a finished download. Something in the chunk path did not
    // complete, and a caller told otherwise acts on a file that may have a hole.
    EXPECT_FALSE(dr.success);
    EXPECT_NE(dr.errorMessage.find("chunk-callback"), std::string::npos);
    EXPECT_NE(dr.errorMessage.find("listener exploded"), std::string::npos);
    // Not the transport lane: a callback that throws will throw again next time.
    EXPECT_FALSE(dr.bodyFailed);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);

    Record threw;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_DOWNLOAD_CALLBACK_THREW, &threw));
    EXPECT_EQ(threw.level, MC_LOG_ERROR);
    EXPECT_EQ(threw.field("reason"), "chunk-callback");
    EXPECT_EQ(threw.field("error"), "listener exploded");
    EXPECT_EQ(threw.field("cacheKey"), cacheKey);
}

// The headers callback has its own way out to app code - the total-size
// notification - and its own wrapper.
TEST_F(DownloadStatusGateTest, AThrowingHeadersCallbackIsContainedToo) {
    const std::string cacheKey = "throwing-headers.bin";
    const std::string url = "https://cdn.test/throwing-headers.bin";

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body.assign(100, 0xAB);
    resp.headers["content-length"] = "100";
    mockHttp->setResponse(url, resp);

    downloads->setTotalSizeCallback(
        [](const std::string&, int64_t) { throw std::runtime_error("size handler exploded"); });

    DownloadResult dr = drive(url, cacheKey, noRetries());

    EXPECT_FALSE(dr.success);
    EXPECT_NE(dr.errorMessage.find("headers-callback"), std::string::npos);
}

// A 2xx that completes cleanly must stay a success - the new condition keys on
// the error string, and an empty one means nothing went wrong.
TEST_F(DownloadStatusGateTest, CleanBodyIsStillASuccess) {
    const std::string cacheKey = "whole.bin";
    const std::string url = "https://cdn.test/whole.bin";

    HttpResponse resp;
    resp.statusCode = 200;
    resp.body.assign(100, 0xAB);
    resp.headers["content-length"] = "100";
    mockHttp->setResponse(url, resp);

    DownloadResult dr = drive(url, cacheKey, noRetries());

    EXPECT_TRUE(dr.success);
    EXPECT_FALSE(dr.bodyFailed);
    EXPECT_EQ(dr.bytesDownloaded, 100);
}
