#pragma once
#include <string>
#include <functional>
#include <optional>
#include <unordered_map>
#include <vector>
#include <cstdint>
#include <memory>
#include <mutex>

namespace mediacache {

inline constexpr int64_t kDefaultConnectTimeoutMs = 15000;
inline constexpr int64_t kDefaultStallTimeoutMs = 30000;

/**
 * Transport timeouts in milliseconds. There is deliberately no total-duration
 * limit: a large file on a slow link is healthy as long as bytes keep arriving.
 * An unset field inherits from the next level (request > cache config).
 */
struct TransportTimeouts {
    /** TCP + TLS handshake. */
    std::optional<int64_t> connectMs;
    /** No bytes received for this long aborts the attempt (retryable). */
    std::optional<int64_t> stallMs;

    /** These timeouts with every unset field taken from `base`. */
    TransportTimeouts over(const TransportTimeouts& base) const {
        return {connectMs ? connectMs : base.connectMs,
                stallMs ? stallMs : base.stallMs};
    }
};

struct HttpRequest {
    std::string url;
    std::string method = "GET";
    std::unordered_map<std::string, std::string> headers;
    /** 0 = the transport's own default. */
    int64_t connectTimeoutMs = 0;
    /** 0 = the transport's own default. */
    int64_t stallTimeoutMs = 0;

    void applyTimeouts(const TransportTimeouts& t) {
        connectTimeoutMs = t.connectMs.value_or(0);
        stallTimeoutMs = t.stallMs.value_or(0);
    }
};

struct HttpResponse {
    int statusCode = 0;
    std::unordered_map<std::string, std::string> headers;
    std::vector<uint8_t> body;
    std::string error;
};

using HeadersCallback = std::function<void(int statusCode,
    const std::unordered_map<std::string, std::string>& headers)>;

/**
 * Case-insensitive header lookup. HTTP header names are case-insensitive
 * by RFC 7230 §3.2, but our `headers` map is a plain
 * `unordered_map<string, string>` (case-sensitive) so different platform
 * adapters can - and do - emit headers with different casings:
 *
 *   • CFNetwork / NSURLSession typically lowercase ("content-length")
 *   • OkHttp lowercases on HTTP/2, mixed-case on HTTP/1.1
 *   • libcurl preserves the server's casing verbatim
 *   • cURL via mock fixtures often uses the canonical "Content-Length"
 *
 * Use this helper anywhere we read a known header by name. It tries:
 *   1. exact match  (free O(1) hit on the common path)
 *   2. lowercased   (free O(1) hit on the second-most-common path)
 *   3. brute-force scan with per-key tolower (covers anything else).
 *
 * `findHeader` returns the value or `nullopt` if the header is absent;
 * `getHeader` returns the value or an empty string for ergonomic call
 * sites that don't care about the absent-vs-empty distinction.
 */
std::optional<std::string> findHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name);

std::string getHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name);

bool hasHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name);

class PlatformHttp {
public:
    virtual ~PlatformHttp() = default;
    virtual HttpResponse execute(const HttpRequest& request) = 0;
    virtual void executeStreaming(
        const HttpRequest& request,
        std::function<void(const uint8_t* data, size_t length)> onChunk,
        std::function<void(const HttpResponse& finalResponse)> onComplete,
        HeadersCallback onHeaders = nullptr
    ) = 0;
    virtual void cancel(const std::string& url) = 0;
};

class MockPlatformHttp : public PlatformHttp {
public:
    void setResponse(const std::string& url, HttpResponse response);
    void setRangeResponse(const std::string& url, std::vector<uint8_t> fullData);

    /// Answers `url` from a function of the request rather than a fixed
    /// response. Authentication is the case that needs it: one URL has to
    /// answer 401 or 200 depending on what the caller sent, which a canned
    /// response cannot express. Takes precedence over `setResponse` and
    /// `setRangeResponse` for the same URL.
    ///
    /// Returning a response with `statusCode == 0` means "I have no opinion" -
    /// the canned response and range machinery then handle the request as
    /// usual, so a responder can gate on credentials without also
    /// reimplementing 206 slicing.
    void setResponder(const std::string& url,
                      std::function<HttpResponse(const HttpRequest&)> responder);

    /// Streams the canned body for `url` up to `bytesBeforeFailure` and then
    /// completes carrying `error` - headers intact, body cut short, which is
    /// what a dropped connection looks like from the download manager's side.
    /// Affects `executeStreaming` only; `execute` still returns the whole body.
    void setStreamFailure(const std::string& url, size_t bytesBeforeFailure,
                          std::string error);

    /// Makes every request for `url` take at least `ms` before answering, so a
    /// test can tell a per-request latency apart from the span of an operation
    /// that issued several requests. Default 0 - no sleep, no behaviour change.
    void setRequestDelay(const std::string& url, int ms);
    HttpResponse execute(const HttpRequest& request) override;
    void executeStreaming(
        const HttpRequest& request,
        std::function<void(const uint8_t* data, size_t length)> onChunk,
        std::function<void(const HttpResponse& finalResponse)> onComplete,
        HeadersCallback onHeaders = nullptr
    ) override;
    void cancel(const std::string& url) override;
    int getRequestCount(const std::string& url) const;
    std::vector<std::unordered_map<std::string, std::string>> getRequestHeaders(const std::string& url) const;
    /// The most recent request for `url`, as the transport received it.
    std::optional<HttpRequest> lastRequest(const std::string& url) const;

private:
    mutable std::mutex mockMutex_;
    std::unordered_map<std::string, HttpResponse> responses_;
    std::unordered_map<std::string, std::vector<uint8_t>> rangeData_;
    std::unordered_map<std::string, std::function<HttpResponse(const HttpRequest&)>> responders_;
    struct StreamFailure {
        size_t bytesBeforeFailure = 0;
        std::string error;
    };
    std::unordered_map<std::string, StreamFailure> streamFailures_;
    std::unordered_map<std::string, int> requestDelaysMs_;
    std::unordered_map<std::string, int> requestCounts_;
    std::unordered_map<std::string, std::vector<std::unordered_map<std::string, std::string>>> requestHeaders_;
    std::unordered_map<std::string, HttpRequest> lastRequests_;
};

}  // namespace mediacache
