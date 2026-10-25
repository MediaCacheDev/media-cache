#pragma once
#include <string>
#include "logging.h"
#include <cstdint>
#include <cstring>
#include <mutex>
#include <unordered_map>
#include <vector>
#include <algorithm>

namespace mediacache {

constexpr size_t TEE_MIN_CAPACITY  = 512 * 1024;           // 512 KB
constexpr size_t TEE_MAX_CAPACITY  = 32 * 1024 * 1024;     // 32 MB
constexpr size_t TEE_DEFAULT_CAPACITY = 2 * 1024 * 1024;   // 2 MB
constexpr double TEE_DEFAULT_SECONDS  = 4.0;

/// Compute ideal tee buffer capacity from video bitrate.
/// Returns a byte count clamped to [minCap, maxCap].
inline size_t computeTeeCapacity(int64_t totalSize, double durationMs,
                                 double teeSeconds = TEE_DEFAULT_SECONDS,
                                 size_t minCap = TEE_MIN_CAPACITY,
                                 size_t maxCap = TEE_MAX_CAPACITY) {
    if (durationMs <= 0 || totalSize <= 0) return minCap;
    double bytesPerMs = static_cast<double>(totalSize) / durationMs;
    auto ideal = static_cast<size_t>(bytesPerMs * teeSeconds * 1000.0 + 0.5);
    return std::max(minCap, std::min(maxCap, ideal));
}

// Per-key in-memory buffer that holds recently-arrived network data near the
// active playback position. DownloadManager writes here alongside RangeStore;
// BlockingReader checks here first to avoid a disk round-trip on fresh data.
//
// Only data within a "hot zone" (near the read cursor) is buffered. Background
// downloads that are far from the playback position bypass the buffer entirely.
//
// Each key may have an independently-sized capacity (see resize()).  The
// defaultCapacity is used for keys that have not been explicitly resized.
class TeeBuffer {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    explicit TeeBuffer(size_t defaultCapacity = TEE_DEFAULT_CAPACITY);

    /// Change the capacity for a specific key.
    /// Existing buffered data is preserved up to the new capacity.
    void resize(const std::string& cacheKey, size_t newCapacity);

    // Called by BlockingReader to indicate the current playback read position.
    // Updates the hot zone to [offset, offset + capacity).
    void setReadCursor(const std::string& cacheKey, int64_t offset);

    // Called by DownloadManager's onChunk. Returns true if data was within the
    // hot zone and was buffered. Data outside the hot zone is silently ignored.
    bool write(const std::string& cacheKey, int64_t offset, const uint8_t* data, size_t len);

    // Called by BlockingReader before falling back to RangeStore.
    // Copies data into dest. Returns bytes copied, or -1 if the requested
    // range is not fully contained in the buffer.
    int read(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
             uint8_t* dest, size_t destSize);

    // Variant that returns a vector (used by readBlocking).
    // Returns nullopt if the range is not fully in the buffer.
    bool readInto(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
                  std::vector<uint8_t>& out);

    // Remove buffer for a key (on session destroy).
    void clear(const std::string& cacheKey);

    size_t defaultCapacity() const { return defaultCapacity_; }

    /// Get current capacity for a key (or default if key not yet seen).
    size_t capacityForCacheKey(const std::string& cacheKey) const;

private:

    log::Logger log_;
    struct KeyBuffer {
        std::vector<uint8_t> data;
        size_t  capacity = 0;  // per-key capacity (0 = use default)
        int64_t hotStart = 0;  // byte offset of the fromBytes of the hot zone
        int64_t bufStart = 0;  // byte offset corresponding to data[0]
        size_t  bufLen = 0;    // valid bytes in data[]
    };

    size_t effectiveCapacity(const KeyBuffer& kb) const {
        return (kb.capacity > 0) ? kb.capacity : defaultCapacity_;
    }

    size_t defaultCapacity_;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, KeyBuffer> buffers_;
};

}  // namespace mediacache
