// What a whole-asset `get()` leaves behind when it does not finish.
//
// The rule these tests pin down: a whole-asset transfer either produces the
// whole asset or produces nothing. Bytes that arrive are written straight over
// the key's object (no staging on native - the status gate already keeps error
// bodies out, which is what staging buys the JS core), so a transfer that is
// cancelled or dies mid-body leaves a truncated copy that nothing can resume
// from. It is discarded, along with any row created for it.
//
// Before this, those bytes stayed and the cache-hit gate asked only "does
// coverage claim bytes" - so the key reported `fromCache = true` with an empty
// URI on every later call, forever, and never went back to the network. Three
// routes reached that state and all three are here.
//
// Ranged and streaming transfers keep their bytes on purpose: partial coverage
// is what a later session resumes from. That side of the discriminator is
// asserted in test_download_status_gate.cpp.
//
// See docs/partial-bytes-cancellation-and-coverage.md.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <thread>

namespace fs = std::filesystem;
using namespace mediacache;

class PartialDiscardTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_partial_discard_" +
                  std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::remove_all(tmpDir);
        fs::create_directories(tmpDir);
        mockHttp = std::make_shared<MockPlatformHttp>();

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 128 * 1024 * 1024;
        config.defaultStrategy = CacheStrategy::CacheFirst;
        config.http = mockHttp;
        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    void serve(const std::string& url, uint8_t fill, size_t size) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body.assign(size, fill);
        resp.headers["content-length"] = std::to_string(size);
        mockHttp->setResponse(url, resp);
    }

    /// Cut the body short after `delivered` bytes. `heal()` undoes it.
    void breakBodyAt(const std::string& url, size_t delivered) {
        mockHttp->setStreamFailure(url, delivered, "Connection reset by peer");
    }
    void heal(const std::string& url) {
        // Deliverable is min(this, body.size()), and an empty error string means
        // the transfer completes normally.
        mockHttp->setStreamFailure(url, std::numeric_limits<size_t>::max(), "");
    }

    static GetOptions noRetries() {
        RetryPolicy policy;
        policy.http.enabled = false;
        policy.transport.enabled = false;
        GetOptions opts;
        opts.retry = policy;
        return opts;
    }

    static GetOptions networkFirst() {
        GetOptions opts = noRetries();
        opts.strategy = CacheStrategy::NetworkFirst;
        opts.strategySet = true;
        return opts;
    }

    /// Every byte the key holds, or an empty vector when it holds none. The
    /// short timeout is the point: nothing here is streaming, so a range that
    /// is not already present is never going to arrive, and the 10s default
    /// would just be dead time in the negative assertions.
    std::vector<uint8_t> readAll(const std::string& url, int64_t upTo) {
        auto data = cache->readBlocking(url, 0, upTo, std::chrono::milliseconds(250));
        return data.has_value() ? *data : std::vector<uint8_t>{};
    }
};

// ── Route 1: the body dies mid-transfer ───────────────────────────────────

TEST_F(PartialDiscardTest, InterruptedDownloadLeavesNothingBehind) {
    const std::string url = "https://cdn.test/interrupted.bin";
    serve(url, 0xAB, 100);
    breakBodyAt(url, 40);

    GetResult failed = cache->get(url, noRetries());

    // The failure reaches the caller as a failure. It used to arrive as
    // `fromCache = true` with an empty URI and no error, because the coverage
    // written by the dying transfer had upserted a row for stale-if-error to
    // find.
    EXPECT_FALSE(failed.error.empty());
    EXPECT_FALSE(failed.fromCache);
    EXPECT_TRUE(failed.uri.empty());

    // And nothing is left claiming to be cached.
    EXPECT_FALSE(cache->has(url));
    EXPECT_TRUE(cache->getBufferedRanges(url).empty());
    EXPECT_EQ(cache->stats().entryCount, 0);
    EXPECT_EQ(cache->stats().totalSizeBytes, 0);
}

