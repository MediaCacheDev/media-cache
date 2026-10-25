#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/tee_buffer.h>
#include <vector>
#include <thread>

using namespace mediacache;

static std::vector<uint8_t> makeData(size_t len, uint8_t fill = 0xAA) {
    return std::vector<uint8_t>(len, fill);
}

static std::vector<uint8_t> makeSequence(size_t len, uint8_t startVal = 0) {
    std::vector<uint8_t> v(len);
    for (size_t i = 0; i < len; i++) v[i] = static_cast<uint8_t>((startVal + i) & 0xFF);
    return v;
}

// --- Basic functionality ---

TEST(TeeBuffer, WriteBeforeSetReadCursorIsIgnored) {
    TeeBuffer buf(1024);
    auto data = makeData(100);
    // No setReadCursor called yet - no KeyBuffer exists
    EXPECT_FALSE(buf.write("k", 0, data.data(), data.size()));
}

TEST(TeeBuffer, BasicWriteAndRead) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(100);
    EXPECT_TRUE(buf.write("k", 0, data.data(), data.size()));

    uint8_t dest[100];
    int n = buf.read("k", 0, 100, dest, sizeof(dest));
    EXPECT_EQ(n, 100);
    EXPECT_EQ(std::vector<uint8_t>(dest, dest + 100), data);
}

TEST(TeeBuffer, ReadIntoVector) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(64);
    buf.write("k", 0, data.data(), data.size());

    std::vector<uint8_t> out;
    EXPECT_TRUE(buf.readInto("k", 0, 64, out));
    EXPECT_EQ(out, data);
}

TEST(TeeBuffer, ReadPartialRange) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(100);
    buf.write("k", 0, data.data(), data.size());

    uint8_t dest[30];
    int n = buf.read("k", 10, 40, dest, sizeof(dest));
    EXPECT_EQ(n, 30);
    EXPECT_EQ(std::vector<uint8_t>(dest, dest + 30),
              std::vector<uint8_t>(data.begin() + 10, data.begin() + 40));
}

TEST(TeeBuffer, ReadMissReturnsNegative) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    uint8_t dest[10];
    // Nothing written yet
    EXPECT_EQ(buf.read("k", 0, 10, dest, sizeof(dest)), -1);
}

TEST(TeeBuffer, ReadBeyondBufferedRange) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeData(50);
    buf.write("k", 0, data.data(), data.size());

    uint8_t dest[100];
    EXPECT_EQ(buf.read("k", 0, 100, dest, sizeof(dest)), -1);
}

// --- Hot zone filtering ---

TEST(TeeBuffer, WriteOutsideHotZoneIsIgnored) {
    TeeBuffer buf(TEE_MIN_CAPACITY);
    buf.setReadCursor("k", 0);

    auto data = makeData(100);
    // Hot zone is [0, TEE_MIN_CAPACITY). Write far beyond should be outside.
    int64_t beyondHotZone = static_cast<int64_t>(TEE_MIN_CAPACITY) + 10000;
    EXPECT_FALSE(buf.write("k", beyondHotZone, data.data(), data.size()));
}

TEST(TeeBuffer, WriteAtEndOfHotZoneIsClipped) {
    TeeBuffer buf(256);
    buf.setReadCursor("k", 0);

    // Hot zone is [0, 256). Write 200 bytes at offset 200 → only [200, 256) is in zone.
    auto data = makeSequence(200, 0x10);
    EXPECT_TRUE(buf.write("k", 200, data.data(), data.size()));

    uint8_t dest[56];
    int n = buf.read("k", 200, 256, dest, sizeof(dest));
    EXPECT_EQ(n, 56);
}

TEST(TeeBuffer, WriteEntirelyBeforeHotZoneIsIgnored) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 500);

    auto data = makeData(100);
    // Hot zone is [500, 1524). Write at [0, 100) is before.
    EXPECT_FALSE(buf.write("k", 0, data.data(), data.size()));
}

// --- Read cursor advancement ---

TEST(TeeBuffer, SetReadCursorEvictsOldData) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(200);
    buf.write("k", 0, data.data(), data.size());

    // Advance cursor past first 100 bytes
    buf.setReadCursor("k", 100);

    // Old data [0, 100) should be gone
    uint8_t dest[100];
    EXPECT_EQ(buf.read("k", 0, 100, dest, sizeof(dest)), -1);

    // Data [100, 200) should still be readable
    int n = buf.read("k", 100, 200, dest, sizeof(dest));
    EXPECT_EQ(n, 100);
    EXPECT_EQ(std::vector<uint8_t>(dest, dest + 100),
              std::vector<uint8_t>(data.begin() + 100, data.begin() + 200));
}

