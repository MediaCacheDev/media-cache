#include <mediacache/boundary.h>
#include <mediacache/extension.h>

#include <filesystem>
#include <new>
#include <stdexcept>
#include <string>

namespace mediacache::boundary {

namespace {

// Thread-local so that two threads failing at once do not overwrite each
// other's explanation - the C ABI is called concurrently from every host.
thread_local std::string g_message;
thread_local std::string g_code;

}  // namespace

const char* lastError() noexcept { return g_message.c_str(); }

const char* lastErrorCode() noexcept { return g_code.c_str(); }

void clearLastError() noexcept {
    g_message.clear();
    g_code.clear();
}

const char* codeForException(const std::exception& e) noexcept {
    // The exception type is all the core hands us here, and the mapping is
    // coarse but useful: a host that retries on STORAGE_ERROR and gives up on
    // CONFIG_ERROR is a reasonable thing to want to write.
    if (const auto* extension = dynamic_cast<const ExtensionError*>(&e)) return extension->code();
    if (dynamic_cast<const std::filesystem::filesystem_error*>(&e) != nullptr) {
        return MC_ERROR_STORAGE_ERROR;
    }
    if (dynamic_cast<const std::invalid_argument*>(&e) != nullptr ||
        dynamic_cast<const std::out_of_range*>(&e) != nullptr) {
        return MC_ERROR_CONFIG_ERROR;
    }
    if (dynamic_cast<const std::bad_alloc*>(&e) != nullptr) return MC_ERROR_PLATFORM_ERROR;
    return MC_ERROR_BRIDGE_ERROR;
}

void setLastError(const char* message, const char* code) noexcept {
    try {
        g_message = message != nullptr ? message : "";
        g_code = code != nullptr ? code : "";
    } catch (...) {
        // Recording a failure can itself fail under memory pressure. The caller
        // still receives its failure value, which is the part that matters.
    }
}

void recordFailure(const char* function, const char* message, const char* code) noexcept {
    setLastError(message, code);
    MC_ERROR(log::Logger(), MC_LOG_EVENT_BRIDGE_CALL_FAILED,
             log::str(MC_LOG_FIELD_METHOD, function), log::str(MC_LOG_FIELD_ERROR, message),
             log::code(code));
}

void recordMisuse(const char* function, const char* reason) noexcept {
    try {
        g_message = std::string("mediacache: ") + (reason != nullptr ? reason : "invalid argument");
        g_code = MC_ERROR_CONFIG_ERROR;
    } catch (...) {
    }
    MC_WARN(log::Logger(), MC_LOG_EVENT_API_MISUSE, log::str(MC_LOG_FIELD_METHOD, function),
            log::reason(reason));
}

}  // namespace mediacache::boundary
