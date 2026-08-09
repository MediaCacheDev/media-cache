#include <mediacache/range_map.h>
#include <cstdint>
#include <nlohmann/json.hpp>
#include <algorithm>

namespace mediacache {

void RangeMap::add(int64_t start, int64_t end) {
    if (start >= end) return;

    // Find the first range whose end >= start (could be merged)
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), start,
        [](const ByteRange& r, int64_t val) { return r.end < val; });

    int64_t newStart = start;
    int64_t newEnd = end;

    // Merge with all overlapping or adjacent ranges
    auto merge_end = it;
    while (merge_end != ranges_.end() && merge_end->start <= newEnd) {
        newStart = std::min(newStart, merge_end->start);
        newEnd = std::max(newEnd, merge_end->end);
        ++merge_end;
    }

    // Replace the merged ranges with the single union range
    auto inserted = ranges_.erase(it, merge_end);
    ranges_.insert(inserted, ByteRange{newStart, newEnd});
}

void RangeMap::remove(int64_t start, int64_t end) {
    if (start >= end) return;

    // Find first range whose end > start
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), start,
        [](const ByteRange& r, int64_t val) { return r.end <= val; });

    std::vector<ByteRange> toInsert;

    while (it != ranges_.end() && it->start < end) {
        if (it->start < start) {
            // Left fragment survives
            toInsert.push_back(ByteRange{it->start, start});
        }
        if (it->end > end) {
            // Right fragment survives
            toInsert.push_back(ByteRange{end, it->end});
        }
        it = ranges_.erase(it);
    }

    // Insert surviving fragments back in sorted position
    for (auto& frag : toInsert) {
        auto pos = std::lower_bound(
            ranges_.begin(), ranges_.end(), frag.start,
            [](const ByteRange& r, int64_t val) { return r.start < val; });
        ranges_.insert(pos, frag);
    }
}

bool RangeMap::contains(int64_t start, int64_t end) const {
    if (start >= end) return true;

    // Find first range whose end > start
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), start,
        [](const ByteRange& r, int64_t val) { return r.end <= val; });

    int64_t cursor = start;
    while (it != ranges_.end() && it->start <= cursor) {
        cursor = it->end;
        if (cursor >= end) return true;
        ++it;
    }
    return false;
}

bool RangeMap::overlaps(int64_t start, int64_t end) const {
    if (start >= end) return false;

    // Find first range whose end > start
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), start,
        [](const ByteRange& r, int64_t val) { return r.end <= val; });

    return it != ranges_.end() && it->start < end;
}

std::vector<ByteRange> RangeMap::getMissing(int64_t start, int64_t end) const {
    if (start >= end) return {};

    std::vector<ByteRange> missing;

    // Find first range whose end > start
    auto it = std::lower_bound(
        ranges_.begin(), ranges_.end(), start,
        [](const ByteRange& r, int64_t val) { return r.end <= val; });

    int64_t cursor = start;
    while (it != ranges_.end() && it->start < end) {
        if (it->start > cursor) {
            missing.push_back(ByteRange{cursor, std::min(it->start, end)});
        }
        cursor = std::max(cursor, it->end);
        ++it;
    }

    if (cursor < end) {
        missing.push_back(ByteRange{cursor, end});
    }

    return missing;
}

std::vector<ByteRange> RangeMap::getAll() const {
    return ranges_;
}

int64_t RangeMap::getTotalBytes() const {
    int64_t total = 0;
    for (const auto& r : ranges_) {
        total += r.end - r.start;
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
        j.push_back({r.start, r.end});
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
