#include <mediacache/cache_key.h>
#include <cstdint>
#include <algorithm>
#include <sstream>
#include <vector>

namespace mediacache {

// Minimal URL parser — just enough to split scheme://host/path?query#fragment.
// No external dependency required.
struct ParsedUrl {
    std::string scheme;   // "https"
    std::string host;     // "cdn.example.com" (includes port if present)
    std::string path;     // "/images/hero.jpg"
    std::string query;    // "token=abc&page=2" (without '?')
    bool valid = false;
};

static ParsedUrl parseUrl(const std::string& url) {
    ParsedUrl p;
    auto schemeEnd = url.find("://");
    if (schemeEnd == std::string::npos) return p;

    p.scheme = url.substr(0, schemeEnd);
    size_t hostStart = schemeEnd + 3;
    size_t pathStart = url.find('/', hostStart);
    if (pathStart == std::string::npos) {
        p.host = url.substr(hostStart);
        p.path = "/";
    } else {
        p.host = url.substr(hostStart, pathStart - hostStart);
        size_t queryStart = url.find('?', pathStart);
        size_t fragStart = url.find('#', pathStart);
        if (queryStart != std::string::npos && (fragStart == std::string::npos || queryStart < fragStart)) {
            p.path = url.substr(pathStart, queryStart - pathStart);
            size_t queryEnd = (fragStart != std::string::npos) ? fragStart : url.size();
            p.query = url.substr(queryStart + 1, queryEnd - queryStart - 1);
        } else if (fragStart != std::string::npos) {
            p.path = url.substr(pathStart, fragStart - pathStart);
        } else {
            p.path = url.substr(pathStart);
        }
    }
    p.valid = true;
    return p;
}

static std::string sortQueryParams(const std::string& query) {
    std::vector<std::string> params;
    std::istringstream ss(query);
    std::string param;
    while (std::getline(ss, param, '&')) {
        if (!param.empty()) params.push_back(param);
    }
    std::sort(params.begin(), params.end());
    std::string result;
    for (size_t i = 0; i < params.size(); ++i) {
        if (i > 0) result += '&';
        result += params[i];
    }
    return result;
}

std::string normalizeUrl(const std::string& url, bool includeQueryString) {
    ParsedUrl p = parseUrl(url);
    if (!p.valid) return url;

    std::string origin = p.scheme + "://" + p.host;

    if (includeQueryString && !p.query.empty()) {
        return origin + p.path + "?" + sortQueryParams(p.query);
    }
    return origin + p.path;
}

uint64_t fnv1a64(const std::string& str) {
    uint64_t hash = 14695981039346656037ULL;
    for (unsigned char c : str) {
        hash ^= c;
        hash *= 1099511628211ULL;
    }
    return hash;
}

}  // namespace mediacache
