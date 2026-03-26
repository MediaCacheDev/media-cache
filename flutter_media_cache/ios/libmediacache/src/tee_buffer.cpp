#include <mediacache/tee_buffer.h>
#include <algorithm>

namespace mediacache {

TeeBuffer::TeeBuffer(size_t capacityPerKey)
    : capacity_(capacityPerKey) {}

void TeeBuffer::setReadCursor(const std::string& key, int64_t offset) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto& kb = buffers_[key];
    kb.hotStart = offset;

    if (kb.data.empty()) {
        kb.data.resize(capacity_);
    }

    // If read cursor has moved past all buffered data, reset the buffer
    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);
    if (offset >= bufEnd && kb.bufLen > 0) {
        kb.bufStart = offset;
        kb.bufLen = 0;
    }

    // If read cursor is before buffer start, we can't rewind — just trim
    // anything before the cursor since it's already been consumed
    if (offset > kb.bufStart && kb.bufLen > 0) {
        size_t skip = static_cast<size_t>(offset - kb.bufStart);
        if (skip >= kb.bufLen) {
            kb.bufStart = offset;
            kb.bufLen = 0;
        } else {
            std::memmove(kb.data.data(), kb.data.data() + skip, kb.bufLen - skip);
            kb.bufStart += static_cast<int64_t>(skip);
            kb.bufLen -= skip;
        }
    }
}

bool TeeBuffer::write(const std::string& key, int64_t offset, const uint8_t* data, size_t len) {
    if (!data || len == 0) return false;

    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(key);
    if (it == buffers_.end()) return false;

    auto& kb = it->second;
    if (kb.data.empty()) return false;

    // Check if this write is within the hot zone [hotStart, hotStart + capacity)
    int64_t hotEnd = kb.hotStart + static_cast<int64_t>(capacity_);
    int64_t writeEnd = offset + static_cast<int64_t>(len);

    if (offset >= hotEnd || writeEnd <= kb.hotStart) {
        return false;  // entirely outside hot zone
    }

    // Clip to hot zone
    int64_t clippedStart = std::max(offset, kb.hotStart);
    int64_t clippedEnd = std::min(writeEnd, hotEnd);
    size_t clipOffset = static_cast<size_t>(clippedStart - offset);
    size_t clipLen = static_cast<size_t>(clippedEnd - clippedStart);

    // If buffer is empty, start fresh
    if (kb.bufLen == 0) {
        kb.bufStart = clippedStart;
        size_t toCopy = std::min(clipLen, capacity_);
        std::memcpy(kb.data.data(), data + clipOffset, toCopy);
        kb.bufLen = toCopy;
        return true;
    }

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);

    // Only append contiguous or overlapping data
    if (clippedStart > bufEnd) {
        // Gap — reset buffer to this new position
        kb.bufStart = clippedStart;
        kb.bufLen = 0;
        bufEnd = clippedStart;
    }

    if (clippedEnd <= bufEnd) {
        return true;  // already have this data
    }

    // Append new bytes
    int64_t newStart = std::max(clippedStart, bufEnd);
    size_t appendOffset = static_cast<size_t>(newStart - offset);
    size_t appendLen = static_cast<size_t>(clippedEnd - newStart);
    size_t spaceUsed = kb.bufLen;
    size_t spaceNeeded = spaceUsed + appendLen;

    if (spaceNeeded > capacity_) {
        // Evict from the front to make room
        size_t evict = spaceNeeded - capacity_;
        if (evict >= kb.bufLen) {
            kb.bufStart = newStart;
            kb.bufLen = 0;
            spaceUsed = 0;
        } else {
            std::memmove(kb.data.data(), kb.data.data() + evict, kb.bufLen - evict);
            kb.bufStart += static_cast<int64_t>(evict);
            kb.bufLen -= evict;
            spaceUsed = kb.bufLen;
        }
    }

    std::memcpy(kb.data.data() + spaceUsed, data + appendOffset, appendLen);
    kb.bufLen = spaceUsed + appendLen;
    return true;
}

int TeeBuffer::read(const std::string& key, int64_t start, int64_t end,
                    uint8_t* dest, size_t destSize) {
    if (!dest || start >= end) return -1;

    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(key);
    if (it == buffers_.end()) return -1;

    auto& kb = it->second;
    if (kb.bufLen == 0) return -1;

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);
    if (start < kb.bufStart || end > bufEnd) return -1;

    size_t offset = static_cast<size_t>(start - kb.bufStart);
    size_t len = static_cast<size_t>(end - start);
    if (len > destSize) return -1;

    std::memcpy(dest, kb.data.data() + offset, len);
    return static_cast<int>(len);
}

bool TeeBuffer::readInto(const std::string& key, int64_t start, int64_t end,
                         std::vector<uint8_t>& out) {
    if (start >= end) return false;

    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(key);
    if (it == buffers_.end()) return false;

    auto& kb = it->second;
    if (kb.bufLen == 0) return false;

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);
    if (start < kb.bufStart || end > bufEnd) return false;

    size_t offset = static_cast<size_t>(start - kb.bufStart);
    size_t len = static_cast<size_t>(end - start);

    out.assign(kb.data.data() + offset, kb.data.data() + offset + len);
    return true;
}

void TeeBuffer::clear(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    buffers_.erase(key);
}

}  // namespace mediacache
