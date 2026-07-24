#pragma once
#include "range_store.h"
#include "tee_buffer.h"
#include <mutex>
#include <condition_variable>
#include <chrono>
#include <optional>
#include <vector>

namespace mediacache {

class BlockingReader {
public:
    BlockingReader(RangeStore& store, TeeBuffer& teeBuffer);

    std::optional<std::vector<uint8_t>> readBlocking(
        const std::string& key, int64_t start, int64_t end,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000)
    );

    // Zero-copy: blocks until range is available, then copies via mmap into dest.
    // Returns bytes copied, or -1 on timeout / range unavailable.
    int readBlockingInto(
        const std::string& key, int64_t start, int64_t end,
        uint8_t* dest, size_t destSize,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000)
    );

    void notifyDataAvailable();

private:
    RangeStore& store_;
    TeeBuffer& teeBuffer_;
    std::mutex mutex_;
    std::condition_variable cv_;

    bool waitForRange(const std::string& key, int64_t start, int64_t end,
                      std::chrono::milliseconds timeout);
};

}  // namespace mediacache
