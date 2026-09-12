#pragma once
#include <vector>
#include <cstdint>
#include <string>

namespace mediacache {

struct ByteRange {
    int64_t fromBytes;
    int64_t toBytes;  // exclusive
};

class RangeMap {
public:
    void add(int64_t fromBytes, int64_t toBytes);
    void remove(int64_t fromBytes, int64_t toBytes);
    bool contains(int64_t fromBytes, int64_t toBytes) const;
    bool overlaps(int64_t fromBytes, int64_t toBytes) const;
    std::vector<ByteRange> getMissing(int64_t fromBytes, int64_t toBytes) const;
    std::vector<ByteRange> getAll() const;
    int64_t getTotalBytes() const;
    double getPercent(int64_t totalSize) const;
    bool empty() const;

    std::string toJSON() const;
    static RangeMap fromJSON(const std::string& json);

private:
    std::vector<ByteRange> ranges_;
};

}  // namespace mediacache
