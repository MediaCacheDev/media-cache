#ifndef MEDIACACHE_EXTENSION_H
#define MEDIACACHE_EXTENSION_H

#include "logging.h"
#include "mediacache_ext.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

/**
 * The services behind `mc_ext_host_t`, one per extension instance. The cache
 * offers its logger and path resolver after the instance is built, and may
 * offer them again, so the host reads whichever was set last.
 */
struct mc_ext_host {
    using PathResolver =
        std::function<std::optional<std::filesystem::path>(std::string_view physKey)>;

    void setLog(const mediacache::log::Logger& log) {
        std::lock_guard<std::mutex> lock(mutex_);
        log_ = log;
    }
    mediacache::log::Logger log() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return log_;
    }
    void setResolver(PathResolver resolve) {
        std::lock_guard<std::mutex> lock(mutex_);
        resolve_ = std::move(resolve);
    }
    PathResolver resolver() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return resolve_;
    }

private:
    mutable std::mutex mutex_;
    mediacache::log::Logger log_;
    PathResolver resolve_;
};

/**
 * The C++ side of the C extension model in mediacache_ext.h: what the shims
 * that wrap a host's vtable in a C++ interface are built from.
 *
 * A shim invokes one vtable method per `ext::Call`, waits for the host to
 * complete it, and turns the result into what the C++ interface returns - or
 * into an `ExtensionError`, thrown exactly where a C++ implementation of the
 * same interface would throw, so the core's existing handling applies.
 */
namespace mediacache {

/**
 * A host-supplied extension failed. `code()` is the MC_ERROR_* string the host
 * passed to `mc_call_fail`, EXTENSION_TIMEOUT when it never answered, or
 * EXTENSION_FAILED.
 */
class ExtensionError : public std::runtime_error {
public:
    ExtensionError(std::string code, const std::string& message);
    const char* code() const noexcept { return code_.c_str(); }

private:
    std::string code_;
};

namespace ext {

/** One list-result row: 1, 2 or 3 strings, as pushed. */
struct Row {
    int arity = 0;
    std::string first;
    std::string second;
    std::string third;
};

/** What a completed call carries back to the shim. */
struct Result {
    int status = MC_CALL_FAILED;
    bool hasInt = false;
    int64_t intValue = 0;
    bool hasBytes = false;
    std::string bytes;
    std::vector<Row> rows;
    std::string errorCode;
    std::string message;
};

/** Who is being called. Names the extension in errors and log records. */
struct Site {
    const char* kind = "";      // the extensionKind field: "storage-adapter", ...
    std::string typeName;       // as registered; empty for an unnamed instance
    const char* method = "";    // the vtable method, e.g. "write_at"
};

/** How a registration's calls are made. */
struct CallPolicy {
    bool defers = false;         // the vtable sets MC_EXT_DEFERS
    int64_t timeoutMs = 30'000;  // deferred calls only; negative waits forever
    log::Logger log;
};

/**
 * One invocation of a vtable method.
 *
 * The underlying `mc_call_t` is shared with the host and outlives this object
 * when the host has not completed it yet: a deferred call that timed out stays
 * alive until its late completion, so no pointer the host holds can dangle.
 */
class Call {
public:
    Call(const CallPolicy& policy, Site site);
    ~Call();
    Call(const Call&) = delete;
    Call& operator=(const Call&) = delete;

    mc_call_t* get() const noexcept { return call_; }

    /** A string input. Borrowed for a synchronous host; for a deferring one,
        copied into the call so it outlives the method's return. */
    mc_str_t input(std::string_view value);
    const uint8_t* input(const uint8_t* data, size_t len);
    /** An array of string inputs, kept alive the same way. */
    const mc_str_t* input(std::vector<mc_str_t> values);
    /** Any other input the host is handed a pointer into, kept until the call
        is freed - which, for a deferring host, may be after a timeout. */
    template <typename T>
    const T* keep(std::vector<T> values) {
        auto held = std::make_shared<std::vector<T>>(std::move(values));
        const T* data = held->data();
        keepAlive(std::move(held));
        return data;
    }
    template <typename T>
    T* keep(std::shared_ptr<T> value) {
        T* data = value.get();
        keepAlive(std::move(value));
        return data;
    }

    /**
     * Where the host writes a result of up to `len` bytes. A synchronous host
     * writes straight into `dst`. A deferring host gets a buffer owned by the
     * call, because it may still be writing after a timeout has given `dst`
     * back to its owner; `wait()` copies it into `dst` once the call completes.
     */
    uint8_t* output(uint8_t* dst, size_t len);

    /**
     * Returns once the host has completed the call: immediately for a
     * synchronous host, after up to the policy's timeout for a deferring one.
     *
     * Throws `ExtensionError` when the host failed the call, completed it with
     * an unknown status, returned without completing it although it does not
     * defer, or did not complete it in time. Every other status is the
     * caller's to interpret.
     */
    const Result& wait();

    /** Throws `ExtensionError`, naming the extension and method. */
    [[noreturn]] void fail(const char* code, const std::string& message) const;
    /** Fails for a status the method does not use. */
    [[noreturn]] void unexpected(int status) const;

private:
    void keepAlive(std::shared_ptr<const void> value);

    CallPolicy policy_;
    Site site_;
    mc_call_t* call_;
    uint8_t* outputDst_ = nullptr;
    size_t outputLen_ = 0;
};

/** `mc_call_t` objects currently alive, for leak tests. */
int64_t liveCalls() noexcept;

/** The call policy a vtable's common header asks for. */
CallPolicy policyFor(uint32_t flags, int64_t callTimeoutMs, const log::Logger& log);

/**
 * Copies a host's vtable, reading no further than its `struct_size` and
 * leaving later fields NULL. Fails when `struct_size` does not reach the end
 * of `required`, the last field this kind cannot do without.
 */
template <typename Vtable>
bool copyVtable(const Vtable* source, size_t required, Vtable& out) {
    out = Vtable{};
    if (source == nullptr || source->struct_size < required) return false;
    std::memcpy(&out, source, std::min(source->struct_size, sizeof(Vtable)));
    out.struct_size = sizeof(Vtable);
    return true;
}

/** Why a vtable was refused, for extension.registration_rejected. */
struct Rejection {
    const char* reason = nullptr;
    std::string message;
    explicit operator bool() const noexcept { return reason != nullptr; }
};

/** Logs the rejection and leaves `mc_last_error` saying why. */
void reportRejection(const char* function, const char* kind, const char* typeName,
                     const Rejection& rejection) noexcept;

/**
 * Keeps a registration's `factory_data` and releases it once nothing can use
 * it: when the registration is replaced or removed and the last create that
 * copied it out has returned.
 */
class FactoryData {
public:
    FactoryData(void* data, mc_ext_release_fn release) : data_(data), release_(release) {}
    ~FactoryData() {
        if (release_ != nullptr) release_(data_);
    }
    FactoryData(const FactoryData&) = delete;
    FactoryData& operator=(const FactoryData&) = delete;
    void* get() const noexcept { return data_; }

private:
    void* data_;
    mc_ext_release_fn release_;
};

/** Runs a C factory's `create`, throwing EXTENSION_FAILED when it refuses. */
void* createInstance(mc_ext_create_fn create, const FactoryData& data, const char* kind,
                     const std::string& typeName, const std::string& configJson);

}  // namespace ext
}  // namespace mediacache

#endif  // MEDIACACHE_EXTENSION_H
