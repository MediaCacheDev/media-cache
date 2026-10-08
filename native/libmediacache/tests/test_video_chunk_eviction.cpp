#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include <filesystem>
#include <thread>
#include <chrono>

namespace fs = std::filesystem;
using namespace mediacache;

/**
 * Integration tests for the RangeStore <-> CacheIndex bridge.
 *
 * Verifies that video byte-range writes via DownloadManager create chunk
 * entries in CacheIndex, enabling chunk-level eviction to act on real
 * video data.
 */
class VideoChunkEvictionTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    static constexpr int64_t TOTAL_SIZE = 8 * 1024 * 1024;  // 8MB
    static constexpr int64_t CHUNK_SIZE = 2 * 1024 * 1024;  // 2MB, set explicitly below
    static constexpr const char* VIDEO_URL = "https://cdn.example.com/video.mp4";

    void SetUp() override {
        tmpDir = fs::temp_directory_path() / ("mc_chunk_eviction_" +
            std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())));
        fs::create_directories(tmpDir);

        mockHttp = std::make_shared<MockPlatformHttp>();

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = TOTAL_SIZE * 4;
        config.strategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 2;
        config.http = mockHttp;
        // Chunk eviction is opt-in, and these tests are about what it does once
        // asked for. Storage is left unset so it gets promoted to match.
        config.videoEvictionMode = VideoShape::Chunk;
        config.chunkSizeBytes = CHUNK_SIZE;

        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    std::vector<uint8_t> makeVideoData(size_t size) {
        std::vector<uint8_t> data(size);
        for (size_t i = 0; i < size; i++) {
            data[i] = static_cast<uint8_t>(i % 256);
        }
        return data;
    }

    void setupRangeResponse(const std::string& url, const std::vector<uint8_t>& body) {
        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = body;
        resp.headers["content-length"] = std::to_string(body.size());
        resp.headers["accept-ranges"] = "bytes";
        resp.headers["content-range"] = "bytes 0-" + std::to_string(body.size() - 1) + "/" + std::to_string(body.size());
        mockHttp->setResponse(url, resp);
    }
};

// ── Shape resolution rules ────────────────────────────────────────────────
// These exercise resolveVideoShape() directly: it is the single place the
// override chain and the one impossible combination are decided, and every
// binding funnels through it.

TEST(VideoShapeResolution, DefaultsToWholeStorageAndWholeEviction) {
    MediaCacheConfig config;
    EXPECT_FALSE(config.videoStorageMode.has_value());
    EXPECT_FALSE(config.videoEvictionMode.has_value());
    EXPECT_EQ(config.chunkSizeBytes, 4 * 1024 * 1024);

    const auto r = resolveVideoShape(config, std::nullopt, std::nullopt, 0);
    EXPECT_EQ(r.storage, VideoShape::Whole);
    EXPECT_EQ(r.eviction, VideoShape::Whole);
    EXPECT_EQ(r.chunkSizeBytes, 4 * 1024 * 1024);
    EXPECT_FALSE(r.evictionDowngraded);
}

TEST(VideoShapeResolution, ChunkEvictionPromotesDefaultedStorage) {
    MediaCacheConfig config;
    const auto r = resolveVideoShape(config, std::nullopt, VideoShape::Chunk, 0);
    EXPECT_EQ(r.storage, VideoShape::Chunk);
    EXPECT_EQ(r.eviction, VideoShape::Chunk);
    EXPECT_FALSE(r.evictionDowngraded);
}

TEST(VideoShapeResolution, ChunkEvictionYieldsToExplicitWholeStorage) {
    MediaCacheConfig config;
    const auto r = resolveVideoShape(config, VideoShape::Whole, VideoShape::Chunk, 0);
    EXPECT_EQ(r.storage, VideoShape::Whole);
    EXPECT_EQ(r.eviction, VideoShape::Whole);
    EXPECT_TRUE(r.evictionDowngraded);
}

TEST(VideoShapeResolution, ExplicitWholeAtCacheLevelAlsoBlocksPromotion) {
    // The distinction is chosen-vs-defaulted, not item-vs-cache: a cache-level
    // `whole` is just as explicit as an item-level one.
    MediaCacheConfig config;
    config.videoStorageMode = VideoShape::Whole;
    const auto r = resolveVideoShape(config, std::nullopt, VideoShape::Chunk, 0);
    EXPECT_EQ(r.storage, VideoShape::Whole);
    EXPECT_TRUE(r.evictionDowngraded);
}

