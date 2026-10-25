#pragma once
#include <string>
#include <vector>
#include <optional>
#include <cstdint>

namespace mediacache {

struct HlsVariant {
    std::string uri;
    int bandwidth = 0;
    int width = 0;
    int height = 0;
    std::string codecs;
};

struct HlsSegment {
    std::string uri;
    double durationSeconds = 0;
    int sequenceNumber = 0;
    std::optional<std::string> encryptionKeyUri;
    std::optional<std::pair<int64_t, int64_t>> byteRange; // offset, length
};

// `EXT-X-MAP` init/map segment - players need this before any media segment, so
// the warm path always materialises it ahead of the windowed segments.
struct HlsInitSegment {
    std::string uri;
    std::optional<std::pair<int64_t, int64_t>> byteRange; // offset, length
};

struct HlsPlaylist {
    enum Type { Master, Media };
    Type type = Media;
    std::vector<HlsVariant> variants;
    std::vector<HlsSegment> segments;
    std::optional<HlsInitSegment> initSegment; // EXT-X-MAP (media playlists)
    double totalDuration = 0;
    bool isLive = false;
    int targetDuration = 0;
    int mediaSequence = 0;
};

class HlsManager {
public:
    HlsPlaylist parseManifest(const std::string& m3u8Text, const std::string& baseUrl) const;
    std::vector<std::string> getSegmentUrls(const HlsPlaylist& playlist) const;
};

}  // namespace mediacache
