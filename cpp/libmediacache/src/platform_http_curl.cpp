#ifdef MC_HAS_CURL
#include "platform_http_curl.h"
#include <mediacache/ext_instances.h>
#include <mediacache/mediacache.h>
#include <functional>
#include <cstdint>
#include <curl/curl.h>
#include <algorithm>
#include <cctype>

namespace mediacache {

namespace {

struct WriteContext {
    std::vector<uint8_t>* body;
};

struct StreamingWriteContext {
    std::function<void(const uint8_t* data, size_t length)> onChunk;
    mediacache::HeadersCallback onHeaders;
    std::unordered_map<std::string, std::string>* responseHeaders;
    CURL* curlHandle;
    bool headersFired;
    std::string url;
    CurlPlatformHttp* self;
};

struct HeaderContext {
    std::unordered_map<std::string, std::string>* headers;
};

struct ProgressContext {
    std::string url;
    CurlPlatformHttp* self;
};

size_t write_callback(char* ptr, size_t size, size_t nmemb, void* userdata) {
    auto* ctx = static_cast<WriteContext*>(userdata);
    size_t totalBytes = size * nmemb;
    ctx->body->insert(ctx->body->end(),
                      reinterpret_cast<uint8_t*>(ptr),
                      reinterpret_cast<uint8_t*>(ptr) + totalBytes);
    return totalBytes;
}

size_t streaming_write_callback(char* ptr, size_t size, size_t nmemb, void* userdata) {
    auto* ctx = static_cast<StreamingWriteContext*>(userdata);
    size_t totalBytes = size * nmemb;

    if (ctx->self->isCancelled(ctx->url)) {
        return 0;
    }

    if (!ctx->headersFired && ctx->onHeaders) {
        ctx->headersFired = true;
        long code = 0;
        curl_easy_getinfo(ctx->curlHandle, CURLINFO_RESPONSE_CODE, &code);
        // Report the real status up-front for every response so the
        // DownloadManager's write gate can reject a non-2xx error body before
        // it lands in the cached range.
        ctx->onHeaders(static_cast<int>(code), *ctx->responseHeaders);
    }

    if (ctx->onChunk) {
        ctx->onChunk(reinterpret_cast<const uint8_t*>(ptr), totalBytes);
    }
    return totalBytes;
}

std::string trimWhitespace(const std::string& s) {
    auto start = s.begin();
    while (start != s.end() && std::isspace(static_cast<unsigned char>(*start))) {
        ++start;
    }
    auto end = s.end();
    while (end != start && std::isspace(static_cast<unsigned char>(*(end - 1)))) {
        --end;
    }
    return std::string(start, end);
}

size_t header_callback(char* buffer, size_t size, size_t nitems, void* userdata) {
    auto* ctx = static_cast<HeaderContext*>(userdata);
    size_t totalBytes = size * nitems;
    std::string line(buffer, totalBytes);

    auto colonPos = line.find(':');
    if (colonPos != std::string::npos) {
        std::string key = trimWhitespace(line.substr(0, colonPos));
        std::string value = trimWhitespace(line.substr(colonPos + 1));
        if (!key.empty()) {
            std::transform(key.begin(), key.end(), key.begin(),
                           [](unsigned char c) { return std::tolower(c); });
            (*ctx->headers)[key] = value;
        }
    }
    return totalBytes;
}

int progress_callback(void* clientp, curl_off_t /*dltotal*/, curl_off_t /*dlnow*/,
                       curl_off_t /*ultotal*/, curl_off_t /*ulnow*/) {
    auto* ctx = static_cast<ProgressContext*>(clientp);
    if (ctx->self->isCancelled(ctx->url)) {
        return 1;  // non-zero aborts the transfer
    }
    return 0;
}

}  // namespace

// Public helper used by callbacks (declared in header as private but
// callbacks in this TU are in an anonymous namespace using pointer access).
bool CurlPlatformHttp::isCancelled(const std::string& url) {
    std::lock_guard<std::mutex> lock(mutex_);
    return cancelledUrls_.count(url) > 0;
}

void CurlPlatformHttp::removeCancelled(const std::string& url) {
    std::lock_guard<std::mutex> lock(mutex_);
    cancelledUrls_.erase(url);
}

CurlPlatformHttp::CurlPlatformHttp() {
    curl_global_init(CURL_GLOBAL_ALL);
}

CurlPlatformHttp::~CurlPlatformHttp() {
    curl_global_cleanup();
}

namespace {

// No total-duration cap: a long transfer that keeps moving is never cut off.
// LOW_SPEED_TIME has one-second granularity, so the stall limit rounds up.
void setTimeouts(CURL* curl, const HttpRequest& request) {
    const int64_t connectMs = request.connectTimeoutMs > 0
        ? request.connectTimeoutMs : kDefaultConnectTimeoutMs;
    const int64_t stallMs = request.stallTimeoutMs > 0
        ? request.stallTimeoutMs : kDefaultStallTimeoutMs;
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 0L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, static_cast<long>(connectMs));
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, 1L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME,
                     static_cast<long>(std::max<int64_t>(1, (stallMs + 999) / 1000)));
}

}  // namespace

