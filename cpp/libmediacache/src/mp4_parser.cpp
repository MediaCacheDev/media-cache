#include <mediacache/mp4_parser.h>
#include <cstdint>
#include <algorithm>
#include <cstring>
#include <cmath>

namespace mediacache {

static uint32_t readU32BE(const uint8_t* p) {
    return (static_cast<uint32_t>(p[0]) << 24) |
           (static_cast<uint32_t>(p[1]) << 16) |
           (static_cast<uint32_t>(p[2]) << 8) |
            static_cast<uint32_t>(p[3]);
}

static uint64_t readU64BE(const uint8_t* p) {
    return (static_cast<uint64_t>(readU32BE(p)) << 32) |
            static_cast<uint64_t>(readU32BE(p + 4));
}

Mp4Layout detectLayout(const uint8_t* data, size_t length) {
    Mp4Layout layout;
    if (!data || length < 8) return layout;

    int64_t offset = 0;
    int64_t moovOffset = -1;
    int64_t mdatOffset = -1;

    while (offset + 8 <= static_cast<int64_t>(length)) {
        uint32_t size32 = readU32BE(data + offset);
        std::string type(reinterpret_cast<const char*>(data + offset + 4), 4);

        int64_t boxSize;
        if (size32 == 1) {
            if (offset + 16 > static_cast<int64_t>(length)) break;
            boxSize = static_cast<int64_t>(readU64BE(data + offset + 8));
            if (boxSize < 16) break;
        } else if (size32 == 0) {
            boxSize = static_cast<int64_t>(length) - offset;
        } else {
            boxSize = size32;
            if (boxSize < 8) break;
        }

        Mp4Box box{type, offset, boxSize};
        layout.boxes.push_back(box);

        if (type == "ftyp") layout.ftyp = box;
        else if (type == "moov") { layout.moov = box; moovOffset = offset; }
        else if (type == "mdat") { layout.mdat = box; mdatOffset = offset; }

        offset += boxSize;
    }

    if (moovOffset >= 0 && mdatOffset >= 0) {
        layout.moovFirst = (moovOffset < mdatOffset);
    }

    return layout;
}

bool isFastStart(const uint8_t* data, size_t length) {
    auto layout = detectLayout(data, length);
    return layout.moovFirst;
}

struct BoxReader {
    const uint8_t* data;
    size_t length;

    struct SubBox {
        std::string type;
        const uint8_t* data;
        size_t headerSize;
        size_t totalSize;
        size_t contentSize() const { return totalSize - headerSize; }
        const uint8_t* content() const { return data + headerSize; }
    };

