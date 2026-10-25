#include <mediacache/hls_manager.h>
#include <cstdint>
#include <sstream>
#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <unordered_map>

namespace mediacache {

static std::string trim(const std::string& s) {
    size_t start = s.find_first_not_of(" \t\r\n");
    if (start == std::string::npos) return "";
    size_t end = s.find_last_not_of(" \t\r\n");
    return s.substr(start, end - start + 1);
}

static std::string resolveUri(const std::string& baseUrl, const std::string& uri) {
    if (uri.empty()) return baseUrl;
    if (uri.find("://") != std::string::npos) return uri;
    if (uri[0] == '/') {
        // Absolute path - find scheme + host
        auto schemeEnd = baseUrl.find("://");
        if (schemeEnd == std::string::npos) return uri;
        auto hostEnd = baseUrl.find('/', schemeEnd + 3);
        if (hostEnd == std::string::npos) return baseUrl + uri;
        return baseUrl.substr(0, hostEnd) + uri;
    }
    // Relative path - strip filename from baseUrl
    auto lastSlash = baseUrl.rfind('/');
    if (lastSlash == std::string::npos) return uri;
    return baseUrl.substr(0, lastSlash + 1) + uri;
}

// Parse HLS attributes like BANDWIDTH=1280000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
static std::unordered_map<std::string, std::string> parseAttributes(const std::string& line) {
    std::unordered_map<std::string, std::string> attrs;
    size_t i = 0;
    while (i < line.size()) {
        // Find key
        size_t eqPos = line.find('=', i);
        if (eqPos == std::string::npos) break;
        std::string cacheKey = trim(line.substr(i, eqPos - i));
        i = eqPos + 1;

        std::string value;
        if (i < line.size() && line[i] == '"') {
            // Quoted value
            i++;
            size_t closeQuote = line.find('"', i);
            if (closeQuote == std::string::npos) {
                value = line.substr(i);
                i = line.size();
            } else {
                value = line.substr(i, closeQuote - i);
                i = closeQuote + 1;
            }
            if (i < line.size() && line[i] == ',') i++;
        } else {
            // Unquoted value - find next comma
            size_t comma = line.find(',', i);
            if (comma == std::string::npos) {
                value = trim(line.substr(i));
                i = line.size();
            } else {
                value = trim(line.substr(i, comma - i));
                i = comma + 1;
            }
        }
        attrs[cacheKey] = value;
    }
    return attrs;
}

HlsPlaylist HlsManager::parseManifest(const std::string& m3u8Text, const std::string& baseUrl) const {
    HlsPlaylist playlist;

    std::istringstream stream(m3u8Text);
    std::string line;
    std::vector<std::string> lines;
    while (std::getline(stream, line)) {
        lines.push_back(trim(line));
    }

    if (lines.empty() || lines[0] != "#EXTM3U") {
        return playlist;
    }

    // Detect if master playlist
    bool isMaster = false;
    for (const auto& l : lines) {
        if (l.find("#EXT-X-STREAM-INF:") == 0) {
            isMaster = true;
            break;
        }
    }

    if (isMaster) {
        playlist.type = HlsPlaylist::Master;
        for (size_t i = 0; i < lines.size(); i++) {
            if (lines[i].find("#EXT-X-STREAM-INF:") == 0) {
                std::string attrStr = lines[i].substr(18);
                auto attrs = parseAttributes(attrStr);

                HlsVariant variant;
                if (attrs.count("BANDWIDTH"))
                    variant.bandwidth = std::atoi(attrs["BANDWIDTH"].c_str());
                if (attrs.count("CODECS"))
                    variant.codecs = attrs["CODECS"];
                if (attrs.count("RESOLUTION")) {
                    auto& res = attrs["RESOLUTION"];
                    auto xPos = res.find('x');
                    if (xPos != std::string::npos) {
                        variant.width = std::atoi(res.substr(0, xPos).c_str());
                        variant.height = std::atoi(res.substr(xPos + 1).c_str());
                    }
                }

                // Next non-empty, non-comment line is the URI
                if (i + 1 < lines.size() && !lines[i + 1].empty() && lines[i + 1][0] != '#') {
                    variant.uri = resolveUri(baseUrl, lines[i + 1]);
                    i++;
                }
                playlist.variants.push_back(std::move(variant));
            }
        }
        return playlist;
    }

    // Media playlist
    playlist.type = HlsPlaylist::Media;
    playlist.isLive = true; // Assume live until we see ENDLIST

    double pendingDuration = 0;
    std::optional<std::string> currentKeyUri;
    int64_t byteRangeOffset = 0;
    std::optional<std::pair<int64_t, int64_t>> pendingByteRange;
    int seqNum = 0;

    for (size_t i = 0; i < lines.size(); i++) {
        const auto& l = lines[i];

        if (l.find("#EXT-X-TARGETDURATION:") == 0) {
            playlist.targetDuration = std::atoi(l.substr(22).c_str());
        } else if (l.find("#EXT-X-MEDIA-SEQUENCE:") == 0) {
            playlist.mediaSequence = std::atoi(l.substr(22).c_str());
            seqNum = playlist.mediaSequence;
        } else if (l == "#EXT-X-ENDLIST") {
            playlist.isLive = false;
        } else if (l.find("#EXT-X-KEY:") == 0) {
            auto attrs = parseAttributes(l.substr(11));
            if (attrs.count("URI")) {
                currentKeyUri = resolveUri(baseUrl, attrs["URI"]);
            }
            if (attrs.count("METHOD") && attrs["METHOD"] == "NONE") {
                currentKeyUri.reset();
            }
        } else if (l.find("#EXT-X-MAP:") == 0) {
            // Init/map segment: URI="..."[,BYTERANGE="len@off"]. Last one wins.
            auto attrs = parseAttributes(l.substr(11));
            if (attrs.count("URI")) {
                HlsInitSegment init;
                init.uri = resolveUri(baseUrl, attrs["URI"]);
                if (attrs.count("BYTERANGE")) {
                    const std::string& br = attrs["BYTERANGE"];
                    auto atPos = br.find('@');
                    if (atPos != std::string::npos) {
                        int64_t length =
                            std::strtoll(br.substr(0, atPos).c_str(), nullptr, 10);
                        int64_t offset =
                            std::strtoll(br.substr(atPos + 1).c_str(), nullptr, 10);
                        init.byteRange = std::make_pair(offset, length);
                    }
                }
                playlist.initSegment = std::move(init);
            }
        } else if (l.find("#EXTINF:") == 0) {
            std::string durStr = l.substr(8);
            auto commaPos = durStr.find(',');
            if (commaPos != std::string::npos) {
                durStr = durStr.substr(0, commaPos);
            }
            pendingDuration = std::strtod(durStr.c_str(), nullptr);
        } else if (l.find("#EXT-X-BYTERANGE:") == 0) {
            std::string rangeStr = l.substr(17);
            int64_t length = 0;
            int64_t offset = -1;
            auto atPos = rangeStr.find('@');
            if (atPos != std::string::npos) {
                length = std::strtoll(rangeStr.substr(0, atPos).c_str(), nullptr, 10);
                offset = std::strtoll(rangeStr.substr(atPos + 1).c_str(), nullptr, 10);
                byteRangeOffset = offset + length;
            } else {
                length = std::strtoll(rangeStr.c_str(), nullptr, 10);
                offset = byteRangeOffset;
                byteRangeOffset = offset + length;
            }
            pendingByteRange = std::make_pair(offset, length);
        } else if (!l.empty() && l[0] != '#') {
            // Segment URI
            HlsSegment seg;
            seg.uri = resolveUri(baseUrl, l);
            seg.durationSeconds = pendingDuration;
            seg.sequenceNumber = seqNum++;
            seg.encryptionKeyUri = currentKeyUri;
            seg.byteRange = pendingByteRange;

            playlist.segments.push_back(std::move(seg));
            playlist.totalDuration += pendingDuration;
            pendingDuration = 0;
            pendingByteRange.reset();
        }
    }

    return playlist;
}

std::vector<std::string> HlsManager::getSegmentUrls(const HlsPlaylist& playlist) const {
    std::vector<std::string> urls;
    urls.reserve(playlist.segments.size());
    for (const auto& seg : playlist.segments) {
        urls.push_back(seg.uri);
    }
    return urls;
}

}  // namespace mediacache
