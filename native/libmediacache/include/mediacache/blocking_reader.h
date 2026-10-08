#pragma once
#include "range_store.h"
#include <cstdint>
#include "logging.h"
#include "session_buffer.h"
#include "tee_buffer.h"
#include <mutex>
#include <condition_variable>
#include <chrono>
#include <optional>
#include <vector>

namespace mediacache {

class BlockingReader {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    BlockingReader(RangeStore& store, TeeBuffer& teeBuffer);

    std::optional<std::vector<uint8_t>> readBlocking(
        const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000)
    );

    // Zero-copy: blocks until range is available, then copies via mmap into dest.
    // Returns bytes copied, or -1 on timeout / range unavailable.
    int readBlockingInto(
        const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
        uint8_t* dest, size_t destSize,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000)
    );

    /**
     * The reads of a network-only session: block until `buffer` holds the
     * range, never touching the store. The buffer is told where the reader is
     * first, so it fetches ahead of it.
     */
    std::optional<std::vector<uint8_t>> readBuffered(
        SessionBuffer& buffer, int64_t fromBytes, int64_t toBytes,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000)
    );
    int readBufferedInto(
        SessionBuffer& buffer, int64_t fromBytes, int64_t toBytes,
        uint8_t* dest, size_t destSize,
        std::chrono::milliseconds timeout = std::chrono::milliseconds(10000)
    );

    void notifyDataAvailable();

private:

    log::Logger log_;
    RangeStore& store_;
    TeeBuffer& teeBuffer_;
    std::mutex mutex_;
    std::condition_variable cv_;

    bool waitForRange(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
                      std::chrono::milliseconds timeout);
    bool waitForBuffered(SessionBuffer& buffer, int64_t fromBytes, int64_t toBytes,
                         std::chrono::milliseconds timeout);
};

}  // namespace mediacache