HttpResponse CurlPlatformHttp::execute(const HttpRequest& request) {
    HttpResponse response;

    CURL* curl = curl_easy_init();
    if (!curl) {
        response.error = "Failed to initialize curl";
        return response;
    }

    curl_easy_setopt(curl, CURLOPT_URL, request.url.c_str());
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    setTimeouts(curl, request);

    if (request.method == "HEAD") {
        curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
    } else if (request.method == "POST") {
        curl_easy_setopt(curl, CURLOPT_POST, 1L);
    } else if (request.method == "PUT") {
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, "PUT");
    } else if (request.method != "GET") {
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, request.method.c_str());
    }

    struct curl_slist* headerList = nullptr;
    for (const auto& [key, value] : request.headers) {
        std::string header = key + ": " + value;
        headerList = curl_slist_append(headerList, header.c_str());
    }
    if (headerList) {
        curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headerList);
    }

    WriteContext writeCtx{&response.body};
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, write_callback);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &writeCtx);

    HeaderContext headerCtx{&response.headers};
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, header_callback);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &headerCtx);

    ProgressContext progressCtx{request.url, this};
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, progress_callback);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &progressCtx);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);

    CURLcode res = curl_easy_perform(curl);

    if (res == CURLE_ABORTED_BY_CALLBACK) {
        response.error = "Request cancelled";
        removeCancelled(request.url);
    } else if (res != CURLE_OK) {
        response.error = curl_easy_strerror(res);
    } else {
        long code = 0;
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &code);
        response.statusCode = static_cast<int>(code);
    }

    if (headerList) {
        curl_slist_free_all(headerList);
    }
    curl_easy_cleanup(curl);

    return response;
}

void CurlPlatformHttp::executeStreaming(
    const HttpRequest& request,
    std::function<void(const uint8_t* data, size_t length)> onChunk,
    std::function<void(const HttpResponse& finalResponse)> onComplete,
    HeadersCallback onHeaders
) {
    HttpResponse response;

    CURL* curl = curl_easy_init();
    if (!curl) {
        response.error = "Failed to initialize curl";
        if (onComplete) onComplete(response);
        return;
    }

    curl_easy_setopt(curl, CURLOPT_URL, request.url.c_str());
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    setTimeouts(curl, request);

    if (request.method == "HEAD") {
        curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
    } else if (request.method != "GET") {
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, request.method.c_str());
    }

    struct curl_slist* headerList = nullptr;
    for (const auto& [key, value] : request.headers) {
        std::string header = key + ": " + value;
        headerList = curl_slist_append(headerList, header.c_str());
    }
    if (headerList) {
        curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headerList);
    }

    StreamingWriteContext streamCtx{onChunk, onHeaders, &response.headers, curl, false, request.url, this};
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, streaming_write_callback);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, &streamCtx);

    HeaderContext headerCtx{&response.headers};
    curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, header_callback);
    curl_easy_setopt(curl, CURLOPT_HEADERDATA, &headerCtx);

    ProgressContext progressCtx{request.url, this};
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, progress_callback);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &progressCtx);
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);

    CURLcode res = curl_easy_perform(curl);

    if (res == CURLE_ABORTED_BY_CALLBACK) {
        response.error = "Request cancelled";
        removeCancelled(request.url);
    } else if (res != CURLE_OK) {
        response.error = curl_easy_strerror(res);
    } else {
        long code = 0;
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &code);
        response.statusCode = static_cast<int>(code);
    }

    if (headerList) {
        curl_slist_free_all(headerList);
    }
    curl_easy_cleanup(curl);

    if (onComplete) {
        onComplete(response);
    }
}

void CurlPlatformHttp::cancel(const std::string& url) {
    std::lock_guard<std::mutex> lock(mutex_);
    cancelledUrls_.insert(url);
}

}  // namespace mediacache

extern "C" mc_http_transport_t mc_http_transport_curl(void) {
    return mediacache::ext::wrapHttp(std::make_shared<mediacache::CurlPlatformHttp>());
}

#endif  // MC_HAS_CURL