    std::vector<SubBox> scan() const {
        std::vector<SubBox> boxes;
        size_t offset = 0;
        while (offset + 8 <= length) {
            uint32_t size32 = readU32BE(data + offset);
            std::string type(reinterpret_cast<const char*>(data + offset + 4), 4);

            size_t boxSize;
            size_t headerSize = 8;
            if (size32 == 1) {
                if (offset + 16 > length) break;
                boxSize = static_cast<size_t>(readU64BE(data + offset + 8));
                headerSize = 16;
                if (boxSize < 16) break;
            } else if (size32 == 0) {
                boxSize = length - offset;
            } else {
                boxSize = size32;
                if (boxSize < 8) break;
            }

            if (offset + boxSize > length) boxSize = length - offset;
            boxes.push_back({type, data + offset, headerSize, boxSize});
            offset += boxSize;
        }
        return boxes;
    }
};

static BoxReader childReader(const BoxReader::SubBox& parent) {
    return BoxReader{parent.content(), parent.contentSize()};
}

static void parseTrack(const BoxReader::SubBox& trakBox, Mp4TrackInfo& track) {
    auto trakChildren = childReader(trakBox).scan();

    for (const auto& child : trakChildren) {
        if (child.type == "mdia") {
            auto mdiaChildren = childReader(child).scan();
            for (const auto& mdiaChild : mdiaChildren) {
                if (mdiaChild.type == "mdhd") {
                    // mdhd is a FullBox: version(1) + flags(3) + data
                    if (mdiaChild.contentSize() < 4) continue;
                    uint8_t version = mdiaChild.content()[0];
                    const uint8_t* p = mdiaChild.content() + 4;
                    size_t remaining = mdiaChild.contentSize() - 4;

                    if (version == 0) {
                        if (remaining < 12) continue;
                        // skip creation_time(4) + modification_time(4)
                        track.timescale = static_cast<int>(readU32BE(p + 8));
                        if (remaining >= 16) {
                            track.duration = static_cast<int64_t>(readU32BE(p + 12));
                        }
                    } else {
                        if (remaining < 20) continue;
                        // skip creation_time(8) + modification_time(8)
                        track.timescale = static_cast<int>(readU32BE(p + 16));
                        if (remaining >= 28) {
                            track.duration = static_cast<int64_t>(readU64BE(p + 20));
                        }
                    }
                }

                if (mdiaChild.type == "minf") {
                    auto minfChildren = childReader(mdiaChild).scan();
                    for (const auto& minfChild : minfChildren) {
                        if (minfChild.type == "stbl") {
                            auto stblChildren = childReader(minfChild).scan();
                            for (const auto& stblChild : stblChildren) {
                                if (stblChild.type == "stsz") {
                                    // FullBox: version(1)+flags(3), sample_size(4), sample_count(4), then per-sample sizes
                                    if (stblChild.contentSize() < 12) continue;
                                    const uint8_t* sp = stblChild.content() + 4; // skip version+flags
                                    uint32_t defaultSize = readU32BE(sp);
                                    uint32_t count = readU32BE(sp + 4);
                                    track.sampleCount = static_cast<int>(count);

                                    if (defaultSize == 0) {
                                        const uint8_t* entries = sp + 8;
                                        size_t avail = stblChild.contentSize() - 12;
                                        for (uint32_t i = 0; i < count && (i + 1) * 4 <= avail; i++) {
                                            track.sampleSizes.push_back(static_cast<int>(readU32BE(entries + i * 4)));
                                        }
                                    } else {
                                        for (uint32_t i = 0; i < count; i++) {
                                            track.sampleSizes.push_back(static_cast<int>(defaultSize));
                                        }
                                    }
                                }

                                if (stblChild.type == "stss") {
                                    // Sync sample box: FullBox + entry_count(4) + entries(4 each)
                                    if (stblChild.contentSize() < 8) continue;
                                    const uint8_t* sp = stblChild.content() + 4;
                                    uint32_t count = readU32BE(sp);
                                    const uint8_t* entries = sp + 4;
                                    size_t avail = stblChild.contentSize() - 8;
                                    for (uint32_t i = 0; i < count && (i + 1) * 4 <= avail; i++) {
                                        int sampleNum = static_cast<int>(readU32BE(entries + i * 4));
                                        KeyframeEntry kf;
                                        kf.sampleIndex = sampleNum;
                                        kf.timeMs = 0;
                                        kf.byteOffset = 0;
                                        track.keyframes.push_back(kf);
                                    }
                                }

                                if (stblChild.type == "stco") {
                                    // Chunk offset box (32-bit): FullBox + entry_count(4) + entries(4 each)
                                    if (stblChild.contentSize() < 8) continue;
                                    const uint8_t* sp = stblChild.content() + 4;
                                    uint32_t count = readU32BE(sp);
                                    const uint8_t* entries = sp + 4;
                                    size_t avail = stblChild.contentSize() - 8;
                                    for (uint32_t i = 0; i < count && (i + 1) * 4 <= avail; i++) {
                                        track.chunkOffsets.push_back(static_cast<int64_t>(readU32BE(entries + i * 4)));
                                    }
                                }

                                if (stblChild.type == "co64") {
                                    // Chunk offset box (64-bit): FullBox + entry_count(4) + entries(8 each)
                                    if (stblChild.contentSize() < 8) continue;
                                    const uint8_t* sp = stblChild.content() + 4;
                                    uint32_t count = readU32BE(sp);
                                    const uint8_t* entries = sp + 4;
                                    size_t avail = stblChild.contentSize() - 8;
                                    for (uint32_t i = 0; i < count && (i + 1) * 8 <= avail; i++) {
                                        track.chunkOffsets.push_back(static_cast<int64_t>(readU64BE(entries + i * 8)));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Compute keyframe times from timescale and sample sizes
    if (track.timescale > 0 && !track.keyframes.empty() && !track.sampleSizes.empty()) {
        // Approximate: assume constant sample duration = duration / sampleCount
        double sampleDurationMs = 0;
        if (track.sampleCount > 0) {
            sampleDurationMs = (static_cast<double>(track.duration) / track.timescale * 1000.0) / track.sampleCount;
        }

        int64_t byteAccum = 0;
        std::vector<int64_t> sampleByteOffsets(track.sampleSizes.size());
        for (size_t i = 0; i < track.sampleSizes.size(); i++) {
            sampleByteOffsets[i] = byteAccum;
            byteAccum += track.sampleSizes[i];
        }

        for (auto& kf : track.keyframes) {
            int idx = kf.sampleIndex - 1; // 1-based to 0-based
            if (idx >= 0) {
                kf.timeMs = idx * sampleDurationMs;
                if (idx < static_cast<int>(sampleByteOffsets.size())) {
                    kf.byteOffset = sampleByteOffsets[idx];
                }
            }
        }
    }
}

std::vector<Mp4TrackInfo> parseMoov(const uint8_t* moovData, size_t length) {
    std::vector<Mp4TrackInfo> tracks;
    if (!moovData || length < 8) return tracks;

    BoxReader reader{moovData, length};
    auto topBoxes = reader.scan();

    for (const auto& top : topBoxes) {
        if (top.type == "moov") {
            auto moovChildren = childReader(top).scan();
            for (const auto& child : moovChildren) {
                if (child.type == "trak") {
                    Mp4TrackInfo track;
                    parseTrack(child, track);
                    tracks.push_back(std::move(track));
                }
            }
            return tracks;
        }
    }

    // If no wrapping moov box, treat moovData as the contents of a moov box
    auto moovChildren = reader.scan();
    for (const auto& child : moovChildren) {
        if (child.type == "trak") {
            Mp4TrackInfo track;
            parseTrack(child, track);
            tracks.push_back(std::move(track));
        }
    }

    return tracks;
}

std::optional<KeyframeEntry> findNearestKeyframe(const std::vector<Mp4TrackInfo>& tracks, double timeMs) {
    std::optional<KeyframeEntry> best;
    double bestDist = std::numeric_limits<double>::max();

    for (const auto& track : tracks) {
        if (track.keyframes.empty()) continue;
        for (const auto& kf : track.keyframes) {
            double dist = std::abs(kf.timeMs - timeMs);
            if (dist < bestDist) {
                bestDist = dist;
                best = kf;
            }
        }
        // Only use the first track with keyframes (assumed to be video)
        break;
    }

    return best;
}

}  // namespace mediacache
