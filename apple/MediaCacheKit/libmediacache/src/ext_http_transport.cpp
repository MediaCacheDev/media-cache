#include <mediacache/boundary.h>
#include <mediacache/ext_instances.h>
#include <mediacache/extension.h>

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

struct mc_http_transport {
    std::shared_ptr<mediacache::PlatformHttp> http;
};

/**
 * One request, shared by the worker waiting on it and the host feeding it.
 * The host's share is `self`, dropped by mc_http_complete; until then the
 * request and its strings stay put, however long ago the worker gave up.
 */
struct mc_http_exchange {
    using Clock = std::chrono::steady_clock;

    std::string url;
    std::string method;
    std::vector<std::pair<std::string, std::string>> headerStrings;
    std::vector<mc_header_t> headers;
    mc_http_request_t request{};

    std::mutex mutex;
    std::condition_variable changed;
    Clock::time_point lastHeard = Clock::now();
    int inCallback = 0;        // host threads inside onHeaders / onChunk
    bool stopped = false;      // cancelled or abandoned: mc_http_body says stop
    bool abandoned = false;    // the worker has returned; ignore the host
    bool completed = false;
    bool sawHeaders = false;
    mediacache::HttpResponse response;

    std::function<void(const uint8_t*, size_t)> onChunk;
    mediacache::HeadersCallback onHeaders;

    std::shared_ptr<mc_http_exchange> self;
};

namespace mediacache::ext {
namespace {

using Vtable = mc_http_transport_vtable_t;
using Exchange = mc_http_exchange;

constexpr const char* kKind = "http-transport";
constexpr size_t kRequiredSize = offsetof(Vtable, start) + sizeof(Vtable::start);

Rejection validate(const Vtable* source, Vtable& out) {
    if (source == nullptr) return {"null-vtable", {}};
    if (!copyVtable(source, kRequiredSize, out)) {
        return {"struct-too-small", "struct_size " + std::to_string(source->struct_size) +
                                        ", needs at least " + std::to_string(kRequiredSize)};
    }
    if (out.start == nullptr) return {"missing-method", "start is required"};
    if (out.flags != 0) return {"unknown-flags", {}};
    return {};
}

mc_str_t view(const std::string& s) { return {s.data(), s.size()}; }

/** A C vtable behind `PlatformHttp`. */
class CHttpTransport final : public PlatformHttp {
public:
    CHttpTransport(const Vtable& vtable, void* self) : vt_(vtable), self_(self) {
        if (vt_.attach != nullptr) vt_.attach(self_, &host_);
    }

    ~CHttpTransport() override {
        if (vt_.destroy != nullptr) vt_.destroy(self_);
    }

    HttpResponse execute(const HttpRequest& request) override {
        std::vector<uint8_t> body;
        HttpResponse out;
        executeStreaming(
            request, [&body](const uint8_t* data, size_t len) { body.insert(body.end(), data, data + len); },
            [&out](const HttpResponse& response) { out = response; }, nullptr);
        out.body = std::move(body);
        return out;
    }

    void executeStreaming(const HttpRequest& request,
                          std::function<void(const uint8_t*, size_t)> onChunk,
                          std::function<void(const HttpResponse&)> onComplete,
                          HeadersCallback onHeaders) override {
        auto exchange = makeExchange(request);
        exchange->onChunk = std::move(onChunk);
        exchange->onHeaders = std::move(onHeaders);
        track(exchange);
        vt_.start(self_, &exchange->request, exchange.get());
        HttpResponse response = await(*exchange, silenceLimit(request));
        untrack(exchange);
        if (onComplete) onComplete(response);
    }

    void cancel(const std::string& url) override {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            auto it = inFlight_.find(url);
            if (it != inFlight_.end()) {
                for (Exchange* exchange : it->second) {
                    std::lock_guard<std::mutex> exchangeLock(exchange->mutex);
                    exchange->stopped = true;
                }
            }
        }
        if (vt_.cancel != nullptr) vt_.cancel(self_, view(url));
    }

private:
    static std::shared_ptr<Exchange> makeExchange(const HttpRequest& request) {
        auto exchange = std::make_shared<Exchange>();
        exchange->self = exchange;
        exchange->url = request.url;
        exchange->method = request.method;
        exchange->headerStrings.assign(request.headers.begin(), request.headers.end());
        for (const auto& [name, value] : exchange->headerStrings) {
            exchange->headers.push_back({view(name), view(value)});
        }
        mc_http_request_t& r = exchange->request;
        r.url = view(exchange->url);
        r.method = view(exchange->method);
        r.headers = exchange->headers.data();
        r.header_count = exchange->headers.size();
        r.connect_timeout_ms = request.connectTimeoutMs;
        r.stall_timeout_ms = request.stallTimeoutMs;
        return exchange;
    }

    // The transport owns the timeouts; this only catches one that never
    // answers at all, which would otherwise hold a download worker forever.
    static std::chrono::milliseconds silenceLimit(const HttpRequest& request) {
        const int64_t connect = request.connectTimeoutMs > 0 ? request.connectTimeoutMs : kDefaultConnectTimeoutMs;
        const int64_t stall = request.stallTimeoutMs > 0 ? request.stallTimeoutMs : kDefaultStallTimeoutMs;
        return std::chrono::milliseconds(connect + stall);
    }

    HttpResponse await(Exchange& exchange, std::chrono::milliseconds silence) {
        std::unique_lock<std::mutex> lock(exchange.mutex);
        while (!exchange.completed) {
            const auto deadline = exchange.lastHeard + silence;
            if (exchange.changed.wait_until(lock, deadline) == std::cv_status::timeout &&
                !exchange.completed && Exchange::Clock::now() >= exchange.lastHeard + silence) {
                abandon(exchange, lock, silence);
                HttpResponse timedOut = exchange.response;
                timedOut.error = "the HTTP transport sent nothing for " +
                                 std::to_string(silence.count()) + " ms";
                return timedOut;
            }
        }
        exchange.changed.wait(lock, [&] { return exchange.inCallback == 0; });
        return exchange.response;
    }

