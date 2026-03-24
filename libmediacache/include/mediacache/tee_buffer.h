#pragma once
#include <string>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <unordered_map>
#include <vector>

namespace mediacache {

// Per-key in-memory buffer that holds recently-arrived network data near the
// active playback position. DownloadManager writes here alongside RangeStore;
// BlockingReader checks here first to avoid a disk round-trip on fresh data.
//
// Only data within a "hot zone" (near the read cursor) is buffered. Background
// downloads that are far from the playback position bypass the buffer entirely.
class TeeBuffer {
public:
    explicit TeeBuffer(size_t capacityPerKey = 2 * 1024 * 1024);

    // Called by BlockingReader to indicate the current playback read position.
    // Updates the hot zone to [offset, offset + capacity).
    void setReadCursor(const std::string& key, int64_t offset);

    // Called by DownloadManager's onChunk. Returns true if data was within the
    // hot zone and was buffered. Data outside the hot zone is silently ignored.
    bool write(const std::string& key, int64_t offset, const uint8_t* data, size_t len);

    // Called by BlockingReader before falling back to RangeStore.
    // Copies data into dest. Returns bytes copied, or -1 if the requested
    // range is not fully contained in the buffer.
    int read(const std::string& key, int64_t start, int64_t end,
             uint8_t* dest, size_t destSize);

    // Variant that returns a vector (used by readBlocking).
    // Returns nullopt if the range is not fully in the buffer.
    bool readInto(const std::string& key, int64_t start, int64_t end,
                  std::vector<uint8_t>& out);

    // Remove buffer for a key (on session destroy).
    void clear(const std::string& key);

    size_t capacityPerKey() const { return capacity_; }

private:
    struct KeyBuffer {
        std::vector<uint8_t> data;
        int64_t hotStart = 0;   // byte offset of the start of the hot zone
        int64_t bufStart = 0;   // byte offset corresponding to data[0]
        size_t  bufLen = 0;     // valid bytes in data[]
    };

    size_t capacity_;
    std::mutex mutex_;
    std::unordered_map<std::string, KeyBuffer> buffers_;
};

}  // namespace mediacache