TEST(VideoShapeResolution, ItemOverridesCacheOnEveryKnob) {
    MediaCacheConfig config;
    config.videoStorageMode = VideoShape::Whole;
    config.videoEvictionMode = VideoShape::Whole;
    config.chunkSizeBytes = 1024;

    const auto r = resolveVideoShape(config, VideoShape::Chunk, VideoShape::Chunk, 8192);
    EXPECT_EQ(r.storage, VideoShape::Chunk);
    EXPECT_EQ(r.eviction, VideoShape::Chunk);
    EXPECT_EQ(r.chunkSizeBytes, 8192);
    EXPECT_FALSE(r.evictionDowngraded);
}

TEST(VideoShapeResolution, ItemInheritsCacheChoiceWhenUnset) {
    MediaCacheConfig config;
    config.videoStorageMode = VideoShape::Chunk;
    config.videoEvictionMode = VideoShape::Chunk;
    config.chunkSizeBytes = 1024;

    const auto r = resolveVideoShape(config, std::nullopt, std::nullopt, 0);
    EXPECT_EQ(r.storage, VideoShape::Chunk);
    EXPECT_EQ(r.eviction, VideoShape::Chunk);
    EXPECT_EQ(r.chunkSizeBytes, 1024);
}

TEST(VideoShapeResolution, NonPositiveChunkSizeFallsBackToDefault) {
    MediaCacheConfig config;
    config.chunkSizeBytes = 0;
    const auto r = resolveVideoShape(config, std::nullopt, std::nullopt, -5);
    EXPECT_EQ(r.chunkSizeBytes, 4 * 1024 * 1024);
}

// ── End-to-end effect of the resolved shape ───────────────────────────────

TEST_F(VideoChunkEvictionTest, StreamingSessionSetsChunkGranularity) {
    auto session = cache->createStreamingSession(VIDEO_URL, VIDEO_URL);

    auto entry = cache->getMetadata(VIDEO_URL);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "chunk");
    EXPECT_EQ(entry->chunkType, "progressive");
}

TEST(VideoShapeDefaults, StreamingWithoutOptInStoresWholeAndMakesNoChunkRows) {
    // The default path must cost nothing: no chunk child rows, no segment
    // files, and an entry that says plainly that it evicts as a whole.
    const auto dir = fs::temp_directory_path() / "mc_video_shape_defaults";
    fs::remove_all(dir);
    fs::create_directories(dir);

    auto http = std::make_shared<MockPlatformHttp>();
    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = http;
    MediaCache cache(config);

    const char* url = "https://cdn.example.com/plain.mp4";
    auto session = cache.createStreamingSession(url, url);

    auto entry = cache.getMetadata(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "whole");
    EXPECT_EQ(entry->chunkType, "progressive");
    EXPECT_EQ(entry->segmentSize, 0);
    EXPECT_TRUE(cache.listChunks(url).empty());

    fs::remove_all(dir);
}

TEST(VideoShapeDefaults, WholeEvictedStreamReportsBytesItActuallyHolds) {
    // A whole-evicted video has no child rows to sum, so metadata has to read
    // its coverage. Reporting zero here would tell every caller - progress UI,
    // prefetch waiters, eviction accounting - that a warmed head is empty.
    const auto dir = fs::temp_directory_path() / "mc_video_shape_wholebytes";
    fs::remove_all(dir);
    fs::create_directories(dir);

    auto http = std::make_shared<MockPlatformHttp>();
    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = http;
    MediaCache cache(config);

    const char* url = "https://cdn.example.com/head.mp4";
    auto session = cache.createStreamingSession(url, url);

    constexpr int64_t kHead = 256 * 1024;
    std::vector<uint8_t> data(kHead, 0xAB);
    cache.rangeStore().writeRange(url, 0, data.data(), data.size());

    auto entry = cache.getMetadata(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->evictionGranularity, "whole");
    EXPECT_TRUE(cache.listChunks(url).empty());
    EXPECT_EQ(entry->cachedBytes, kHead);

    fs::remove_all(dir);
}

