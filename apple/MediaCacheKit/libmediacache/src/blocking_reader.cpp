#include <mediacache/blocking_reader.h>
#include <cstdint>

namespace mediacache {

BlockingReader::BlockingReader(RangeStore& store, TeeBuffer& teeBuffer)
    : store_(store), teeBuffer_(teeBuffer) {}

bool BlockingReader::waitForRange(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
                                  std::chrono::milliseconds timeout) {
    if (store_.getRangeMap(cacheKey).contains(fromBytes, toBytes))
        return true;

    std::unique_lock<std::mutex> lock(mutex_);
    return cv_.wait_for(lock, timeout, [&]() {
        return store_.getRangeMap(cacheKey).contains(fromBytes, toBytes);
    });
}

bool BlockingReader::waitForBuffered(SessionBuffer& buffer, int64_t fromBytes, int64_t toBytes,
                                     std::chrono::milliseconds timeout) {
    buffer.noteRead(fromBytes);
    std::unique_lock<std::mutex> lock(mutex_);
    return cv_.wait_for(lock, timeout, [&]() { return buffer.contains(fromBytes, toBytes); });
}

std::optional<std::vector<uint8_t>> BlockingReader::readBuffered(
    SessionBuffer& buffer, int64_t fromBytes, int64_t toBytes,
    std::chrono::milliseconds timeout) {
    if (!waitForBuffered(buffer, fromBytes, toBytes, timeout)) return std::nullopt;
    return buffer.read(fromBytes, toBytes);
}

int BlockingReader::readBufferedInto(
    SessionBuffer& buffer, int64_t fromBytes, int64_t toBytes,
    uint8_t* dest, size_t destSize,
    std::chrono::milliseconds timeout) {
    if (!waitForBuffered(buffer, fromBytes, toBytes, timeout)) return -1;
    return buffer.read(fromBytes, toBytes, dest, destSize);
}

std::optional<std::vector<uint8_t>> BlockingReader::readBlocking(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
    std::chrono::milliseconds timeout) {

    teeBuffer_.setReadCursor(cacheKey, fromBytes);

    // Try TeeBuffer first (in-memory, no disk I/O)
    std::vector<uint8_t> teeData;
    if (teeBuffer_.readInto(cacheKey, fromBytes, toBytes, teeData)) {
        return teeData;
    }

    // Fall back to disk
    auto result = store_.readRange(cacheKey, fromBytes, toBytes);
    if (result.has_value()) return result;

    if (!waitForRange(cacheKey, fromBytes, toBytes, timeout))
        return std::nullopt;

    // After waking, try TeeBuffer again (data may have arrived while waiting)
    if (teeBuffer_.readInto(cacheKey, fromBytes, toBytes, teeData)) {
        return teeData;
    }

    return store_.readRange(cacheKey, fromBytes, toBytes);
}

int BlockingReader::readBlockingInto(
    const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
    uint8_t* dest, size_t destSize,
    std::chrono::milliseconds timeout) {

    teeBuffer_.setReadCursor(cacheKey, fromBytes);

    // Try TeeBuffer first (in-memory, no disk I/O)
    int teeResult = teeBuffer_.read(cacheKey, fromBytes, toBytes, dest, destSize);
    if (teeResult >= 0) return teeResult;

    // Fall back to disk
    int result = store_.readRangeInto(cacheKey, fromBytes, toBytes, dest, destSize);
    if (result >= 0) return result;

    if (!waitForRange(cacheKey, fromBytes, toBytes, timeout))
        return -1;

    // After waking, try TeeBuffer again
    teeResult = teeBuffer_.read(cacheKey, fromBytes, toBytes, dest, destSize);
    if (teeResult >= 0) return teeResult;

    return store_.readRangeInto(cacheKey, fromBytes, toBytes, dest, destSize);
}

void BlockingReader::notifyDataAvailable() {
    // Taken and dropped so that a reader between checking its range and
    // starting to wait cannot miss this wake-up and sleep out its timeout.
    { std::lock_guard<std::mutex> lock(mutex_); }
    cv_.notify_all();
}

}  // namespace mediacache
