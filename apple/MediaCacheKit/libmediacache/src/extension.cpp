#include <mediacache/extension.h>
#include <mediacache/boundary.h>
#include <mediacache/log_events.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <utility>

using mediacache::ext::Result;
using mediacache::ext::Row;

namespace {
std::atomic<int64_t> g_liveCalls{0};
}

struct mc_call {
    std::mutex mutex;
    std::condition_variable completedCv;
    bool completed = false;
    // One reference for the shim's `ext::Call`, one for the host's completion;
    // whichever lets go last frees the call. That is what makes a completion
    // arriving after a timeout safe rather than a use-after-free.
    std::atomic<int> refs{2};
    Result result;
    // Inputs copied for a deferring host. A deque never moves what it holds,
    // so views handed out earlier stay valid as more are added.
    std::deque<std::string> inputs;
    std::deque<std::vector<mc_str_t>> arrays;
    std::vector<std::shared_ptr<const void>> kept;
    std::vector<uint8_t> output;

    mc_call() { g_liveCalls.fetch_add(1, std::memory_order_relaxed); }
    ~mc_call() { g_liveCalls.fetch_sub(1, std::memory_order_relaxed); }
};

namespace {

void release(mc_call_t* call) noexcept {
    if (call->refs.fetch_sub(1, std::memory_order_acq_rel) == 1) delete call;
}

std::string copyOf(mc_str_t s) {
    return s.ptr != nullptr ? std::string(s.ptr, s.len) : std::string();
}

// Setters are ignored once the call is complete: the result is the shim's to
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

Call::Call(const CallPolicy& policy, Site site)
    : policy_(policy), site_(std::move(site)), call_(new mc_call()) {}

Call::~Call() { release(call_); }

mc_str_t Call::input(std::string_view value) {
    if (!policy_.defers) return mc_str_t{value.data(), value.size()};
    const std::string& kept = call_->inputs.emplace_back(value);
    return mc_str_t{kept.data(), kept.size()};
}

const uint8_t* Call::input(const uint8_t* data, size_t len) {
    if (!policy_.defers || data == nullptr) return data;
    const std::string& kept =
        call_->inputs.emplace_back(reinterpret_cast<const char*>(data), len);
    return reinterpret_cast<const uint8_t*>(kept.data());
}

const mc_str_t* Call::input(std::vector<mc_str_t> values) {
    if (policy_.defers) {
        for (mc_str_t& value : values) value = input(std::string_view(value.ptr, value.len));
    }
    return call_->arrays.emplace_back(std::move(values)).data();
}

void Call::keepAlive(std::shared_ptr<const void> value) { call_->kept.push_back(std::move(value)); }

uint8_t* Call::output(uint8_t* dst, size_t len) {
    if (!policy_.defers) return dst;
    call_->output.assign(len, 0);
    outputDst_ = dst;
    outputLen_ = len;
    return call_->output.data();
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
    if (!call_->completed) {
        if (!policy_.defers) {
            lock.unlock();
            MC_ERROR(policy_.log, MC_LOG_EVENT_EXTENSION_CALL_INCOMPLETE,
                     log::str(MC_LOG_FIELD_METHOD, site_.method),
                     log::str(MC_LOG_FIELD_EXTENSION_KIND, site_.kind),
                     log::str(MC_LOG_FIELD_TYPE_NAME, site_.typeName));
            fail(MC_ERROR_EXTENSION_FAILED, "returned without completing its call");
        }
        const auto completed = [this] { return call_->completed; };
        if (policy_.timeoutMs < 0) {
            call_->completedCv.wait(lock, completed);
        } else if (!call_->completedCv.wait_for(lock, std::chrono::milliseconds(policy_.timeoutMs),
                                                completed)) {
            lock.unlock();
            MC_WARN(policy_.log, MC_LOG_EVENT_EXTENSION_CALL_TIMED_OUT,
                    log::str(MC_LOG_FIELD_METHOD, site_.method),
                    log::i64(MC_LOG_FIELD_DURATION_MS, policy_.timeoutMs),
                    log::str(MC_LOG_FIELD_EXTENSION_KIND, site_.kind),
                    log::str(MC_LOG_FIELD_TYPE_NAME, site_.typeName));
            fail(MC_ERROR_EXTENSION_TIMEOUT,
                 "did not complete within " + std::to_string(policy_.timeoutMs) + " ms");
        }
    }
    lock.unlock();

    const Result& result = call_->result;
    if (outputDst_ != nullptr) {
        std::memcpy(outputDst_, call_->output.data(), std::min(outputLen_, call_->output.size()));
    }
    switch (result.status) {
        case MC_CALL_OK:
        case MC_CALL_NOT_FOUND:
        case MC_CALL_UNSUPPORTED:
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

CallPolicy policyFor(uint32_t flags, int64_t callTimeoutMs, const log::Logger& log) {
    CallPolicy policy;
    policy.defers = (flags & MC_EXT_DEFERS) != 0;
    if (callTimeoutMs != 0) policy.timeoutMs = callTimeoutMs;
    policy.log = log;
    return policy;
}

void reportRejection(const char* function, const char* kind, const char* typeName,
                     const Rejection& rejection) noexcept {
    try {
        std::string message = std::string("mediacache: ") + function + ": " + rejection.reason;
        if (!rejection.message.empty()) message += " (" + rejection.message + ")";
        boundary::setLastError(message.c_str(), MC_ERROR_CONFIG_ERROR);
    } catch (...) {
    }
    MC_WARN(log::Logger(), MC_LOG_EVENT_EXTENSION_REGISTRATION_REJECTED,
            log::str(MC_LOG_FIELD_METHOD, function), log::str(MC_LOG_FIELD_EXTENSION_KIND, kind),
            log::reason(rejection.reason),
            typeName != nullptr && *typeName != '\0' ? log::str(MC_LOG_FIELD_TYPE_NAME, typeName)
                                                     : log::none(),
            log::str(MC_LOG_FIELD_MESSAGE, rejection.message));
}

void* createInstance(mc_ext_create_fn create, const FactoryData& data, const char* kind,
                     const std::string& typeName, const std::string& configJson) {
    void* self = nullptr;
    const int rc = create(data.get(), configJson.c_str(), &self);
    if (rc != 0) {
        throw ExtensionError(MC_ERROR_EXTENSION_FAILED, std::string(kind) + " \"" + typeName +
                                                            "\" create failed (" +
                                                            std::to_string(rc) + ")");
    }
    return self;
}

}  // namespace ext
}  // namespace mediacache

extern "C" {

int mc_ext_abi_version(void) { return MC_EXT_ABI_VERSION; }

int mc_ext_log_enabled(const mc_ext_host_t* host, int level) {
    if (host == nullptr) return 0;
    return host->log().enabled(level) ? 1 : 0;
}

void mc_ext_log(const mc_ext_host_t* host, int level, const char* event,
                const mc_log_field_t* fields, int field_count) {
    if (host == nullptr || event == nullptr || field_count < 0) return;
    const mediacache::log::Logger log = host->log();
    if (!log.enabled(level)) return;
    log.emit(level, event, fields, static_cast<size_t>(field_count));
}

int64_t mc_ext_resolve_path(const mc_ext_host_t* host, mc_str_t key, char* out, size_t out_size) {
    if (host == nullptr) return -1;
    try {
        const auto resolve = host->resolver();
        if (!resolve) return -1;
        const auto path = resolve(std::string_view(key.ptr != nullptr ? key.ptr : "", key.len));
        if (!path) return -1;
        const std::string s = path->string();
        if (out != nullptr && out_size > 0) {
            const size_t n = std::min(s.size(), out_size - 1);
            std::memcpy(out, s.data(), n);
            out[n] = '\0';
        }
        return static_cast<int64_t>(s.size());
    } catch (...) {
        return -1;
    }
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

void mc_call_push_str(mc_call_t* call, mc_str_t value) {
    update(call, [&](Result& r) { r.rows.push_back(Row{1, copyOf(value), {}, {}}); });
}

void mc_call_push_pair(mc_call_t* call, mc_str_t first, mc_str_t second) {
    update(call, [&](Result& r) { r.rows.push_back(Row{2, copyOf(first), copyOf(second), {}}); });
}

void mc_call_push_triple(mc_call_t* call, mc_str_t first, mc_str_t second, mc_str_t third) {
    update(call, [&](Result& r) {
        r.rows.push_back(Row{3, copyOf(first), copyOf(second), copyOf(third)});
    });
}

void mc_call_complete(mc_call_t* call, int status) { finish(call, status, nullptr, nullptr); }

void mc_call_fail(mc_call_t* call, const char* error_code, const char* message) {
    finish(call, MC_CALL_FAILED, error_code != nullptr ? error_code : MC_ERROR_EXTENSION_FAILED,
           message);
}

}  // extern "C"
