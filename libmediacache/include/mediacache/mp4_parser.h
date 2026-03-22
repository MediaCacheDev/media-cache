#pragma once
#include <vector>
#include <cstdint>
#include <optional>
#include <string>

namespace mediacache {

struct Mp4Box {
    std::string type;       // "ftyp", "moov", "mdat", etc.
    int64_t offset;
    int64_t size;
};

struct KeyframeEntry {
    int sampleIndex;
    double timeMs;
    int64_t byteOffset;
};

struct Mp4TrackInfo {
    int timescale = 0;
    int64_t duration = 0;
    int sampleCount = 0;
    std::vector<KeyframeEntry> keyframes;
    std::vector<int> sampleSizes;
    std::vector<int64_t> chunkOffsets;
};

struct Mp4Layout {
    std::optional<Mp4Box> ftyp;
    std::optional<Mp4Box> moov;
    std::optional<Mp4Box> mdat;
    std::vector<Mp4Box> boxes;
    bool moovFirst = false;
};

Mp4Layout detectLayout(const uint8_t* data, size_t length);
bool isFastStart(const uint8_t* data, size_t length);
std::vector<Mp4TrackInfo> parseMoov(const uint8_t* moovData, size_t length);
std::optional<KeyframeEntry> findNearestKeyframe(const std::vector<Mp4TrackInfo>& tracks, double timeMs);

}  // namespace mediacache