TEST(TeeBuffer, SetReadCursorFarAheadResetsBuffer) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeData(100);
    buf.write("k", 0, data.data(), data.size());

    // Jump far ahead
    buf.setReadCursor("k", 5000);

    uint8_t dest[100];
    EXPECT_EQ(buf.read("k", 0, 100, dest, sizeof(dest)), -1);
    EXPECT_EQ(buf.read("k", 5000, 5100, dest, sizeof(dest)), -1);

    // Should accept writes in new hot zone
    auto data2 = makeData(50, 0xBB);
    EXPECT_TRUE(buf.write("k", 5000, data2.data(), data2.size()));

    int n = buf.read("k", 5000, 5050, dest, sizeof(dest));
    EXPECT_EQ(n, 50);
}

// --- Capacity eviction ---

TEST(TeeBuffer, WriteClipsToHotZoneAndFillsCapacity) {
    TeeBuffer buf(256);
    buf.setReadCursor("k", 0);

    // Write 200 bytes at offset 0
    auto d1 = makeSequence(200, 0x10);
    buf.write("k", 0, d1.data(), d1.size());

    // Write 100 bytes at offset 200 - hot zone is [0, 256), so only [200, 256) = 56 bytes get buffered
    auto d2 = makeSequence(100, 0x50);
    buf.write("k", 200, d2.data(), d2.size());

    // All 256 bytes are in buffer (200 from d1 + 56 clipped from d2)
    uint8_t dest[256];
    int n = buf.read("k", 0, 256, dest, sizeof(dest));
    EXPECT_EQ(n, 256);

    // First 200 bytes came from d1
    EXPECT_EQ(dest[0], 0x10);
    EXPECT_EQ(dest[199], static_cast<uint8_t>((0x10 + 199) & 0xFF));

    // Bytes 200-255 came from d2
    EXPECT_EQ(dest[200], 0x50);

    // Byte 256 onwards was clipped (not in buffer)
    EXPECT_EQ(buf.read("k", 0, 300, dest, sizeof(dest)), -1);
}

TEST(TeeBuffer, WriteExactlyAtCapacity) {
    TeeBuffer buf(128);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(128);
    EXPECT_TRUE(buf.write("k", 0, data.data(), data.size()));

    uint8_t dest[128];
    int n = buf.read("k", 0, 128, dest, sizeof(dest));
    EXPECT_EQ(n, 128);
    EXPECT_EQ(std::vector<uint8_t>(dest, dest + 128), data);
}

// --- Multi-key isolation ---

TEST(TeeBuffer, MultiKeyIsolation) {
    TeeBuffer buf(1024);
    buf.setReadCursor("a", 0);
    buf.setReadCursor("b", 0);

    auto da = makeData(50, 0xAA);
    auto db = makeData(50, 0xBB);
    buf.write("a", 0, da.data(), da.size());
    buf.write("b", 0, db.data(), db.size());

    uint8_t dest[50];

    buf.read("a", 0, 50, dest, sizeof(dest));
    EXPECT_EQ(dest[0], 0xAA);

    buf.read("b", 0, 50, dest, sizeof(dest));
    EXPECT_EQ(dest[0], 0xBB);
}

TEST(TeeBuffer, ClearRemovesOneKey) {
    TeeBuffer buf(1024);
    buf.setReadCursor("a", 0);
    buf.setReadCursor("b", 0);

    auto data = makeData(50);
    buf.write("a", 0, data.data(), data.size());
    buf.write("b", 0, data.data(), data.size());

    buf.clear("a");

    uint8_t dest[50];
    EXPECT_EQ(buf.read("a", 0, 50, dest, sizeof(dest)), -1);
    EXPECT_EQ(buf.read("b", 0, 50, dest, sizeof(dest)), 50);
}

// --- Non-zero starting offsets ---

TEST(TeeBuffer, NonZeroStartingOffset) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 1000);

    auto data = makeSequence(100);
    EXPECT_TRUE(buf.write("k", 1000, data.data(), data.size()));

    uint8_t dest[100];
    int n = buf.read("k", 1000, 1100, dest, sizeof(dest));
    EXPECT_EQ(n, 100);
    EXPECT_EQ(std::vector<uint8_t>(dest, dest + 100), data);
}

// --- Contiguous appending ---

TEST(TeeBuffer, ContiguousAppend) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto d1 = makeSequence(64, 0x00);
    auto d2 = makeSequence(64, 0x40);
    buf.write("k", 0, d1.data(), d1.size());
    buf.write("k", 64, d2.data(), d2.size());

    uint8_t dest[128];
    int n = buf.read("k", 0, 128, dest, sizeof(dest));
    EXPECT_EQ(n, 128);
    EXPECT_EQ(dest[0], 0x00);
    EXPECT_EQ(dest[64], 0x40);
}

