#include <mediacache/extension.h>
#include <mediacache/boundary.h>
#include <mediacache/log_events.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <utility>

using mediacache::ext::Result;

namespace {
std::atomic<int64_t> g_liveCalls{0};
}

struct mc_call {
    std::mutex mutex;
    std::condition_variable completedCv;
    bool completed = false;
    // One reference for the core's `ext::Call`, one for the host's completion;
    // whichever lets go last frees the call. That is what makes a completion
    // arriving after a timeout safe rather than a use-after-free.
    std::atomic<int> refs{2};
    Result result;
    // Inputs copied for the host. A deque never moves what it holds, so views
    // handed out earlier stay valid as more are added.
    std::deque<std::string> inputs;

    mc_call() { g_liveCalls.fetch_add(1, std::memory_order_relaxed); }
    ~mc_call() { g_liveCalls.fetch_sub(1, std::memory_order_relaxed); }
};

namespace {

void release(mc_call_t* call) noexcept {
    if (call->refs.fetch_sub(1, std::memory_order_acq_rel) == 1) delete call;
}

// Setters are ignored once the call is complete: the result is the core's to
// read from then on. A failed allocation drops the value rather than unwinding
// into the host, which is the one thing a setter must never do.
template <typename Apply>
void update(mc_call_t* call, Apply&& apply) noexcept {
    if (call == nullptr) return;
    try {
        std::lock_guard<std::mutex> lock(call->mutex);
        if (call->completed) return;
        apply(call->result);
    } catch (...) {
    }
}

void finish(mc_call_t* call, int status, const char* code, const char* message) noexcept {
    if (call == nullptr) return;
    {
        std::lock_guard<std::mutex> lock(call->mutex);
        if (call->completed) return;
        call->result.status = status;
        try {
            if (code != nullptr) call->result.errorCode = code;
            if (message != nullptr) call->result.message = message;
        } catch (...) {
        }
        call->completed = true;
    }
    call->completedCv.notify_all();
    release(call);
}

}  // namespace

namespace mediacache {

ExtensionError::ExtensionError(std::string code, const std::string& message)
    : std::runtime_error(message), code_(std::move(code)) {}

namespace ext {

Call::Call(int64_t timeoutMs, Site site)
    : timeoutMs_(timeoutMs), site_(std::move(site)), call_(new mc_call()) {}

Call::~Call() { release(call_); }

mc_str_t Call::input(std::string_view value) {
    const std::string& kept = call_->inputs.emplace_back(value);
    return mc_str_t{kept.data(), kept.size()};
}

void Call::fail(const char* code, const std::string& message) const {
    std::string what = site_.kind;
    if (!site_.typeName.empty()) what += " \"" + site_.typeName + "\"";
    what += std::string(" ") + site_.method + ": " + message;
    throw ExtensionError(code, what);
}

void Call::unexpected(int status) const {
    fail(MC_ERROR_EXTENSION_FAILED,
         "completed with status " + std::to_string(status) + ", which this method does not use");
}

const Result& Call::wait() {
    std::unique_lock<std::mutex> lock(call_->mutex);
    const auto completed = [this] { return call_->completed; };
    if (timeoutMs_ < 0) {
        call_->completedCv.wait(lock, completed);
    } else if (!call_->completedCv.wait_for(lock, std::chrono::milliseconds(timeoutMs_), completed)) {
        lock.unlock();
        MC_WARN(log::Logger(), MC_LOG_EVENT_EXTENSION_CALL_TIMED_OUT,
                log::str(MC_LOG_FIELD_METHOD, site_.method),
                log::i64(MC_LOG_FIELD_DURATION_MS, timeoutMs_),
                log::str(MC_LOG_FIELD_EXTENSION_KIND, site_.kind),
                log::str(MC_LOG_FIELD_TYPE_NAME, site_.typeName));
        fail(MC_ERROR_EXTENSION_TIMEOUT, "did not complete within " + std::to_string(timeoutMs_) + " ms");
    }
    lock.unlock();

    const Result& result = call_->result;
    switch (result.status) {
        case MC_CALL_OK:
        case MC_CALL_NOT_FOUND:
            return result;
        case MC_CALL_FAILED:
            fail(result.errorCode.empty() ? MC_ERROR_EXTENSION_FAILED : result.errorCode.c_str(),
                 result.message.empty() ? "failed" : result.message);
        default:
            fail(MC_ERROR_EXTENSION_FAILED,
                 "completed with unknown status " + std::to_string(result.status));
    }
}

int64_t liveCalls() noexcept { return g_liveCalls.load(std::memory_order_relaxed); }

void reportRejection(const char* function, const char* kind, const Rejection& rejection) noexcept {
    try {
        std::string message = std::string("mediacache: ") + function + ": " + rejection.reason;
        if (!rejection.message.empty()) message += " (" + rejection.message + ")";
        boundary::setLastError(message.c_str(), MC_ERROR_CONFIG_ERROR);
    } catch (...) {
    }
    MC_WARN(log::Logger(), MC_LOG_EVENT_EXTENSION_REGISTRATION_REJECTED,
            log::str(MC_LOG_FIELD_METHOD, function), log::str(MC_LOG_FIELD_EXTENSION_KIND, kind),
            log::reason(rejection.reason), log::str(MC_LOG_FIELD_MESSAGE, rejection.message));
}

}  // namespace ext
}  // namespace mediacache

extern "C" {

int mc_ext_abi_version(void) { return MC_EXT_ABI_VERSION; }

int mc_ext_log_enabled(const mc_ext_host_t* host, int level) {
    if (host == nullptr) return 0;
    return host->log.enabled(level) ? 1 : 0;
}

void mc_ext_log(const mc_ext_host_t* host, int level, const char* event,
                const mc_log_field_t* fields, int field_count) {
    if (host == nullptr || event == nullptr || field_count < 0) return;
    if (!host->log.enabled(level)) return;
    host->log.emit(level, event, fields, static_cast<size_t>(field_count));
}

void mc_call_set_int(mc_call_t* call, int64_t value) {
    update(call, [&](Result& r) {
        r.hasInt = true;
        r.intValue = value;
    });
}

void mc_call_set_bytes(mc_call_t* call, const void* data, size_t len) {
    update(call, [&](Result& r) {
        r.hasBytes = true;
        if (data != nullptr) r.bytes.assign(static_cast<const char*>(data), len);
        else r.bytes.clear();
    });
}

void mc_call_complete(mc_call_t* call, int status) { finish(call, status, nullptr, nullptr); }

void mc_call_fail(mc_call_t* call, const char* error_code, const char* message) {
    finish(call, MC_CALL_FAILED, error_code != nullptr ? error_code : MC_ERROR_EXTENSION_FAILED,
           message);
}

}  // extern "C"
