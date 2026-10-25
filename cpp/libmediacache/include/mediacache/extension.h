#ifndef MEDIACACHE_EXTENSION_H
#define MEDIACACHE_EXTENSION_H

#include "logging.h"
#include "mediacache_ext.h"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <string_view>

/** The services behind `mc_ext_host_t`: a transport's, logging to the
    process-wide sink. */
struct mc_ext_host {
    mediacache::log::Logger log;
};

/**
 * The C++ side of mediacache_ext.h: the call a host callback answers through,
 * and the checks a wrapped vtable goes through.
 */
namespace mediacache {

/**
 * A host-supplied extension failed - or an app's C++ extension threw one to
 * fail with a code of its choosing. `code()` is an MC_ERROR_* string: the one
 * the host passed to `mc_call_fail`, EXTENSION_TIMEOUT when it never
 * answered, or EXTENSION_FAILED.
 */
class ExtensionError : public std::runtime_error {
public:
    ExtensionError(std::string code, const std::string& message);
    const char* code() const noexcept { return code_.c_str(); }

private:
    std::string code_;
};

namespace ext {

/** What a completed call carries back. */
struct Result {
    int status = MC_CALL_FAILED;
    bool hasInt = false;
    int64_t intValue = 0;
    bool hasBytes = false;
    std::string bytes;
    std::string errorCode;
    std::string message;
};

/** Who is being called. Names the extension in errors and log records. */
struct Site {
    const char* kind = "";      // the extensionKind field: "url-signer", ...
    std::string typeName;       // empty for an unnamed instance
    const char* method = "";    // the callback, e.g. "sign_url"
};

/**
 * One invocation of a host callback, which may answer before it returns or
 * later from any thread.
 *
 * The underlying `mc_call_t` is shared with the host and outlives this object
 * when the host has not completed it yet: a call that timed out stays alive
 * until its late completion, so no pointer the host holds can dangle.
 */
class Call {
public:
    /** `timeoutMs` negative waits forever. */
    Call(int64_t timeoutMs, Site site);
    ~Call();
    Call(const Call&) = delete;
    Call& operator=(const Call&) = delete;

    mc_call_t* get() const noexcept { return call_; }

    /** A string input, copied into the call so it outlives the callback's
        return. */
    mc_str_t input(std::string_view value);

    /**
     * Returns once the host has completed the call, after up to the timeout.
     *
     * Throws `ExtensionError` when the host failed the call, completed it with
     * an unknown status, or did not complete it in time. Every other status is
     * the caller's to interpret.
     */
    const Result& wait();

    /** Throws `ExtensionError`, naming the extension and method. */
    [[noreturn]] void fail(const char* code, const std::string& message) const;
    /** Fails for a status the method does not use. */
    [[noreturn]] void unexpected(int status) const;

private:
    int64_t timeoutMs_;
    Site site_;
    mc_call_t* call_;
};

/** `mc_call_t` objects currently alive, for leak tests. */
int64_t liveCalls() noexcept;

/**
 * Copies a host's vtable, reading no further than its `struct_size` and
 * leaving later fields NULL. Fails when `struct_size` does not reach the end
 * of `required`, the last field the vtable cannot do without.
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
void reportRejection(const char* function, const char* kind, const Rejection& rejection) noexcept;

}  // namespace ext
}  // namespace mediacache

#endif  // MEDIACACHE_EXTENSION_H