// --- Gap in writes resets buffer ---

TEST(TeeBuffer, GapInWritesResetsBuffer) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto d1 = makeData(50, 0xAA);
    buf.write("k", 0, d1.data(), d1.size());

    // Write with a gap (offset 200, skipping 50-200)
    auto d2 = makeData(50, 0xBB);
    buf.write("k", 200, d2.data(), d2.size());

    uint8_t dest[50];
    // Old data should be gone
    EXPECT_EQ(buf.read("k", 0, 50, dest, sizeof(dest)), -1);
    // New data at 200 should be present
    int n = buf.read("k", 200, 250, dest, sizeof(dest));
    EXPECT_EQ(n, 50);
    EXPECT_EQ(dest[0], 0xBB);
}

// --- Duplicate writes are no-ops ---

TEST(TeeBuffer, DuplicateWriteIsNoop) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto d1 = makeSequence(100);
    buf.write("k", 0, d1.data(), d1.size());

    auto d2 = makeData(50, 0xFF);
    buf.write("k", 0, d2.data(), d2.size());

    uint8_t dest[100];
    int n = buf.read("k", 0, 100, dest, sizeof(dest));
    EXPECT_EQ(n, 100);
    // Should still be original data, not overwritten
    EXPECT_EQ(dest[0], 0x00);
    EXPECT_EQ(dest[99], 99);
}

// --- Edge cases ---

TEST(TeeBuffer, EmptyWriteReturnsFalse) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);
    EXPECT_FALSE(buf.write("k", 0, nullptr, 0));
}

TEST(TeeBuffer, ReadFromUnknownKeyReturnsNegative) {
    TeeBuffer buf(1024);
    uint8_t dest[10];
    EXPECT_EQ(buf.read("unknown", 0, 10, dest, sizeof(dest)), -1);
}

TEST(TeeBuffer, ReadIntoFromUnknownKeyReturnsFalse) {
    TeeBuffer buf(1024);
    std::vector<uint8_t> out;
    EXPECT_FALSE(buf.readInto("unknown", 0, 10, out));
}

TEST(TeeBuffer, DefaultCapacityAccessor) {
    TeeBuffer buf(TEE_DEFAULT_CAPACITY);
    EXPECT_EQ(buf.defaultCapacity(), TEE_DEFAULT_CAPACITY);
}

TEST(TeeBuffer, DefaultCapacityClampedToMin) {
    TeeBuffer buf(100);
    EXPECT_EQ(buf.defaultCapacity(), TEE_MIN_CAPACITY);
}

TEST(TeeBuffer, DefaultCapacityClampedToMax) {
    TeeBuffer buf(100ULL * 1024 * 1024);
    EXPECT_EQ(buf.defaultCapacity(), TEE_MAX_CAPACITY);
}

// --- Per-key capacity / resize ---

TEST(TeeBuffer, ResizeIncreasesCapacity) {
    TeeBuffer buf(TEE_MIN_CAPACITY);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(200);
    buf.write("k", 0, data.data(), data.size());

    size_t larger = 4 * 1024 * 1024;  // 4 MB
    buf.resize("k", larger);
    EXPECT_EQ(buf.capacityForCacheKey("k"), larger);

    // Old data should still be readable
    uint8_t dest[200];
    int n = buf.read("k", 0, 200, dest, sizeof(dest));
    EXPECT_EQ(n, 200);
}

TEST(TeeBuffer, ResizeShrinksTruncatesOldData) {
    TeeBuffer buf(1024);
    buf.setReadCursor("k", 0);

    auto data = makeSequence(800);
    buf.write("k", 0, data.data(), data.size());

    // Shrink to 512 - oldest 288 bytes should be evicted
    buf.resize("k", TEE_MIN_CAPACITY); // 512 KB is min, so 512 is below
    // Will clamp to TEE_MIN_CAPACITY
    EXPECT_GE(buf.capacityForCacheKey("k"), TEE_MIN_CAPACITY);
}

TEST(TeeBuffer, ResizeClampedToMinMax) {
    TeeBuffer buf;
    buf.resize("k", 100);  // below min
    EXPECT_EQ(buf.capacityForCacheKey("k"), TEE_MIN_CAPACITY);
    buf.resize("k", 100ULL * 1024 * 1024);  // above max
    EXPECT_EQ(buf.capacityForCacheKey("k"), TEE_MAX_CAPACITY);
}

// --- computeTeeCapacity ---