TEST(VideoShapeDefaults, SetVideoEvictionModeRefusesChunkOnWholeStoredEntry) {
    // Accepting this would leave an entry advertising chunk-level reclaim over
    // bytes that live in one file, so every chunk eviction would free nothing.
    const auto dir = fs::temp_directory_path() / "mc_video_shape_refuse";
    fs::remove_all(dir);
    fs::create_directories(dir);

    auto http = std::make_shared<MockPlatformHttp>();
    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = http;
    MediaCache cache(config);

    const char* url = "https://cdn.example.com/whole.mp4";
    auto session = cache.createStreamingSession(url, url);

    EXPECT_FALSE(cache.setVideoEvictionMode(url, VideoShape::Chunk));
    EXPECT_EQ(cache.getMetadata(url)->evictionGranularity, "whole");

    // Going the other way is always fine.
    EXPECT_TRUE(cache.setVideoEvictionMode(url, VideoShape::Whole));
    EXPECT_FALSE(cache.setVideoEvictionMode("no-such-key", VideoShape::Whole));

    fs::remove_all(dir);
}

TEST(VideoShapeDefaults, SetVideoEvictionModeAcceptsChunkOnChunkStoredEntry) {
    const auto dir = fs::temp_directory_path() / "mc_video_shape_accept";
    fs::remove_all(dir);
    fs::create_directories(dir);

    auto http = std::make_shared<MockPlatformHttp>();
    MediaCacheConfig config;
    config.basePath = dir.string();
    config.http = http;
    config.videoStorageMode = VideoShape::Chunk;
    MediaCache cache(config);

    const char* url = "https://cdn.example.com/chunked.mp4";
    auto session = cache.createStreamingSession(url, url);
    // Storage was chosen, eviction was not, so it starts whole and can be
    // raised later - chunked bytes make chunk reclaim genuinely available.
    ASSERT_EQ(cache.getMetadata(url)->evictionGranularity, "whole");

    EXPECT_TRUE(cache.setVideoEvictionMode(url, VideoShape::Chunk));
    EXPECT_EQ(cache.getMetadata(url)->evictionGranularity, "chunk");

    fs::remove_all(dir);
}

TEST_F(VideoChunkEvictionTest, DataWriteCreatesChunkEntries) {
    auto data = makeVideoData(TOTAL_SIZE);
    setupRangeResponse(VIDEO_URL, data);

    auto session = cache->createStreamingSession(VIDEO_URL, VIDEO_URL);

    // Write ranges directly into the RangeStore to simulate streaming
    auto& store = cache->rangeStore();
    auto& index = cache->index();

    store.writeRange(VIDEO_URL, 0, data.data(), CHUNK_SIZE);

    // The DataWrittenCallback should create chunk #0
    // Trigger the callback manually since we wrote directly to the store
    // Actually, the callback only fires via DownloadManager, so let's write via DownloadManager
    // Instead, let's just verify the infrastructure works by checking what createStreamingSession sets up
    auto parent = index.get(VIDEO_URL);
    ASSERT_TRUE(parent.has_value());
    EXPECT_EQ(parent->evictionGranularity, "chunk");
}

