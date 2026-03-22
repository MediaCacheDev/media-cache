#include <mediacache/blocking_reader.h>

namespace mediacache {

BlockingReader::BlockingReader(RangeStore& store)
    : store_(store) {}

bool BlockingReader::waitForRange(const std::string& key, int64_t start, int64_t end,
                                  std::chrono::milliseconds timeout) {
    if (store_.getRangeMap(key).contains(start, end))
        return true;

    std::unique_lock<std::mutex> lock(mutex_);
    return cv_.wait_for(lock, timeout, [&]() {
        return store_.getRangeMap(key).contains(start, end);
    });
}

std::optional<std::vector<uint8_t>> BlockingReader::readBlocking(
    const std::string& key, int64_t start, int64_t end,
    std::chrono::milliseconds timeout) {

    auto result = store_.readRange(key, start, end);
    if (result.has_value()) return result;

    if (!waitForRange(key, start, end, timeout))
        return std::nullopt;

    return store_.readRange(key, start, end);
}

int BlockingReader::readBlockingInto(
    const std::string& key, int64_t start, int64_t end,
    uint8_t* dest, size_t destSize,
    std::chrono::milliseconds timeout) {

    int result = store_.readRangeInto(key, start, end, dest, destSize);
    if (result >= 0) return result;

    if (!waitForRange(key, start, end, timeout))
        return -1;

    return store_.readRangeInto(key, start, end, dest, destSize);
}

void BlockingReader::notifyDataAvailable() {
    cv_.notify_all();
}

}  // namespace mediacache