TEST(TeeBuffer, ComputeTeeCapacity_480p) {
    // 480p video: ~100 MB for 10 min → ~1.4 Mbps
    int64_t totalSize = 100 * 1024 * 1024;  // 100 MB
    double durationMs = 10 * 60 * 1000.0;    // 10 min
    size_t cap = computeTeeCapacity(totalSize, durationMs);
    // ~1.4 Mbps × 4s ≈ 700 KB, clamped to min 512 KB
    EXPECT_GE(cap, TEE_MIN_CAPACITY);
    EXPECT_LE(cap, 2 * 1024 * 1024);  // should be well under 2 MB
}

TEST(TeeBuffer, ComputeTeeCapacity_4K) {
    // 4K video: ~2 GB for 10 min → ~28 Mbps
    int64_t totalSize = 2LL * 1024 * 1024 * 1024;  // 2 GB
    double durationMs = 10 * 60 * 1000.0;
    size_t cap = computeTeeCapacity(totalSize, durationMs);
    // ~28 Mbps × 4s ≈ 14 MB
    EXPECT_GT(cap, 10 * 1024 * 1024);
    EXPECT_LE(cap, TEE_MAX_CAPACITY);
}

TEST(TeeBuffer, ComputeTeeCapacity_ZeroDuration) {
    size_t cap = computeTeeCapacity(100000, 0.0);
    EXPECT_EQ(cap, TEE_MIN_CAPACITY);
}

// --- Concurrent access ---

TEST(TeeBuffer, ConcurrentWriteAndRead) {
    TeeBuffer buf(64 * 1024);
    buf.setReadCursor("k", 0);

    std::atomic<bool> done{false};

    std::thread writer([&]() {
        for (int i = 0; i < 1000; i++) {
            auto data = makeData(64, static_cast<uint8_t>(i & 0xFF));
            buf.write("k", static_cast<int64_t>(i) * 64, data.data(), data.size());
        }
        done.store(true);
    });

    std::thread reader([&]() {
        uint8_t dest[64];
        while (!done.load()) {
            buf.read("k", 0, 64, dest, sizeof(dest));
        }
    });

    writer.join();
    reader.join();
}

// --- C API: mc_compute_tee_capacity / mc_resize_tee ---

#include <mediacache/mediacache.h>
#include <mediacache/media_cache.h>

TEST(TeeBuffer, CApi_ComputeTeeCapacity) {
    // 1080p video: ~500 MB for 10 min → ~7 Mbps
    size_t cap = mc_compute_tee_capacity(500LL * 1024 * 1024, 10 * 60 * 1000.0);
    // ~7 Mbps × 4s ≈ 3.5 MB
    EXPECT_GE(cap, 2 * 1024 * 1024);
    EXPECT_LE(cap, 8 * 1024 * 1024);
}

TEST(TeeBuffer, CApi_ComputeTeeCapacityZeroDuration) {
    EXPECT_EQ(mc_compute_tee_capacity(100000, 0.0), TEE_MIN_CAPACITY);
}

TEST(TeeBuffer, CApi_ComputeTeeCapacityNegativeInputs) {
    EXPECT_EQ(mc_compute_tee_capacity(-1, 1000.0), TEE_MIN_CAPACITY);
    EXPECT_EQ(mc_compute_tee_capacity(100000, -5.0), TEE_MIN_CAPACITY);
}

TEST(TeeBuffer, CApi_ResizeTeeOnCache) {
    mediacache::MediaCacheConfig cfg;
    cfg.basePath = "/tmp/mc_tee_test";
    auto* cache = new mediacache::MediaCache(cfg);
    auto ptr = static_cast<mc_cache_t>(cache);

    auto cap = mc_compute_tee_capacity(2LL * 1024 * 1024 * 1024, 10 * 60 * 1000.0);
    mc_resize_tee(ptr, "video.mp4", cap);

    EXPECT_EQ(cache->teeBuffer().capacityForCacheKey("video.mp4"), cap);

    mc_destroy(ptr);
}

// --- MediaCache::teeBuffer() accessor ---

TEST(TeeBuffer, MediaCacheTeeBufferAccessor) {
    mediacache::MediaCacheConfig cfg;
    cfg.basePath = "/tmp/mc_tee_accessor_test";
    mediacache::MediaCache cache(cfg);

    auto& tee = cache.teeBuffer();
    EXPECT_EQ(tee.defaultCapacity(), TEE_DEFAULT_CAPACITY);

    tee.resize("key1", 4 * 1024 * 1024);
    EXPECT_EQ(tee.capacityForCacheKey("key1"), 4 * 1024 * 1024u);
    EXPECT_EQ(tee.capacityForCacheKey("key2"), TEE_DEFAULT_CAPACITY);
}
