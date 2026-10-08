#include <mediacache/tee_buffer.h>
#include <cstring>
#include <cstdint>
#include <algorithm>

namespace mediacache {

TeeBuffer::TeeBuffer(size_t defaultCapacity)
    : defaultCapacity_(std::max(TEE_MIN_CAPACITY,
                                std::min(TEE_MAX_CAPACITY, defaultCapacity))) {}

void TeeBuffer::resize(const std::string& cacheKey, size_t newCapacity) {
    size_t clamped = std::max(TEE_MIN_CAPACITY, std::min(TEE_MAX_CAPACITY, newCapacity));
    std::lock_guard<std::mutex> lock(mutex_);
    auto& kb = buffers_[cacheKey];

    if (kb.capacity == clamped) return;
    kb.capacity = clamped;

    if (kb.data.empty()) {
        kb.data.resize(clamped);
        return;
    }

    // Shrink if needed: keep the tail (most recent data)
    if (kb.bufLen > clamped) {
        size_t skip = kb.bufLen - clamped;
        std::memmove(kb.data.data(), kb.data.data() + skip, clamped);
        kb.bufStart += static_cast<int64_t>(skip);
        kb.bufLen = clamped;
    }
    kb.data.resize(clamped);
}

size_t TeeBuffer::capacityForCacheKey(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(cacheKey);
    if (it == buffers_.end()) return defaultCapacity_;
    return effectiveCapacity(it->second);
}

void TeeBuffer::setReadCursor(const std::string& cacheKey, int64_t offset) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto& kb = buffers_[cacheKey];
    kb.hotStart = offset;

    size_t cap = effectiveCapacity(kb);
    if (kb.data.empty()) {
        kb.data.resize(cap);
    }

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);
    if (offset >= bufEnd && kb.bufLen > 0) {
        kb.bufStart = offset;
        kb.bufLen = 0;
    }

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

bool TeeBuffer::write(const std::string& cacheKey, int64_t offset, const uint8_t* data, size_t len) {
    if (!data || len == 0) return false;

    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(cacheKey);
    if (it == buffers_.end()) return false;

    auto& kb = it->second;
    size_t cap = effectiveCapacity(kb);
    if (kb.data.empty()) return false;

    int64_t hotEnd = kb.hotStart + static_cast<int64_t>(cap);
    int64_t writeEnd = offset + static_cast<int64_t>(len);

    if (offset >= hotEnd || writeEnd <= kb.hotStart) {
        return false;
    }

    int64_t clippedStart = std::max(offset, kb.hotStart);
    int64_t clippedEnd = std::min(writeEnd, hotEnd);
    size_t clipOffset = static_cast<size_t>(clippedStart - offset);
    size_t clipLen = static_cast<size_t>(clippedEnd - clippedStart);

    if (kb.bufLen == 0) {
        kb.bufStart = clippedStart;
        size_t toCopy = std::min(clipLen, cap);
        std::memcpy(kb.data.data(), data + clipOffset, toCopy);
        kb.bufLen = toCopy;
        return true;
    }

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);

    if (clippedStart > bufEnd) {
        kb.bufStart = clippedStart;
        kb.bufLen = 0;
        bufEnd = clippedStart;
    }

    if (clippedEnd <= bufEnd) {
        return true;
    }

    int64_t newStart = std::max(clippedStart, bufEnd);
    size_t appendOffset = static_cast<size_t>(newStart - offset);
    size_t appendLen = static_cast<size_t>(clippedEnd - newStart);
    size_t spaceUsed = kb.bufLen;
    size_t spaceNeeded = spaceUsed + appendLen;

    if (spaceNeeded > cap) {
        size_t evict = spaceNeeded - cap;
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

int TeeBuffer::read(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
                    uint8_t* dest, size_t destSize) {
    if (!dest || fromBytes >= toBytes) return -1;

    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(cacheKey);
    if (it == buffers_.end()) return -1;

    auto& kb = it->second;
    if (kb.bufLen == 0) return -1;

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);
    if (fromBytes < kb.bufStart || toBytes > bufEnd) return -1;

    size_t offset = static_cast<size_t>(fromBytes - kb.bufStart);
    size_t readLen = static_cast<size_t>(toBytes - fromBytes);
    if (readLen > destSize) return -1;

    std::memcpy(dest, kb.data.data() + offset, readLen);
    return static_cast<int>(readLen);
}

bool TeeBuffer::readInto(const std::string& cacheKey, int64_t fromBytes, int64_t toBytes,
                         std::vector<uint8_t>& out) {
    if (fromBytes >= toBytes) return false;

    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(cacheKey);
    if (it == buffers_.end()) return false;

    auto& kb = it->second;
    if (kb.bufLen == 0) return false;

    int64_t bufEnd = kb.bufStart + static_cast<int64_t>(kb.bufLen);
    if (fromBytes < kb.bufStart || toBytes > bufEnd) return false;

    size_t offset = static_cast<size_t>(fromBytes - kb.bufStart);
    size_t readLen = static_cast<size_t>(toBytes - fromBytes);

    out.assign(kb.data.data() + offset, kb.data.data() + offset + readLen);
    return true;
}

void TeeBuffer::clear(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    buffers_.erase(cacheKey);
}

}  // namespace mediacache
