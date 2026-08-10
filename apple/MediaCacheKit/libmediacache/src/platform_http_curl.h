#pragma once
#include <mediacache/platform_http.h>
#include <functional>
#include <cstdint>
#include <string>
#include <unordered_set>
#include <mutex>

namespace mediacache {

class CurlPlatformHttp : public PlatformHttp {
public:
    CurlPlatformHttp();
    ~CurlPlatformHttp() override;

    HttpResponse execute(const HttpRequest& request) override;
    void executeStreaming(
        const HttpRequest& request,
        std::function<void(const uint8_t* data, size_t length)> onChunk,
        std::function<void(const HttpResponse& finalResponse)> onComplete,
        HeadersCallback onHeaders = nullptr
    ) override;
    void cancel(const std::string& url) override;

    // Used internally by curl callbacks in the .cpp file
    bool isCancelled(const std::string& url);

private:
    std::mutex mutex_;
    std::unordered_set<std::string> cancelledUrls_;

    void removeCancelled(const std::string& url);
};

}  // namespace mediacache
