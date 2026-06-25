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

    DownloadResult drive(const std::string& url, const std::string& key) {
        DownloadRequest req;
        req.key = key;
        req.url = url;
        std::promise<DownloadResult> done;
        downloads->enqueue(req, nullptr,
            [&](const DownloadResult& r) { done.set_value(r); });
        auto fut = done.get_future();
        EXPECT_EQ(fut.wait_for(std::chrono::seconds(5)), std::future_status::ready);
        return fut.get();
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