TEST_F(PartialDiscardTest, AnInterruptedDownloadDoesNotPoisonTheKey) {
    const std::string url = "https://cdn.test/recovers.bin";
    serve(url, 0xAB, 100);
    breakBodyAt(url, 40);

    cache->get(url, noRetries());
    ASSERT_FALSE(cache->has(url));

    // The origin recovers. The next call must go back to the network - the
    // symptom of the old behaviour was `requestCount` never moving again.
    heal(url);
    GetResult ok = cache->get(url, noRetries());

    EXPECT_TRUE(ok.error.empty());
    EXPECT_EQ(ok.sizeBytes, 100);
    EXPECT_FALSE(ok.uri.empty());
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
    EXPECT_EQ(readAll(url, 100).size(), 100u);
}

// ── Route 2: the caller cancels ───────────────────────────────────────────

TEST_F(PartialDiscardTest, CancelledDownloadLeavesNothingBehind) {
    const std::string url = "https://cdn.test/cancelled.bin";
    // Big enough that the transfer is still running when the cancel lands.
    serve(url, 0xAB, 64 * 1024 * 1024);

    GetResult result{};
    std::thread fetcher([&] { result = cache->get(url); });
    std::this_thread::sleep_for(std::chrono::milliseconds(30));
    cache->cancelDownload(url);
    fetcher.join();

    if (result.error.empty()) {
        GTEST_SKIP() << "download completed before the cancel landed";
    }

    EXPECT_FALSE(result.fromCache);
    EXPECT_FALSE(cache->has(url));
    EXPECT_TRUE(cache->getBufferedRanges(url).empty());
    EXPECT_EQ(cache->stats().totalSizeBytes, 0);

    // A cancel is not a permanent verdict on the URL.
    serve(url, 0xCD, 100);
    GetResult retry = cache->get(url);
    EXPECT_TRUE(retry.error.empty());
    EXPECT_EQ(retry.sizeBytes, 100);
}

// ── Route 3: a deliberate partial warm, then a whole-asset get ────────────

TEST_F(PartialDiscardTest, PlainGetAfterAPartialRangeWarmFetchesTheWholeAsset) {
    const std::string url = "https://cdn.test/warmed.bin";
    mockHttp->setRangeResponse(url, std::vector<uint8_t>(100, 0xAB));

    GetOptions ranged = noRetries();
    ranged.fromBytes = 0;
    ranged.toBytes = 40;
    GetResult warm = cache->get(url, ranged);
    ASSERT_TRUE(warm.error.empty());
    ASSERT_EQ(cache->getBufferedRanges(url).size(), 1u);
    ASSERT_EQ(cache->getBufferedRanges(url)[0].toBytes, 40);

    // The warm is real cached data, so `has()` still answers true - the same
    // answer the web core gives for a partially warmed key.
    EXPECT_TRUE(cache->has(url));

    // But a whole-asset get is not satisfied by 40% of one. It used to be:
    // coverage said "bytes exist", the gate said "hit", and `assembleFile`
    // refused to assemble partial coverage, so the caller got an empty URI.
    GetResult whole = cache->get(url, noRetries());
    EXPECT_TRUE(whole.error.empty());
    EXPECT_FALSE(whole.fromCache);
    EXPECT_FALSE(whole.uri.empty());
    EXPECT_EQ(whole.sizeBytes, 100);
    EXPECT_EQ(readAll(url, 100).size(), 100u);
}

// ── Refetching over an entry that was already complete ────────────────────