    void abandon(Exchange& exchange, std::unique_lock<std::mutex>& lock,
                 std::chrono::milliseconds silence) {
        exchange.stopped = true;
        exchange.abandoned = true;
        exchange.changed.wait(lock, [&] { return exchange.inCallback == 0; });
        const std::string url = exchange.url;
        lock.unlock();
        MC_WARN(host_.log(), MC_LOG_EVENT_EXTENSION_CALL_TIMED_OUT,
                log::str(MC_LOG_FIELD_METHOD, "start"),
                log::i64(MC_LOG_FIELD_DURATION_MS, static_cast<int64_t>(silence.count())),
                log::str(MC_LOG_FIELD_EXTENSION_KIND, kKind));
        if (vt_.cancel != nullptr) vt_.cancel(self_, view(url));
        lock.lock();
    }

    void track(const std::shared_ptr<Exchange>& exchange) {
        std::lock_guard<std::mutex> lock(mutex_);
        inFlight_[exchange->url].insert(exchange.get());
    }

    void untrack(const std::shared_ptr<Exchange>& exchange) {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = inFlight_.find(exchange->url);
        if (it == inFlight_.end()) return;
        it->second.erase(exchange.get());
        if (it->second.empty()) inFlight_.erase(it);
    }

    const Vtable vt_;
    void* const self_;
    mc_ext_host host_;
    std::mutex mutex_;
    std::unordered_map<std::string, std::unordered_set<Exchange*>> inFlight_;
};

/** Runs a host-thread callback on the worker's behalf, unless the worker has
    gone. The worker waits for it before it lets the callbacks' captures go. */
template <typename Fn>
bool deliver(Exchange* exchange, Fn&& fn) {
    {
        std::lock_guard<std::mutex> lock(exchange->mutex);
        if (exchange->abandoned || exchange->completed || exchange->stopped) return false;
        exchange->lastHeard = Exchange::Clock::now();
        ++exchange->inCallback;
    }
    try {
        fn();
    } catch (...) {
        std::lock_guard<std::mutex> lock(exchange->mutex);
        exchange->stopped = true;
        if (exchange->response.error.empty()) exchange->response.error = "the response could not be stored";
    }
    std::lock_guard<std::mutex> lock(exchange->mutex);
    --exchange->inCallback;
    exchange->changed.notify_all();
    return !exchange->stopped;
}

}  // namespace

mc_http_transport_t wrapHttp(std::shared_ptr<PlatformHttp> http) {
    if (!http) return nullptr;
    return new mc_http_transport{std::move(http)};
}

std::shared_ptr<PlatformHttp> httpOf(mc_http_transport_t handle) {
    return handle != nullptr ? handle->http : nullptr;
}

}  // namespace mediacache::ext

using namespace mediacache;

extern "C" {

void mc_http_headers(mc_http_exchange_t* exchange, int status, const mc_header_t* headers,
                     size_t header_count) {
    if (exchange == nullptr) return;
    std::unordered_map<std::string, std::string> map;
    for (size_t i = 0; i < header_count && headers != nullptr; ++i) {
        map[std::string(headers[i].name.ptr, headers[i].name.len)] =
            std::string(headers[i].value.ptr, headers[i].value.len);
    }
    {
        std::lock_guard<std::mutex> lock(exchange->mutex);
        if (exchange->sawHeaders) return;
        exchange->sawHeaders = true;
        exchange->response.statusCode = status;
        exchange->response.headers = map;
    }
    ext::deliver(exchange, [&] {
        if (exchange->onHeaders) exchange->onHeaders(status, map);
    });
}

int mc_http_body(mc_http_exchange_t* exchange, const uint8_t* data, size_t len) {
    if (exchange == nullptr) return 1;
    const bool more = ext::deliver(exchange, [&] {
        if (len > 0 && exchange->onChunk) exchange->onChunk(data, len);
    });
    return more ? 0 : 1;
}

void mc_http_complete(mc_http_exchange_t* exchange, const char* error) {
    if (exchange == nullptr) return;
    std::shared_ptr<mc_http_exchange> keep;
    {
        std::lock_guard<std::mutex> lock(exchange->mutex);
        keep = std::move(exchange->self);
        if (!keep || exchange->completed) return;
        exchange->completed = true;
        if (exchange->response.error.empty()) {
            if (exchange->stopped) {
                exchange->response.error = "Request cancelled";
            } else if (error != nullptr) {
                exchange->response.error = *error != '\0' ? error : "the HTTP transport failed";
            } else if (!exchange->sawHeaders) {
                exchange->response.error = "the HTTP transport completed without a response";
            }
        }
        exchange->changed.notify_all();
    }
}

mc_http_transport_t mc_http_transport_wrap(const mc_http_transport_vtable_t* vtable, void* self) {
    MC_CAPI_ENTER();
    mc_http_transport_vtable_t vt{};
    if (const ext::Rejection rejection = ext::validate(vtable, vt)) {
        ext::reportRejection("mc_http_transport_wrap", ext::kKind, nullptr, rejection);
        return nullptr;
    }
    return ext::wrapHttp(std::make_shared<ext::CHttpTransport>(vt, self));
    MC_CAPI_EXIT("mc_http_transport_wrap", nullptr);
}

void mc_http_transport_release(mc_http_transport_t transport) { delete transport; }

}  // extern "C"
