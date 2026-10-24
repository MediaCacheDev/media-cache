#ifndef MEDIACACHE_BOUNDARY_H
#define MEDIACACHE_BOUNDARY_H

#include "logging.h"

#include <exception>

/**
 * Error containment at the ABI boundary.
 *
 * A C++ exception unwinding into a host's C, Kotlin, Swift or Dart frame is
 * undefined behaviour, so every exported function catches everything and returns
 * a documented failure value instead. That leaves the caller knowing *that*
 * something failed and nothing about *what* - which is why the reason is
 * recorded here on the way out, thread-locally, for `mc_last_error` to return.
 *
 * This lives in the core rather than in the C API translation unit because the
 * boundary is not one file: the portable `mc_*` functions, the Apple
 * URLSession shim and the Android JNI bridge are all boundary code, and a host
 * calling `mc_last_error` after any of them should get the same answer.
 */
namespace mediacache::boundary {

/** The message and code recorded by the last failing call on THIS thread. */
const char* lastError() noexcept;
const char* lastErrorCode() noexcept;

/** Called at the start of every exported function, so a stale error can never
 *  be mistaken for a fresh one. */
void clearLastError() noexcept;

/** Stores what `mc_last_error` reports without logging anything, for a caller
 *  that emits a more specific record of its own. */
void setLastError(const char* message, const char* code) noexcept;

/** The MC_ERROR_* code that best describes a thrown exception. */
const char* codeForException(const std::exception& e) noexcept;

/**
 * Records a contained failure: stores it for `mc_last_error` and emits one
 * bridge.call_failed record, so a host with a log callback learns about it
 * without checking a return value at every call site.
 *
 * Reported on the process-wide log target, not the cache's. The handle passed
 * to the failing call may be exactly what was wrong with it, and dereferencing
 * it to find a per-cache logger would turn a contained error into a crash.
 */
void recordFailure(const char* function, const char* message, const char* code) noexcept;

/**
 * Records a call that could not be honoured because an argument was unusable -
 * a null handle, a null URL. Emitted as api.misuse rather than
 * bridge.call_failed: nothing inside the cache went wrong, the call was never
 * valid. Warn rather than error, because the host is about to see the failure
 * value anyway and can decide how much it matters.
 */
void recordMisuse(const char* function, const char* reason) noexcept;

}  // namespace mediacache::boundary

/**
 * Wraps an exported function's body:
 *
 *   int mc_put(...) {
 *       MC_CAPI_ENTER();
 *       ... body, may throw ...
 *       MC_CAPI_EXIT("mc_put", -1);
 *   }
 *
 * The fallback is that function's documented failure value rather than a
 * default-constructed one, because for several functions (`mc_has`,
 * `mc_entry_count`) zero is a perfectly good success.
 */
#define MC_CAPI_ENTER()                       \
    ::mediacache::boundary::clearLastError(); \
    try {
#define MC_CAPI_EXIT(fn, fallback)                                                       \
    }                                                                                    \
    catch (const std::exception& e) {                                                     \
        ::mediacache::boundary::recordFailure(                                            \
            fn, e.what(), ::mediacache::boundary::codeForException(e));                   \
        return fallback;                                                                  \
    }                                                                                     \
    catch (...) {                                                                         \
        ::mediacache::boundary::recordFailure(fn, "unknown exception",                    \
                                              MC_ERROR_BRIDGE_ERROR);                     \
        return fallback;                                                                  \
    }                                                                                     \
    return fallback;
#define MC_CAPI_EXIT_VOID(fn)                                                            \
    }                                                                                    \
    catch (const std::exception& e) {                                                     \
        ::mediacache::boundary::recordFailure(                                            \
            fn, e.what(), ::mediacache::boundary::codeForException(e));                   \
    }                                                                                     \
    catch (...) {                                                                         \
        ::mediacache::boundary::recordFailure(fn, "unknown exception",                    \
                                              MC_ERROR_BRIDGE_ERROR);                     \
    }

/**
 * Rejects an unusable argument with that function's failure value instead of
 * dereferencing it. Hosts do pass null handles - most often during teardown,
 * when one queue frees the cache while another is still calling into it - and
 * the difference between a log record and a crash report is one comparison.
 */
#define MC_CAPI_REQUIRE(condition, fn, reason, fallback)          \
    do {                                                          \
        if (!(condition)) {                                        \
            ::mediacache::boundary::recordMisuse(fn, reason);       \
            return fallback;                                        \
        }                                                          \
    } while (0)
#define MC_CAPI_REQUIRE_VOID(condition, fn, reason)               \
    do {                                                          \
        if (!(condition)) {                                        \
            ::mediacache::boundary::recordMisuse(fn, reason);       \
            return;                                                 \
        }                                                          \
    } while (0)

#endif  // MEDIACACHE_BOUNDARY_H