TEST_F(PartialDiscardTest, InterruptedRefetchDoesNotSpliceTwoVersions) {
    const std::string url = "https://cdn.test/versioned.bin";
    serve(url, 0xCC, 100);
    ASSERT_EQ(cache->get(url).sizeBytes, 100);

    // v2 replaces v1 and dies at 40. Without the reset-before-first-byte, the
    // key would hold 40 bytes of v2 followed by 60 bytes of v1, with coverage
    // and `complete` unchanged - a corrupt file served as a valid hit.
    serve(url, 0xDD, 100);
    breakBodyAt(url, 40);
    GetResult failed = cache->get(url, networkFirst());
    EXPECT_FALSE(failed.error.empty());

    auto spliced = readAll(url, 100);
    EXPECT_TRUE(spliced.empty()) << "a partial refetch must not leave readable bytes";
    EXPECT_FALSE(cache->has(url));

    // And the recovery is a clean copy of v2, not a repair of the mixture.
    heal(url);
    GetResult ok = cache->get(url, noRetries());
    ASSERT_TRUE(ok.error.empty());
    auto bytes = readAll(url, 100);
    ASSERT_EQ(bytes.size(), 100u);
    for (uint8_t b : bytes) ASSERT_EQ(b, 0xDD);
}

TEST_F(PartialDiscardTest, ShorterReplacementDoesNotLeaveTheOldTail) {
    const std::string url = "https://cdn.test/shrinks.bin";
    serve(url, 0xCC, 100);
    ASSERT_EQ(cache->get(url).sizeBytes, 100);

    // The asset shrinks. Nothing truncated the object before, so the last 50
    // bytes of v1 stayed on disk under coverage that still claimed [0,100).
    serve(url, 0xDD, 50);
    GetResult shorter = cache->get(url, networkFirst());
    ASSERT_TRUE(shorter.error.empty());
    EXPECT_EQ(shorter.sizeBytes, 50);

    auto bytes = readAll(url, 50);
    ASSERT_EQ(bytes.size(), 50u);
    for (uint8_t b : bytes) ASSERT_EQ(b, 0xDD);

    EXPECT_TRUE(readAll(url, 100).empty()) << "the old tail must be gone";
    auto ranges = cache->getBufferedRanges(url);
    ASSERT_EQ(ranges.size(), 1u);
    EXPECT_EQ(ranges[0].toBytes, 50);

    ASSERT_FALSE(shorter.uri.empty());
    std::error_code ec;
    EXPECT_EQ(fs::file_size(shorter.uri, ec), 50u);
}

// ── The bytes that must NOT be discarded ──────────────────────────────────

TEST_F(PartialDiscardTest, AFailureBeforeTheBodyKeepsTheCachedCopy) {
    const std::string url = "https://cdn.test/stale-if-error.bin";
    serve(url, 0xCC, 100);
    ASSERT_EQ(cache->get(url).sizeBytes, 100);

    // A 500 never becomes writable, so it never resets the object - which is
    // the whole reason the reset waits for the first body byte. stale-if-error
    // then has something to serve.
    HttpResponse err;
    err.statusCode = 500;
    err.error = "Internal Server Error";
    mockHttp->setResponse(url, err);

    GetResult served = cache->get(url, networkFirst());
    EXPECT_TRUE(served.error.empty());
    EXPECT_TRUE(served.fromCache);
    EXPECT_EQ(served.sizeBytes, 100);

    auto bytes = readAll(url, 100);
    ASSERT_EQ(bytes.size(), 100u);
    for (uint8_t b : bytes) ASSERT_EQ(b, 0xCC);
}

TEST_F(PartialDiscardTest, ACompletedDownloadWithNoContentLengthIsStillAHit) {
    const std::string url = "https://cdn.test/chunked.bin";
    HttpResponse resp;
    resp.statusCode = 200;
    resp.body.assign(64, 0xAB);  // no content-length header
    mockHttp->setResponse(url, resp);

    ASSERT_EQ(cache->get(url).sizeBytes, 64);

    // `totalSize` is back-filled from the bytes received, so "unknown total"
    // must not read as "incomplete" - otherwise every chunked-transfer-encoding
    // response would refetch on every call.
    GetResult second = cache->get(url);
    EXPECT_TRUE(second.fromCache);
    EXPECT_EQ(second.sizeBytes, 64);
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);
}
