#include <mediacache/signed_url.h>
#include <cstdint>
#include <algorithm>
#include <chrono>
#include <sstream>
#include <string>
#include <unordered_map>
#include <cstdlib>

namespace mediacache {

static std::unordered_map<std::string, std::string> parseQueryParams(const std::string& url) {
    std::unordered_map<std::string, std::string> params;
    auto qpos = url.find('?');
    if (qpos == std::string::npos) return params;
    auto fpos = url.find('#', qpos);
    std::string query = url.substr(qpos + 1, fpos == std::string::npos ? std::string::npos : fpos - qpos - 1);

    std::istringstream ss(query);
    std::string pair;
    while (std::getline(ss, pair, '&')) {
        auto eq = pair.find('=');
        if (eq != std::string::npos) {
            params[pair.substr(0, eq)] = pair.substr(eq + 1);
        }
    }
    return params;
}

// Parse AWS/GCS compact ISO 8601 date: 20231215T120000Z -> epoch ms
static int64_t parseCompactIso8601(const std::string& val) {
    if (val.size() != 16) return 0;
    // Expected: YYYYMMDDTHHmmSSZ
    if (val[8] != 'T' || val[15] != 'Z') return 0;

    int year  = std::atoi(val.substr(0, 4).c_str());
    int month = std::atoi(val.substr(4, 2).c_str());
    int day   = std::atoi(val.substr(6, 2).c_str());
    int hour  = std::atoi(val.substr(9, 2).c_str());
    int min   = std::atoi(val.substr(11, 2).c_str());
    int sec   = std::atoi(val.substr(13, 2).c_str());

    if (month < 1 || month > 12 || day < 1 || day > 31) return 0;

    // Convert to epoch using a portable approach (struct tm + timegm/mktime)
    struct tm t = {};
    t.tm_year = year - 1900;
    t.tm_mon  = month - 1;
    t.tm_mday = day;
    t.tm_hour = hour;
    t.tm_min  = min;
    t.tm_sec  = sec;

#if defined(_WIN32)
    time_t epoch = _mkgmtime(&t);
#else
    time_t epoch = timegm(&t);
#endif
    if (epoch == -1) return 0;
    return static_cast<int64_t>(epoch) * 1000;
}

// Parse ISO 8601 datetime like 2023-12-15T13:00:00Z -> epoch ms
static int64_t parseIso8601(const std::string& val) {
    struct tm t = {};
    // Try "YYYY-MM-DDTHH:MM:SSZ" format
    if (val.size() >= 20 && val[4] == '-' && val[7] == '-' && val[10] == 'T') {
        t.tm_year = std::atoi(val.substr(0, 4).c_str()) - 1900;
        t.tm_mon  = std::atoi(val.substr(5, 2).c_str()) - 1;
        t.tm_mday = std::atoi(val.substr(8, 2).c_str());
        t.tm_hour = std::atoi(val.substr(11, 2).c_str());
        t.tm_min  = std::atoi(val.substr(14, 2).c_str());
        t.tm_sec  = std::atoi(val.substr(17, 2).c_str());

#if defined(_WIN32)
        time_t epoch = _mkgmtime(&t);
#else
        time_t epoch = timegm(&t);
#endif
        if (epoch == -1) return 0;
        return static_cast<int64_t>(epoch) * 1000;
    }
    return 0;
}

int64_t parseSignedUrlExpiry(const std::string& url) {
    auto params = parseQueryParams(url);
    if (params.empty()) return 0;

    // AWS S3: X-Amz-Date (compact ISO 8601) + X-Amz-Expires (seconds)
    auto amzDate = params.find("X-Amz-Date");
    auto amzExpires = params.find("X-Amz-Expires");
    if (amzDate != params.end() && amzExpires != params.end()) {
        int64_t dateMs = parseCompactIso8601(amzDate->second);
        if (dateMs > 0) {
            int64_t expiresSec = std::atoll(amzExpires->second.c_str());
            return dateMs + expiresSec * 1000;
        }
    }

    // Google Cloud Storage: X-Goog-Date + X-Goog-Expires (seconds)
    auto googDate = params.find("X-Goog-Date");
    auto googExpires = params.find("X-Goog-Expires");
    if (googDate != params.end() && googExpires != params.end()) {
        int64_t dateMs = parseCompactIso8601(googDate->second);
        if (dateMs > 0) {
            int64_t expiresSec = std::atoll(googExpires->second.c_str());
            return dateMs + expiresSec * 1000;
        }
    }

    // Azure Blob SAS: `se` (ISO 8601 datetime)
    auto azureSe = params.find("se");
    if (azureSe != params.end()) {
        int64_t t = parseIso8601(azureSe->second);
        if (t > 0) return t;
    }

    // Cloudflare/generic: `exp` (unix timestamp in seconds)
    auto expParam = params.find("exp");
    if (expParam != params.end()) {
        int64_t t = std::atoll(expParam->second.c_str());
        if (t > 0) return t * 1000;
    }

    return 0;
}

SignedUrlResult normalizeSignedUrlResult(const SignedUrlResult& resolved) {
    SignedUrlResult result = resolved;
    if (result.expiresAt <= 0 && !result.url.empty()) {
        result.expiresAt = parseSignedUrlExpiry(result.url);
    }
    return result;
}

bool isSignedUrlExpired(int64_t expiresAtMs) {
    if (expiresAtMs <= 0) return false;
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    return now >= expiresAtMs - SIGNED_URL_REFRESH_BUFFER_MS;
}

}  // namespace mediacache
