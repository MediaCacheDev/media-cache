// A network-only streaming session must write nothing and read nothing from the
// cache, yet the players read by key through BlockingReader. So its bytes live
// in a SessionBuffer: in memory, bounded to a window around the read position,
// and the only thing the reader consults for that key while it lives.

#include <gtest/gtest.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <mediacache/session_buffer.h>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iterator>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;
using namespace std::chrono_literals;

namespace {

constexpr int64_t kKiB = 1024;
constexpr int64_t kMiB = 1024 * kKiB;
const char* kUrl = "https://ex.com/reel.mp4";

std::vector<uint8_t> patterned(int64_t size, uint8_t salt = 0) {
    std::vector<uint8_t> bytes(static_cast<size_t>(size));
    for (size_t i = 0; i < bytes.size(); ++i) {
        bytes[i] = static_cast<uint8_t>((i * 7 + i / 4096 + salt) % 251);
    }
    return bytes;
}

std::vector<uint8_t> slice(const std::vector<uint8_t>& bytes, int64_t from, int64_t to) {
    return {bytes.begin() + from, bytes.begin() + to};
}

bool waitUntil(const std::function<bool()>& done, std::chrono::milliseconds timeout = 5000ms) {
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (std::chrono::steady_clock::now() < deadline) {
        if (done()) return true;
        std::this_thread::sleep_for(5ms);
    }
    return done();
}

fs::path freshDir(const char* name) {
    auto dir = fs::temp_directory_path() /
               (std::string(name) +
                std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
    fs::remove_all(dir);
    fs::create_directories(dir);
    return dir;
}

/** No file under `dir` holds any of `body`'s bytes. */
void expectNowhereOnDisk(const fs::path& dir, const std::vector<uint8_t>& body) {
    const auto needle = slice(body, 0, 4 * kKiB);
    for (const auto& e : fs::recursive_directory_iterator(dir)) {
        if (!e.is_regular_file()) continue;
        std::ifstream f(e.path(), std::ios::binary);
        std::vector<uint8_t> contents((std::istreambuf_iterator<char>(f)),
                                      std::istreambuf_iterator<char>());
        EXPECT_EQ(std::search(contents.begin(), contents.end(), needle.begin(), needle.end()),
                  contents.end())
            << "streamed bytes written to " << e.path();
    }
}

// ── SessionBuffer on its own ───────────────────────────────────────────────

class SessionBufferTest : public ::testing::Test {
protected:
    static constexpr int64_t kCapacity = 1 * kMiB;  // window 512 KiB, pieces 256 KiB
    static constexpr int64_t kFileSize = 4 * kMiB;

    fs::path tmpDir = freshDir("mc_session_buffer_");
    std::vector<uint8_t> body = patterned(kFileSize);
    std::shared_ptr<MockPlatformHttp> http = std::make_shared<MockPlatformHttp>();
    RangeStore store{tmpDir / "data"};
    TeeBuffer tee;
    EventEmitter events;
    DownloadManager downloads{store, tee, http, 2};
    std::shared_ptr<SessionBuffer> buffer;

    void SetUp() override {
        http->setRangeResponse(kUrl, body);
        downloads.start();
        buffer = std::make_shared<SessionBuffer>(kUrl, SessionBuffer::Source{kUrl}, kCapacity,
                                                 downloads, events);
    }
    void TearDown() override {
        downloads.stop();
        buffer.reset();
        fs::remove_all(tmpDir);
    }

    int64_t heldEnd() const {
        auto held = buffer->heldRanges();
        return held.empty() ? 0 : held.back().toBytes;
    }
};

TEST_F(SessionBufferTest, FetchesOnlyAWindowAheadOfTheReadPosition) {
    buffer->want(0, kFileSize);
    ASSERT_TRUE(waitUntil([&] { return buffer->contains(0, kCapacity / 2); }));
    std::this_thread::sleep_for(200ms);

    EXPECT_EQ(heldEnd(), kCapacity / 2) << "fetched past the window";
    EXPECT_EQ(buffer->totalSize(), kFileSize);
}

TEST_F(SessionBufferTest, SlidesWithTheReaderAndStaysWithinCapacity) {
    buffer->want(0, kFileSize);
    constexpr int64_t kRead = 64 * kKiB;
    for (int64_t at = 0; at < kFileSize; at += kRead) {
        buffer->noteRead(at);
        ASSERT_TRUE(waitUntil([&] { return buffer->contains(at, at + kRead); })) << "at " << at;
        EXPECT_EQ(buffer->read(at, at + kRead), slice(body, at, at + kRead)) << "at " << at;
        EXPECT_LE(buffer->heldBytes(), kCapacity) << "at " << at;
    }
}

TEST_F(SessionBufferTest, AStartOutsideTheWindowIsASeek) {
    buffer->want(0, kFileSize);
    ASSERT_TRUE(waitUntil([&] { return buffer->contains(0, 256 * kKiB); }));

    buffer->want(3 * kMiB, kFileSize);
    ASSERT_TRUE(waitUntil([&] { return buffer->contains(3 * kMiB, 3 * kMiB + kCapacity / 2); }));
    EXPECT_EQ(buffer->read(3 * kMiB, 3 * kMiB + 4 * kKiB), slice(body, 3 * kMiB, 3 * kMiB + 4 * kKiB));
}

TEST_F(SessionBufferTest, AWindowExtensionPastOurWindowIsNotASeek) {
    // The player asks for more than our window, then extends from the end of
    // what it asked for: the read position must stay where it reads.
    buffer->want(0, 2 * kMiB);
    ASSERT_TRUE(waitUntil([&] { return buffer->contains(0, kCapacity / 2); }));
    buffer->want(2 * kMiB, 3 * kMiB);
    std::this_thread::sleep_for(200ms);

    EXPECT_TRUE(buffer->contains(0, kCapacity / 2));
    EXPECT_EQ(heldEnd(), kCapacity / 2) << "fetched from the extension, not the read position";
}

TEST_F(SessionBufferTest, FetchIgnoresTheWindow) {
    DownloadResult result;
    std::atomic<bool> done{false};
    buffer->fetch(kFileSize - 64 * kKiB, kFileSize, DownloadPriority::High,
                  [&](const DownloadResult& r) {
                      result = r;
                      done = true;
                  });
    ASSERT_TRUE(waitUntil([&] { return done.load(); }));

    EXPECT_TRUE(result.success) << result.errorMessage;
    EXPECT_EQ(result.totalSize, kFileSize);
    EXPECT_EQ(buffer->read(kFileSize - 64 * kKiB, kFileSize),
              slice(body, kFileSize - 64 * kKiB, kFileSize));
}

TEST_F(SessionBufferTest, PausedFetchesNothingUntilWantedAgain) {
    buffer->want(0, kFileSize);
    ASSERT_TRUE(waitUntil([&] { return buffer->contains(0, kCapacity / 2); }));
    buffer->pause();
    const int requests = http->getRequestCount(kUrl);

    buffer->noteRead(kCapacity / 2);
    std::this_thread::sleep_for(200ms);
    EXPECT_EQ(http->getRequestCount(kUrl), requests);

    buffer->want(kCapacity / 2, kFileSize);
    EXPECT_TRUE(waitUntil([&] { return buffer->contains(kCapacity / 2, kCapacity); }));
}

TEST_F(SessionBufferTest, WritesNothingToTheStore) {
    buffer->want(0, kFileSize);
    ASSERT_TRUE(waitUntil([&] { return buffer->contains(0, kCapacity / 2); }));

    EXPECT_TRUE(store.getRangeMap(kUrl).empty());
    expectNowhereOnDisk(tmpDir, body);
}

// ── Network-only sessions through MediaCache ───────────────────────────────

class NetworkOnlyStreamingTest : public ::testing::Test {
protected:
    static constexpr int64_t kFileSize = 3 * kMiB;

    fs::path tmpDir = freshDir("mc_network_only_stream_");
    std::vector<uint8_t> origin = patterned(kFileSize);
    std::shared_ptr<MockPlatformHttp> http = std::make_shared<MockPlatformHttp>();
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        http->setRangeResponse(kUrl, origin);
        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 64 * kMiB;
        config.strategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = http;
        cache = std::make_unique<MediaCache>(config);
    }
    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    static StreamingConfig networkOnly() {
        StreamingConfig config;
        config.cacheStrategy = CacheStrategy::NetworkOnly;
        return config;
    }

    /** Puts a different version of the asset in the cache. */
    std::vector<uint8_t> cacheStaleCopy() {
        auto stale = patterned(kFileSize, 99);
        EXPECT_FALSE(cache->put(kUrl, stale.data(), stale.size()).empty());
        return stale;
    }
};

TEST_F(NetworkOnlyStreamingTest, StreamsWithoutAnEntryOrStoredBytes) {
    auto session = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    session->requestRange(0, 256 * kKiB);

    EXPECT_EQ(cache->readSessionBlocking(*session, 0, 256 * kKiB, 5000ms),
              slice(origin, 0, 256 * kKiB));
    EXPECT_FALSE(cache->getMetadata(kUrl).has_value());
    EXPECT_TRUE(cache->getBufferedRanges(kUrl).empty());
    expectNowhereOnDisk(tmpDir, origin);
}

TEST_F(NetworkOnlyStreamingTest, TheSizeComesFromTheStream) {
    auto session = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    session->requestRange(0, 64 * kKiB);
    ASSERT_TRUE(cache->readSessionBlocking(*session, 0, 64 * kKiB, 5000ms).has_value());

    EXPECT_EQ(session->totalSize(), kFileSize);
    EXPECT_EQ(cache->getTotalSize(kUrl), -1);
}

TEST_F(NetworkOnlyStreamingTest, ReadsTheOriginNotTheCachedCopy) {
    const auto stale = cacheStaleCopy();

    auto session = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    session->requestRange(0, 64 * kKiB);
    EXPECT_EQ(cache->readSessionBlocking(*session, 0, 64 * kKiB, 5000ms),
              slice(origin, 0, 64 * kKiB));

    session.reset();
    EXPECT_EQ(cache->readBlocking(kUrl, 0, 64 * kKiB, 100ms), slice(stale, 0, 64 * kKiB));
    EXPECT_EQ(cache->getTotalSize(kUrl), kFileSize);
}

TEST_F(NetworkOnlyStreamingTest, AReaderOfTheKeyStillReadsTheCache) {
    const auto stale = cacheStaleCopy();
    auto session = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    session->requestRange(0, 64 * kKiB);
    ASSERT_TRUE(cache->readSessionBlocking(*session, 0, 64 * kKiB, 5000ms).has_value());

    EXPECT_EQ(cache->readBlocking(kUrl, 0, 64 * kKiB, 0ms), slice(stale, 0, 64 * kKiB));
    EXPECT_EQ(cache->readBlocking(kUrl, kFileSize - kKiB, kFileSize, 0ms),
              slice(stale, kFileSize - kKiB, kFileSize));
}

TEST_F(NetworkOnlyStreamingTest, ACacheFirstSessionOnTheSameKeyReadsTheCache) {
    const auto stale = cacheStaleCopy();
    auto streamed = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    streamed->requestRange(0, 64 * kKiB);

    StreamingConfig cacheFirst;
    cacheFirst.cacheStrategy = CacheStrategy::CacheFirst;
    auto cached = cache->createStreamingSession(kUrl, kUrl, cacheFirst);
    cached->requestRange(0, 64 * kKiB);

    EXPECT_EQ(cache->readSessionBlocking(*cached, 0, 64 * kKiB, 1000ms),
              slice(stale, 0, 64 * kKiB));
    EXPECT_EQ(cache->readSessionBlocking(*streamed, 0, 64 * kKiB, 5000ms),
              slice(origin, 0, 64 * kKiB));
    EXPECT_EQ(cached->totalSize(), kFileSize);
}

// A player's read session in full mode requests nothing itself: a background
// session downloads. It still has to learn the size, or it cannot tell the end
// of the file from bytes that have not arrived yet.
TEST_F(NetworkOnlyStreamingTest, ACacheFirstSessionLearnsASizeFoundAfterItOpened) {
    StreamingConfig cacheFirst;
    cacheFirst.cacheStrategy = CacheStrategy::CacheFirst;
    auto reader = cache->createStreamingSession(kUrl, kUrl, cacheFirst);
    ASSERT_LE(reader->totalSize(), 0);

    ASSERT_TRUE(cache->get(kUrl).error.empty());
    ASSERT_EQ(cache->getTotalSize(kUrl), kFileSize);

    EXPECT_EQ(reader->totalSize(), kFileSize);
}

TEST_F(NetworkOnlyStreamingTest, CountsAsAMissThatSavedNothing) {
    cacheStaleCopy();
    std::vector<CacheEvent> outcomes;
    std::mutex m;
    auto record = [&](const CacheEvent& e) {
        std::lock_guard<std::mutex> lock(m);
        outcomes.push_back(e);
    };
    auto unsubHit = cache->on(EventType::CacheHit, record);
    auto unsubMiss = cache->on(EventType::CacheMiss, record);

    auto session = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    session->requestRange(0, 64 * kKiB);
    ASSERT_TRUE(cache->readSessionBlocking(*session, 0, 64 * kKiB, 5000ms).has_value());
    unsubHit();
    unsubMiss();

    std::lock_guard<std::mutex> lock(m);
    ASSERT_EQ(outcomes.size(), 1u);
    EXPECT_EQ(outcomes[0].type, EventType::CacheMiss);
    EXPECT_EQ(outcomes[0].bytesFromCache, 0);
}

TEST_F(NetworkOnlyStreamingTest, SessionsOnOneKeyShareTheBytes) {
    auto first = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    first->requestRange(0, 256 * kKiB);
    ASSERT_TRUE(cache->readSessionBlocking(*first, 0, 256 * kKiB, 5000ms).has_value());

    // A player opens a new session per seek; what the last one fetched stays.
    auto second = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    first.reset();
    EXPECT_EQ(cache->readSessionBlocking(*second, 0, 256 * kKiB, 0ms),
              slice(origin, 0, 256 * kKiB));
}

TEST_F(NetworkOnlyStreamingTest, ReleasingTheLastSessionDropsTheBytes) {
    auto session = cache->createStreamingSession(kUrl, kUrl, networkOnly());
    session->requestRange(0, 64 * kKiB);
    ASSERT_TRUE(cache->readSessionBlocking(*session, 0, 64 * kKiB, 5000ms).has_value());
    std::weak_ptr<SessionBuffer> buffer = session->buffer();

    // A download worker may hold the buffer for a moment past the session.
    session.reset();
    EXPECT_TRUE(waitUntil([&] { return buffer.expired(); }));
}

TEST_F(NetworkOnlyStreamingTest, PrefetchStreamWarmsNothing) {
    cache->prefetchStream(kUrl, kUrl, 256 * kKiB, 0, networkOnly());
    std::this_thread::sleep_for(300ms);

    EXPECT_EQ(http->getRequestCount(kUrl), 0);
    EXPECT_FALSE(cache->getMetadata(kUrl).has_value());
}

}  // namespace
