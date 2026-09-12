#include <mediacache/range_map.h>
#include <cstdint>
#include <nlohmann/json.hpp>
#include <algorithm>

namespace mediacache {

void RangeMap::add(int64_t fromBytes, int64_t toBytes) {
    if (fromBytes >= toBytes) return;

    // Find the first range whose toBytes >= fromBytes (could be merged)
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), fromBytes,
        [](const ByteRange& r, int64_t val) { return r.toBytes < val; });

    int64_t newStart = fromBytes;
    int64_t newEnd = toBytes;

    // Merge with all overlapping or adjacent ranges
    auto merge_end = it;
    while (merge_end != ranges_.end() && merge_end->fromBytes <= newEnd) {
        newStart = std::min(newStart, merge_end->fromBytes);
        newEnd = std::max(newEnd, merge_end->toBytes);
        ++merge_end;
    }

    // Replace the merged ranges with the single union range
    auto inserted = ranges_.erase(it, merge_end);
    ranges_.insert(inserted, ByteRange{newStart, newEnd});
}

void RangeMap::remove(int64_t fromBytes, int64_t toBytes) {
    if (fromBytes >= toBytes) return;

    // Find first range whose toBytes > fromBytes
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), fromBytes,
        [](const ByteRange& r, int64_t val) { return r.toBytes <= val; });

    std::vector<ByteRange> toInsert;

    while (it != ranges_.end() && it->fromBytes < toBytes) {
        if (it->fromBytes < fromBytes) {
            // Left fragment survives
            toInsert.push_back(ByteRange{it->fromBytes, fromBytes});
        }
        if (it->toBytes > toBytes) {
            // Right fragment survives
            toInsert.push_back(ByteRange{toBytes, it->toBytes});
        }
        it = ranges_.erase(it);
    }

    // Insert surviving fragments back in sorted position
    for (auto& frag : toInsert) {
        auto pos = std::lower_bound(
            ranges_.begin(), ranges_.end(), frag.fromBytes,
            [](const ByteRange& r, int64_t val) { return r.fromBytes < val; });
        ranges_.insert(pos, frag);
    }
}

bool RangeMap::contains(int64_t fromBytes, int64_t toBytes) const {
    if (fromBytes >= toBytes) return true;

    // Find first range whose toBytes > fromBytes
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), fromBytes,
        [](const ByteRange& r, int64_t val) { return r.toBytes <= val; });

    int64_t cursor = fromBytes;
    while (it != ranges_.end() && it->fromBytes <= cursor) {
        cursor = it->toBytes;
        if (cursor >= toBytes) return true;
        ++it;
    }
    return false;
}

bool RangeMap::overlaps(int64_t fromBytes, int64_t toBytes) const {
    if (fromBytes >= toBytes) return false;

    // Find first range whose toBytes > fromBytes
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), fromBytes,
        [](const ByteRange& r, int64_t val) { return r.toBytes <= val; });

    return it != ranges_.end() && it->fromBytes < toBytes;
}

std::vector<ByteRange> RangeMap::getMissing(int64_t fromBytes, int64_t toBytes) const {
    if (fromBytes >= toBytes) return {};

    std::vector<ByteRange> missing;

    // Find first range whose toBytes > fromBytes
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), fromBytes,
        [](const ByteRange& r, int64_t val) { return r.toBytes <= val; });

    int64_t cursor = fromBytes;
    while (it != ranges_.end() && it->fromBytes < toBytes) {
        if (it->fromBytes > cursor) {
            missing.push_back(ByteRange{cursor, std::min(it->fromBytes, toBytes)});
        }
        cursor = std::max(cursor, it->toBytes);
        ++it;
    }

    if (cursor < toBytes) {
        missing.push_back(ByteRange{cursor, toBytes});
    }

    return missing;
}

std::vector<ByteRange> RangeMap::getAll() const {
    return ranges_;
}

int64_t RangeMap::getTotalBytes() const {
    int64_t total = 0;
    for (const auto& r : ranges_) {
        total += r.toBytes - r.fromBytes;
    }
    return total;
}

double RangeMap::getPercent(int64_t totalSize) const {
    if (totalSize <= 0) return 0.0;
    return static_cast<double>(getTotalBytes()) / static_cast<double>(totalSize) * 100.0;
}

bool RangeMap::empty() const {
    return ranges_.empty();
}

std::string RangeMap::toJSON() const {
    nlohmann::json j = nlohmann::json::array();
    for (const auto& r : ranges_) {
        j.push_back({r.fromBytes, r.toBytes});
    }
    return j.dump();
}

RangeMap RangeMap::fromJSON(const std::string& json) {
    RangeMap map;
    auto j = nlohmann::json::parse(json);
    for (const auto& pair : j) {
        map.ranges_.push_back(ByteRange{pair[0].get<int64_t>(), pair[1].get<int64_t>()});
    }
    return map;
}

}  // namespace mediacache
