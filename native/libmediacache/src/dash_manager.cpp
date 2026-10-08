#include <mediacache/dash_manager.h>
#include <cstdint>
#include <sstream>
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <cctype>
#include <cstdio>
#include <unordered_map>
#include <vector>

namespace mediacache {

// ── Minimal XML tag parser ──────────────────────────────────────────

struct XmlAttribute {
    std::string name;
    std::string value;
};

struct XmlTag {
    std::string name;
    std::vector<XmlAttribute> attributes;
    bool selfClosing = false;
    bool isClosing = false;

    std::string attr(const std::string& cacheKey, const std::string& def = "") const {
        for (const auto& a : attributes) {
            if (a.name == cacheKey) return a.value;
        }
        return def;
    }

    int attrInt(const std::string& cacheKey, int def = 0) const {
        auto v = attr(cacheKey);
        return v.empty() ? def : std::atoi(v.c_str());
    }
};

static std::string trimWs(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    size_t b = s.find_last_not_of(" \t\r\n");
    return s.substr(a, b - a + 1);
}

static std::vector<XmlTag> scanTags(const std::string& xml) {
    std::vector<XmlTag> tags;
    size_t pos = 0;
    while (pos < xml.size()) {
        size_t open = xml.find('<', pos);
        if (open == std::string::npos) break;

        if (open + 1 < xml.size() && xml[open + 1] == '?') {
            pos = xml.find("?>", open);
            if (pos == std::string::npos) break;
            pos += 2;
            continue;
        }
        if (open + 3 < xml.size() && xml.substr(open, 4) == "<!--") {
            pos = xml.find("-->", open);
            if (pos == std::string::npos) break;
            pos += 3;
            continue;
        }

        size_t close = xml.find('>', open);
        if (close == std::string::npos) break;

        std::string tagContent = xml.substr(open + 1, close - open - 1);
        pos = close + 1;

        if (tagContent.empty()) continue;

        XmlTag tag;

        if (tagContent.back() == '/') {
            tag.selfClosing = true;
            tagContent.pop_back();
            tagContent = trimWs(tagContent);
        }

        if (!tagContent.empty() && tagContent[0] == '/') {
            tag.isClosing = true;
            tagContent = tagContent.substr(1);
        }

        size_t nameEnd = tagContent.find_first_of(" \t\r\n");
        if (nameEnd == std::string::npos) {
            tag.name = trimWs(tagContent);
        } else {
            tag.name = tagContent.substr(0, nameEnd);
            std::string attrStr = tagContent.substr(nameEnd);

            size_t ai = 0;
            while (ai < attrStr.size()) {
                while (ai < attrStr.size() && std::isspace(static_cast<unsigned char>(attrStr[ai]))) ai++;
                if (ai >= attrStr.size()) break;

                size_t eqPos = attrStr.find('=', ai);
                if (eqPos == std::string::npos) break;

                std::string cacheKey = trimWs(attrStr.substr(ai, eqPos - ai));
                ai = eqPos + 1;
                while (ai < attrStr.size() && std::isspace(static_cast<unsigned char>(attrStr[ai]))) ai++;

                std::string val;
                if (ai < attrStr.size() && (attrStr[ai] == '"' || attrStr[ai] == '\'')) {
                    char quote = attrStr[ai];
                    ai++;
                    size_t endQ = attrStr.find(quote, ai);
                    if (endQ == std::string::npos) {
                        val = attrStr.substr(ai);
                        ai = attrStr.size();
                    } else {
                        val = attrStr.substr(ai, endQ - ai);
                        ai = endQ + 1;
                    }
                } else {
                    size_t endV = attrStr.find_first_of(" \t\r\n", ai);
                    if (endV == std::string::npos) {
                        val = attrStr.substr(ai);
                        ai = attrStr.size();
                    } else {
                        val = attrStr.substr(ai, endV - ai);
                        ai = endV;
                    }
                }

                if (!cacheKey.empty()) {
                    tag.attributes.push_back({cacheKey, val});
                }
            }
        }

        // Strip XML namespace prefix
        auto colonPos = tag.name.find(':');
        if (colonPos != std::string::npos) {
            tag.name = tag.name.substr(colonPos + 1);
        }

        tags.push_back(std::move(tag));
    }
    return tags;
}

// ── ISO 8601 duration parser ────────────────────────────────────────

static double parseIso8601Duration(const std::string& dur) {
    if (dur.empty()) return 0;

    double totalSeconds = 0;
    size_t i = 0;
    if (i < dur.size() && dur[i] == 'P') i++;

    bool inTime = false;
    std::string numBuf;

    while (i < dur.size()) {
        char c = dur[i];
        if (c == 'T') {
            inTime = true;
            i++;
            continue;
        }

        if (std::isdigit(static_cast<unsigned char>(c)) || c == '.') {
            numBuf += c;
        } else {
            double val = numBuf.empty() ? 0 : std::strtod(numBuf.c_str(), nullptr);
            numBuf.clear();

            if (inTime) {
                switch (c) {
                    case 'H': totalSeconds += val * 3600; break;
                    case 'M': totalSeconds += val * 60; break;
                    case 'S': totalSeconds += val; break;
                    default: break;
                }
            } else {
                switch (c) {
                    case 'Y': totalSeconds += val * 365.25 * 86400; break;
                    case 'M': totalSeconds += val * 30 * 86400; break;
                    case 'D': totalSeconds += val * 86400; break;
                    default: break;
                }
            }
        }
        i++;
    }

    return totalSeconds;
}

// ── Template URL expansion ──────────────────────────────────────────

static std::string expandTemplate(const std::string& templ,
                                   const std::string& repId,
                                   int number,
                                   int64_t time) {
    std::string result = templ;

    for (;;) {
        auto pos = result.find("$RepresentationID$");
        if (pos == std::string::npos) break;
        result.replace(pos, 18, repId);
    }

    for (;;) {
        auto pos = result.find("$Number");
        if (pos == std::string::npos) break;
        auto end = result.find('$', pos + 1);
        if (end == std::string::npos) break;

        std::string token = result.substr(pos, end - pos + 1);
        std::string replacement;

        auto pctPos = token.find('%');
        if (pctPos != std::string::npos) {
            std::string fmt = token.substr(pctPos, token.size() - pctPos - 1);
            char buf[64];
            std::snprintf(buf, sizeof(buf), fmt.c_str(), number);
            replacement = buf;
        } else {
            replacement = std::to_string(number);
        }
        result.replace(pos, token.size(), replacement);
    }

    for (;;) {
        auto pos = result.find("$Time$");
        if (pos == std::string::npos) break;
        result.replace(pos, 6, std::to_string(time));
    }

    return result;
}

static std::string resolveUrl(const std::string& baseUrl, const std::string& url) {
    if (url.empty()) return baseUrl;
    if (url.find("://") != std::string::npos) return url;
    if (url[0] == '/') {
        auto schemeEnd = baseUrl.find("://");
        if (schemeEnd == std::string::npos) return url;
        auto hostEnd = baseUrl.find('/', schemeEnd + 3);
        if (hostEnd == std::string::npos) return baseUrl + url;
        return baseUrl.substr(0, hostEnd) + url;
    }
    auto lastSlash = baseUrl.rfind('/');
    if (lastSlash == std::string::npos) return url;
    return baseUrl.substr(0, lastSlash + 1) + url;
}

// ── parseManifest ───────────────────────────────────────────────────

DashManifest DashManager::parseManifest(const std::string& mpdXml, const std::string& /*baseUrl*/) const {
    DashManifest manifest;
    auto tags = scanTags(mpdXml);

    DashPeriod* currentPeriod = nullptr;
    DashAdaptationSet* currentAdaptationSet = nullptr;
    bool inRepresentation = false;

    for (const auto& tag : tags) {
        if (tag.name == "MPD" && !tag.isClosing) {
            manifest.mediaPresentationDuration = parseIso8601Duration(tag.attr("mediaPresentationDuration"));
            manifest.minBufferTime = parseIso8601Duration(tag.attr("minBufferTime"));
            manifest.isDynamic = (tag.attr("type") == "dynamic");
        }
        else if (tag.name == "Period" && !tag.isClosing) {
            manifest.periods.emplace_back();
            currentPeriod = &manifest.periods.back();
            currentPeriod->startSeconds = parseIso8601Duration(tag.attr("start"));
            currentPeriod->durationSeconds = parseIso8601Duration(tag.attr("duration"));
            currentAdaptationSet = nullptr;
            inRepresentation = false;
        }
        else if (tag.name == "Period" && tag.isClosing) {
            currentPeriod = nullptr;
            currentAdaptationSet = nullptr;
            inRepresentation = false;
        }
        else if (tag.name == "AdaptationSet" && !tag.isClosing && currentPeriod) {
            currentPeriod->adaptationSets.emplace_back();
            currentAdaptationSet = &currentPeriod->adaptationSets.back();
            currentAdaptationSet->mimeType = tag.attr("mimeType");
            currentAdaptationSet->contentType = tag.attr("contentType");

            if (currentAdaptationSet->contentType.empty() &&
                !currentAdaptationSet->mimeType.empty()) {
                if (currentAdaptationSet->mimeType.find("video") != std::string::npos)
                    currentAdaptationSet->contentType = "video";
                else if (currentAdaptationSet->mimeType.find("audio") != std::string::npos)
                    currentAdaptationSet->contentType = "audio";
                else if (currentAdaptationSet->mimeType.find("text") != std::string::npos)
                    currentAdaptationSet->contentType = "text";
            }
            inRepresentation = false;
        }
        else if (tag.name == "AdaptationSet" && tag.isClosing) {
            currentAdaptationSet = nullptr;
            inRepresentation = false;
        }
        else if (tag.name == "SegmentTemplate" && !tag.isClosing && currentAdaptationSet && !inRepresentation) {
            auto& st = currentAdaptationSet->segmentTemplate;
            st.media = tag.attr("media");
            st.initialization = tag.attr("initialization");
            st.startNumber = tag.attrInt("startNumber", 1);
            st.timescale = tag.attrInt("timescale", 1);
            st.duration = tag.attrInt("duration", 0);
        }
        else if (tag.name == "Representation" && !tag.isClosing && currentAdaptationSet) {
            inRepresentation = true;
            currentAdaptationSet->representations.emplace_back();
            auto& rep = currentAdaptationSet->representations.back();
            rep.id = tag.attr("id");
            rep.bandwidth = tag.attrInt("bandwidth");
            rep.width = tag.attrInt("width");
            rep.height = tag.attrInt("height");
            rep.codecs = tag.attr("codecs");
            rep.mimeType = tag.attr("mimeType", currentAdaptationSet->mimeType);
        }
        else if (tag.name == "Representation" && tag.isClosing) {
            inRepresentation = false;
        }
    }

    return manifest;
}

// ── getSegments ─────────────────────────────────────────────────────

std::vector<DashSegment> DashManager::getSegments(const DashManifest& manifest,
                                                    const std::string& representationId,
                                                    const std::string& baseUrl) const {
    std::vector<DashSegment> segments;

    for (const auto& period : manifest.periods) {
        for (const auto& as : period.adaptationSets) {
            for (const auto& rep : as.representations) {
                if (rep.id != representationId) continue;

                const auto& st = as.segmentTemplate;
                if (st.media.empty() || st.duration == 0 || st.timescale == 0) {
                    return segments;
                }

                double segDurationSeconds = static_cast<double>(st.duration) / st.timescale;
                double totalDuration = manifest.mediaPresentationDuration;
                if (totalDuration <= 0 && period.durationSeconds > 0) {
                    totalDuration = period.durationSeconds;
                }
                if (totalDuration <= 0) return segments;

                int segCount = static_cast<int>((totalDuration + segDurationSeconds - 0.001) / segDurationSeconds);

                for (int i = 0; i < segCount; i++) {
                    DashSegment seg;
                    int number = st.startNumber + i;
                    int64_t time = static_cast<int64_t>(st.duration) * i;
                    std::string url = expandTemplate(st.media, representationId, number, time);
                    seg.url = resolveUrl(baseUrl, url);
                    seg.startTime = i * segDurationSeconds;
                    seg.duration = segDurationSeconds;
                    seg.number = number;
                    segments.push_back(std::move(seg));
                }
                return segments;
            }
        }
    }

    return segments;
}

// ── getInitializationUrl ────────────────────────────────────────────

std::string DashManager::getInitializationUrl(const DashManifest& manifest,
                                              const std::string& representationId,
                                              const std::string& baseUrl) const {
    for (const auto& period : manifest.periods) {
        for (const auto& as : period.adaptationSets) {
            for (const auto& rep : as.representations) {
                if (rep.id != representationId) continue;
                const std::string& tmpl = as.segmentTemplate.initialization;
                if (tmpl.empty()) return "";
                std::string sub = tmpl;
                for (;;) {
                    auto pos = sub.find("$RepresentationID$");
                    if (pos == std::string::npos) break;
                    sub.replace(pos, 18, rep.id);
                }
                for (;;) {
                    auto pos = sub.find("$Bandwidth$");
                    if (pos == std::string::npos) break;
                    sub.replace(pos, 11, std::to_string(rep.bandwidth));
                }
                return resolveUrl(baseUrl, sub);
            }
        }
    }
    return "";
}

}  // namespace mediacache
