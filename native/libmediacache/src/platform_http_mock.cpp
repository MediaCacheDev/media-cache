#include <mediacache/platform_http.h>
#include <functional>
#include <cstdint>
#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <chrono>
#include <thread>

// `findHeader` / `getHeader` / `hasHeader` live in `platform_http_common.cpp`
// so they're available even when this mock TU is excluded from the build
// (e.g. the iOS xcframework, which ships only the URLSession adapter).

namespace mediacache {

void MockPlatformHttp::setResponse(const std::string& url, HttpResponse response) {
    responses_[url] = std::move(response);
}

void MockPlatformHttp::setRangeResponse(const std::string& url, std::vector<uint8_t> fullData) {
    rangeData_[url] = std::move(fullData);
}

void MockPlatformHttp::setResponder(const std::string& url,
                                    std::function<HttpResponse(const HttpRequest&)> responder) {
    std::lock_guard<std::mutex> lock(mockMutex_);
    responders_[url] = std::move(responder);
}

void MockPlatformHttp::setStreamFailure(const std::string& url, size_t bytesBeforeFailure,
                                        std::string error) {
    std::lock_guard<std::mutex> lock(mockMutex_);
    streamFailures_[url] = StreamFailure{bytesBeforeFailure, std::move(error)};
}

void MockPlatformHttp::setRequestDelay(const std::string& url, int ms) {
    std::lock_guard<std::mutex> lock(mockMutex_);
    requestDelaysMs_[url] = ms;
}

static bool parseRangeHeader(const std::string& rangeValue,
                             int64_t totalSize,
                             int64_t& outStart,
                             int64_t& outEnd) {
    // Format: "bytes=START-END" or "bytes=START-"
    if (rangeValue.rfind("bytes=", 0) != 0) return false;

    std::string spec = rangeValue.substr(6);
    auto dashPos = spec.find('-');
    if (dashPos == std::string::npos) return false;

    std::string startStr = spec.substr(0, dashPos);
    std::string endStr = spec.substr(dashPos + 1);

    if (startStr.empty()) return false;

    outStart = std::strtoll(startStr.c_str(), nullptr, 10);

    if (endStr.empty()) {
        outEnd = totalSize - 1;
    } else {
        outEnd = std::strtoll(endStr.c_str(), nullptr, 10);
    }

    if (outStart < 0 || outStart >= totalSize) return false;
    if (outEnd >= totalSize) outEnd = totalSize - 1;
    if (outEnd < outStart) return false;

    return true;
}

HttpResponse MockPlatformHttp::execute(const HttpRequest& request) {
    int delayMs = 0;
    {
        std::lock_guard<std::mutex> lock(mockMutex_);
        requestCounts_[request.url]++;
        requestHeaders_[request.url].push_back(request.headers);
        lastRequests_[request.url] = request;
        auto it = requestDelaysMs_.find(request.url);
        if (it != requestDelaysMs_.end()) delayMs = it->second;
    }
    // Outside the lock: a delay is meant to slow one request down, not to
    // serialise every request in the mock behind it.
    if (delayMs > 0) std::this_thread::sleep_for(std::chrono::milliseconds(delayMs));

    std::function<HttpResponse(const HttpRequest&)> responder;
    {
        std::lock_guard<std::mutex> lock(mockMutex_);
        auto it = responders_.find(request.url);
        if (it != responders_.end()) responder = it->second;
    }
    if (responder) {
        HttpResponse answered = responder(request);
        if (answered.statusCode != 0) return answered;
    }

    auto cannedIt = responses_.find(request.url);
    if (cannedIt != responses_.end()) {
        // ETag conditional: If-None-Match matches stored ETag → 304.
        // Both lookups go through the case-insensitive helper so callers
        // can use any casing for either header.
        if (auto etag = findHeader(cannedIt->second.headers, "etag")) {
            if (auto inm = findHeader(request.headers, "If-None-Match")) {
                if (*inm == *etag) {
                    HttpResponse notModified;
                    notModified.statusCode = 304;
                    notModified.headers = cannedIt->second.headers;
                    return notModified;
                }
            }
        }
        return cannedIt->second;
    }

    auto rangeIt = rangeData_.find(request.url);
    if (rangeIt != rangeData_.end()) {
        const auto& fullData = rangeIt->second;

        if (auto rangeVal = findHeader(request.headers, "Range")) {
            int64_t start = 0, end = 0;
            if (parseRangeHeader(*rangeVal, static_cast<int64_t>(fullData.size()), start, end)) {
                HttpResponse resp;
                resp.statusCode = 206;
                resp.body.assign(fullData.begin() + start, fullData.begin() + end + 1);
                resp.headers["Content-Range"] =
                    "bytes " + std::to_string(start) + "-" + std::to_string(end) +
                    "/" + std::to_string(fullData.size());
                resp.headers["Content-Length"] = std::to_string(end - start + 1);
                return resp;
            }
        }

        HttpResponse resp;
        resp.statusCode = 200;
        resp.body = fullData;
        resp.headers["Content-Length"] = std::to_string(fullData.size());
        return resp;
    }

    HttpResponse resp;
    resp.statusCode = 404;
    resp.error = "Not Found";
    return resp;
}

void MockPlatformHttp::executeStreaming(
    const HttpRequest& request,
    std::function<void(const uint8_t* data, size_t length)> onChunk,
    std::function<void(const HttpResponse& finalResponse)> onComplete,
    HeadersCallback onHeaders
) {
    HttpResponse full = execute(request);

    if (full.statusCode == 304) {
        HttpResponse finalResp;
        finalResp.statusCode = 304;
        finalResp.headers = full.headers;
        onComplete(finalResp);
        return;
    }

    const auto& body = full.body;

    // Report the real status up-front (before the body) for every response so
    // the DownloadManager's write gate can reject a non-2xx error body.
    if (onHeaders) {
        onHeaders(full.statusCode, full.headers);
    }

    StreamFailure failure;
    bool failMidBody = false;
    {
        std::lock_guard<std::mutex> lock(mockMutex_);
        auto it = streamFailures_.find(request.url);
        if (it != streamFailures_.end()) {
            failure = it->second;
            failMidBody = true;
        }
    }

    const size_t deliverable =
        failMidBody ? std::min(failure.bytesBeforeFailure, body.size()) : body.size();

    static constexpr size_t kChunkSize = 16384;
    size_t offset = 0;
    while (offset < deliverable) {
        size_t len = std::min(kChunkSize, deliverable - offset);
        onChunk(body.data() + offset, len);
        offset += len;
    }

    HttpResponse finalResp;
    finalResp.statusCode = full.statusCode;
    finalResp.headers = full.headers;
    finalResp.error = failMidBody ? failure.error : full.error;
    onComplete(finalResp);
}

void MockPlatformHttp::cancel(const std::string& /*url*/) {
    // No-op for mock
}

int MockPlatformHttp::getRequestCount(const std::string& url) const {
    std::lock_guard<std::mutex> lock(mockMutex_);
    auto it = requestCounts_.find(url);
    return (it != requestCounts_.end()) ? it->second : 0;
}

std::vector<std::unordered_map<std::string, std::string>> MockPlatformHttp::getRequestHeaders(const std::string& url) const {
    std::lock_guard<std::mutex> lock(mockMutex_);
    auto it = requestHeaders_.find(url);
    return (it != requestHeaders_.end()) ? it->second : std::vector<std::unordered_map<std::string, std::string>>{};
}

std::optional<HttpRequest> MockPlatformHttp::lastRequest(const std::string& url) const {
    std::lock_guard<std::mutex> lock(mockMutex_);
    auto it = lastRequests_.find(url);
    if (it == lastRequests_.end()) return std::nullopt;
    return it->second;
}

}  // namespace mediacache
