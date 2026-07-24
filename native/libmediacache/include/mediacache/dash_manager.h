#pragma once
#include <string>
#include <vector>
#include <optional>
#include <cstdint>

namespace mediacache {

struct DashRepresentation {
    std::string id;
    int bandwidth = 0;
    int width = 0;
    int height = 0;
    std::string codecs;
    std::string mimeType;
};

struct DashSegment {
    std::string url;
    double startTime = 0;
    double duration = 0;
    int number = 0;
};

struct DashSegmentTemplate {
    std::string media;
    std::string initialization;  // $RepresentationID$/$Bandwidth$ template
    int startNumber = 1;
    int timescale = 1;
    int duration = 0;
};

struct DashAdaptationSet {
    std::string mimeType;
    std::string contentType;  // "video", "audio", "text"
    std::vector<DashRepresentation> representations;
    DashSegmentTemplate segmentTemplate;
};

struct DashPeriod {
    double startSeconds = 0;
    double durationSeconds = 0;
    std::vector<DashAdaptationSet> adaptationSets;
};

struct DashManifest {
    double mediaPresentationDuration = 0;
    double minBufferTime = 0;
    bool isDynamic = false;
    std::vector<DashPeriod> periods;
};

class DashManager {
public:
    DashManifest parseManifest(const std::string& mpdXml, const std::string& baseUrl) const;
    std::vector<DashSegment> getSegments(const DashManifest& manifest,
                                          const std::string& representationId,
                                          const std::string& baseUrl) const;
    // Resolved init/initialization segment URL for a representation, or empty
    // when the representation has no `initialization` template.
    std::string getInitializationUrl(const DashManifest& manifest,
                                     const std::string& representationId,
                                     const std::string& baseUrl) const;
};

}  // namespace mediacache