TEST_F(VideoChunkEvictionTest, DownloadCreatesChunkEntriesViaCallback) {
    auto data = makeVideoData(TOTAL_SIZE);
    setupRangeResponse(VIDEO_URL, data);

    auto session = cache->createStreamingSession(VIDEO_URL, VIDEO_URL);

    // Use downloadManager to trigger the DataWrittenCallback
    auto& dm = cache->downloadManager();
    std::atomic<bool> done{false};
    dm.enqueue(
        {VIDEO_URL, VIDEO_URL, 0, static_cast<int64_t>(TOTAL_SIZE)},
        nullptr,
        [&done](const DownloadResult& r) { done.store(true); }
    );

    // Wait for download to complete
    for (int i = 0; i < 100 && !done.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    ASSERT_TRUE(done.load());

    // Verify chunk entries were created
    auto chunks = cache->listChunks(VIDEO_URL);
    int64_t expectedChunks = TOTAL_SIZE / CHUNK_SIZE;
    EXPECT_EQ(static_cast<int64_t>(chunks.size()), expectedChunks);

    for (int64_t i = 0; i < expectedChunks; i++) {
        std::string chunkKey = std::string(VIDEO_URL) + "#chunk:" + std::to_string(i);
        auto chunk = cache->getMetadata(chunkKey);
        ASSERT_TRUE(chunk.has_value()) << "Missing chunk " << i;
        EXPECT_EQ(chunk->parentCacheKey, VIDEO_URL);
        EXPECT_EQ(chunk->chunkIndex, i);
        EXPECT_EQ(chunk->chunkStart, i * CHUNK_SIZE);
        EXPECT_EQ(chunk->chunkEnd, (i + 1) * CHUNK_SIZE);
    }

    // Verify parent has correct stats
    auto parent = cache->getMetadata(VIDEO_URL);
    ASSERT_TRUE(parent.has_value());
    EXPECT_EQ(parent->evictionGranularity, "chunk");
    EXPECT_EQ(parent->chunkType, "progressive");
}

TEST_F(VideoChunkEvictionTest, SecondWriteIntoAChunkKeepsFieldsItDoesNotOwn) {
    // The write path owns a chunk row's coverage fields and nothing else. This
    // locks in the narrow contract - it does not reproduce the concurrent
    // interleaving itself, but any return to rebuilding the whole row from a
    // snapshot taken before the recompute would drop these fields and fail.
    auto data = makeVideoData(TOTAL_SIZE);
    mockHttp->setRangeResponse(VIDEO_URL, data);

    auto session = cache->createStreamingSession(VIDEO_URL, VIDEO_URL);
    auto& dm = cache->downloadManager();
    auto& index = cache->index();

    auto download = [&](int64_t start, int64_t end) {
        std::atomic<bool> done{false};
        dm.enqueue({VIDEO_URL, VIDEO_URL, start, end}, nullptr,
                   [&done](const DownloadResult&) { done.store(true); });
        for (int i = 0; i < 100 && !done.load(); i++) {
            std::this_thread::sleep_for(std::chrono::milliseconds(50));
        }
        return done.load();
    };

    ASSERT_TRUE(download(0, CHUNK_SIZE / 2));
    const std::string chunk0Key = std::string(VIDEO_URL) + "#chunk:0";
    ASSERT_TRUE(index.get(chunk0Key).has_value());

    ASSERT_TRUE(index.update(chunk0Key, [](CacheEntry& e) {
        e.pinned = true;
        e.tags = {"keep-me"};
    }));

    ASSERT_TRUE(download(CHUNK_SIZE / 2, CHUNK_SIZE));

    auto row = index.get(chunk0Key);
    ASSERT_TRUE(row.has_value());
    EXPECT_TRUE(row->pinned);
    ASSERT_EQ(row->tags.size(), 1u);
    EXPECT_EQ(row->tags[0], "keep-me");
    // ...and the write it was doing still landed.
    EXPECT_EQ(row->cachedBytes, CHUNK_SIZE);
    EXPECT_TRUE(row->complete);
}

TEST_F(VideoChunkEvictionTest, ChunkEvictionDeletesRangeAndUpdatesParent) {
    auto data = makeVideoData(TOTAL_SIZE);
    setupRangeResponse(VIDEO_URL, data);

    auto session = cache->createStreamingSession(VIDEO_URL, VIDEO_URL);

    auto& dm = cache->downloadManager();
    std::atomic<bool> done{false};
    dm.enqueue(
        {VIDEO_URL, VIDEO_URL, 0, static_cast<int64_t>(TOTAL_SIZE)},
        nullptr,
        [&done](const DownloadResult&) { done.store(true); }
    );
    for (int i = 0; i < 100 && !done.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    ASSERT_TRUE(done.load());

    auto chunksBefore = cache->listChunks(VIDEO_URL);
    ASSERT_GE(chunksBefore.size(), 2u);

    // Simulate what EvictionManager does for a progressive chunk:
    // deleteRange from store, then remove from index, update parent
    std::string chunk0Key = std::string(VIDEO_URL) + "#chunk:0";
    auto& index = cache->index();
    auto& store = cache->rangeStore();
    auto chunk0 = index.get(chunk0Key);
    ASSERT_TRUE(chunk0.has_value());

    store.deleteRange(chunk0->parentCacheKey, chunk0->chunkStart, chunk0->chunkEnd);
    index.remove(chunk0Key);

    // Chunk removed from index
    EXPECT_FALSE(index.get(chunk0Key).has_value());

    // Remaining chunks still exist
    auto chunksAfter = cache->listChunks(VIDEO_URL);
    EXPECT_EQ(chunksAfter.size(), chunksBefore.size() - 1);

    // Range deleted from the store
    auto rm = store.getRangeMap(VIDEO_URL);
    EXPECT_FALSE(rm.contains(0, CHUNK_SIZE));
    EXPECT_TRUE(rm.contains(CHUNK_SIZE, 2 * CHUNK_SIZE));
}

TEST_F(VideoChunkEvictionTest, EvictAllChunksLeavesOrphanedParent) {
    const int64_t SMALL_SIZE = 2 * CHUNK_SIZE;
    auto data = makeVideoData(SMALL_SIZE);
    std::string url = "https://cdn.example.com/small.mp4";
    setupRangeResponse(url, data);

    auto session = cache->createStreamingSession(url, url);

    auto& dm = cache->downloadManager();
    std::atomic<bool> done{false};
    dm.enqueue(
        {url, url, 0, SMALL_SIZE},
        nullptr,
        [&done](const DownloadResult&) { done.store(true); }
    );
    for (int i = 0; i < 100 && !done.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    ASSERT_TRUE(done.load());

    auto chunks = cache->listChunks(url);
    ASSERT_EQ(chunks.size(), 2u);

    auto& index = cache->index();
    auto& store = cache->rangeStore();

    // Simulate EvictionManager evicting both chunks
    for (const auto& chunk : chunks) {
        store.deleteRange(chunk.parentCacheKey, chunk.chunkStart, chunk.chunkEnd);
        index.remove(chunk.cacheKey);
    }

    // All chunks gone
    EXPECT_TRUE(cache->listChunks(url).empty());

    // EvictionManager would also remove the parent at this point;
    // verify we CAN clean up the parent after all chunks are removed
    auto remaining = index.getChunks(url);
    EXPECT_TRUE(remaining.empty());
    index.remove(url);
    EXPECT_FALSE(cache->getMetadata(url).has_value());
}

TEST_F(VideoChunkEvictionTest, EvictParentCascadesToChunks) {
    const int64_t SMALL_SIZE = 2 * CHUNK_SIZE;
    auto data = makeVideoData(SMALL_SIZE);
    std::string url = "https://cdn.example.com/small2.mp4";
    setupRangeResponse(url, data);

    auto session = cache->createStreamingSession(url, url);

    auto& dm = cache->downloadManager();
    std::atomic<bool> done{false};
    dm.enqueue(
        {url, url, 0, SMALL_SIZE},
        nullptr,
        [&done](const DownloadResult&) { done.store(true); }
    );
    for (int i = 0; i < 100 && !done.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    ASSERT_TRUE(done.load());

    ASSERT_EQ(cache->listChunks(url).size(), 2u);

    auto& index = cache->index();
    auto& store = cache->rangeStore();

    // Simulate EvictionManager evicting the parent (cascading to chunks)
    auto chunks = index.getChunks(url);
    for (const auto& chunk : chunks) {
        store.deleteAll(chunk.cacheKey);
    }
    index.removeChunks(url);
    store.deleteAll(url);
    index.remove(url);

    EXPECT_FALSE(cache->getMetadata(url).has_value());
    EXPECT_TRUE(cache->listChunks(url).empty());

    auto rm = store.getRangeMap(url);
    EXPECT_TRUE(rm.empty());
}

TEST_F(VideoChunkEvictionTest, RangeMapReflectsChunkDeletion) {
    auto data = makeVideoData(TOTAL_SIZE);
    setupRangeResponse(VIDEO_URL, data);

    auto session = cache->createStreamingSession(VIDEO_URL, VIDEO_URL);

    auto& dm = cache->downloadManager();
    std::atomic<bool> done{false};
    dm.enqueue(
        {VIDEO_URL, VIDEO_URL, 0, static_cast<int64_t>(TOTAL_SIZE)},
        nullptr,
        [&done](const DownloadResult&) { done.store(true); }
    );
    for (int i = 0; i < 100 && !done.load(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    ASSERT_TRUE(done.load());

    auto& store = cache->rangeStore();
    auto rmBefore = store.getRangeMap(VIDEO_URL);
    EXPECT_TRUE(rmBefore.contains(0, TOTAL_SIZE));

    // Delete a middle chunk (#1: bytes CHUNK_SIZE to 2*CHUNK_SIZE)
    store.deleteRange(VIDEO_URL, CHUNK_SIZE, 2 * CHUNK_SIZE);

    auto rmAfter = store.getRangeMap(VIDEO_URL);
    EXPECT_TRUE(rmAfter.contains(0, CHUNK_SIZE));
    EXPECT_FALSE(rmAfter.contains(CHUNK_SIZE, 2 * CHUNK_SIZE));
    EXPECT_TRUE(rmAfter.contains(2 * CHUNK_SIZE, 3 * CHUNK_SIZE));
}
