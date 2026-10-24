#ifndef MEDIACACHE_LOGGING_H
#define MEDIACACHE_LOGGING_H

// Relative, not `<mediacache/...>`: once these headers are copied into a
// framework the parent of `mediacache/` is not on the include path, and an
// angle include breaks for every plugin author who includes us.
#include "log_events.h"

#include <atomic>
#include <cstdint>
#include <exception>
#include <initializer_list>
#include <memory>
#include <mutex>
#include <string>
#include <type_traits>
#include <vector>

/**
 * Structured logging for the native core.
 *
 * The core does not decide where records go. It emits an event name from
 * log_events.h plus a flat array of typed fields, and whichever host is
 * embedding it - an app's own logger, Timber, OSLog, the JS bridge - receives
 * them through a callback. With no callback registered nothing is emitted at
 * all, which is the right default for a library: printing to someone else's
 * console uninvited is a nuisance, and on mobile it is a nuisance that ships to
 * production.
 *
 * Three properties are worth understanding before adding call sites.
 *
 * **The level is checked before the fields are built.** `MC_LOG_*` expands to a
 * guard around an atomic load, so a disabled record costs a comparison rather
 * than a string format. This matters because the interesting records live in
 * the loops - per-chunk reads, per-fragment appends - where formatting a
 * message that nobody reads would be the single most expensive thing the loop
 * does.
 *
 * **Records can be emitted from any thread.** Download workers, the index flush
 * thread, eviction cleanup, cache sync and detached async threads all log, so
 * the sink is invoked concurrently and every record carries a `thread` field to
 * let interleaved output be untangled again.
 *
 * **Fields are borrowed, not owned.** A `Field` points at memory the caller
 * already has; nothing is copied on the way out, and the sink must copy
 * anything it wants to keep. Bound context (a `Logger`'s `cacheId`) is the one
 * exception - a logger owns its bound strings, because it outlives the call.
 */
namespace mediacache::log {

using Field = mc_log_field_t;

/**
 * A field that is dropped rather than emitted. Optional context is common -
 * a cache key that isn't known yet, a byte count that doesn't apply - and
 * `cond ? log::str(k, v) : log::none()` reads better at the call site than
 * duplicating the whole emit in both branches.
 */
inline Field none() noexcept { return Field{nullptr, MC_FIELD_STR, nullptr, 0, 0.0}; }

inline Field str(const char* key, const char* value) noexcept {
    // A null string is dropped rather than emitted as an empty one: absent and
    // empty mean different things to whoever reads the record.
    if (value == nullptr) return none();
    return Field{key, MC_FIELD_STR, value, 0, 0.0};
}

/** Borrows the string's buffer, so `value` must outlive the emit call. */
inline Field str(const char* key, const std::string& value) noexcept {
    if (value.empty()) return none();
    return Field{key, MC_FIELD_STR, value.c_str(), 0, 0.0};
}

/**
 * One overload for every integer width, so that call sites can pass whatever
 * they already have - `int`, `size_t`, `int64_t` - without a cast at each one.
 */
template <class T, class = std::enable_if_t<std::is_integral_v<T>>>
inline Field i64(const char* key, T value) noexcept {
    return Field{key, MC_FIELD_I64, nullptr, static_cast<int64_t>(value), 0.0};
}

inline Field f64(const char* key, double value) noexcept {
    return Field{key, MC_FIELD_F64, nullptr, 0, value};
}

inline Field boolean(const char* key, bool value) noexcept {
    return Field{key, MC_FIELD_BOOL, nullptr, value ? 1 : 0, 0.0};
}

/** The `error` field, taken from an exception's message. */
inline Field err(const std::exception& e) noexcept {
    return Field{MC_LOG_FIELD_ERROR, MC_FIELD_STR, e.what(), 0, 0.0};
}

/** The `errorCode` field, from one of the MC_ERROR_* constants. */
inline Field code(const char* errorCode) noexcept { return str(MC_LOG_FIELD_ERROR_CODE, errorCode); }

/** The `reason` field - why this happened, in the vocabulary's short form. */
inline Field reason(const char* value) noexcept { return str(MC_LOG_FIELD_REASON, value); }

/** Level names as they appear in JSON config: "trace" … "silent". */
int levelFromString(const char* name) noexcept;
const char* levelName(int level) noexcept;

/**
 * A destination plus the level it wants, shared by every logger that writes to
 * it. One instance exists per cache, plus one process-wide instance for records
 * that belong to no cache - a config so malformed that construction failed has
 * nowhere else to go.
 *
 * Callbacks may be swapped while other threads are emitting; a record already
 * past the level check may still reach the outgoing callback, so hosts should
 * keep their sink valid until the cache is destroyed.
 */
class LogTarget {
public:
    LogTarget() = default;

    /** Sets both callback and user data. A null callback silences this target. */
    void setSink(mc_log_callback_t cb, void* userData) noexcept;

    /**
     * `MC_LOG_SILENT` disables, and 0 means "unset" - inherit the process-wide
     * level, so that a host can raise verbosity globally without knowing which
     * caches exist.
     */
    void setLevel(int level) noexcept;
    int level() const noexcept { return level_.load(std::memory_order_relaxed); }

    /** The level actually in force, after inheritance is resolved. */
    int effectiveLevel() const noexcept;

    bool enabled(int level) const noexcept;

    /**
     * Strips the query string and any userinfo from URL-shaped fields before
     * they reach the sink (design §9). On by default and applied here rather
     * than at the call sites, so a third-party sink cannot receive an
     * unredacted URL and a new call site cannot forget.
     *
     * Turn it off only for local debugging: we cache *signed* URLs, so raw
     * URLs in a log aggregator are S3 signatures in a log aggregator.
     */
    void setRedactUrls(bool redact) noexcept {
        redactUrls_.store(redact, std::memory_order_relaxed);
    }
    bool redactUrls() const noexcept { return redactUrls_.load(std::memory_order_relaxed); }

    /** Delivers one record. Called only after `enabled()` has said yes. */
    void deliver(int level, const char* event, const Field* fields, int fieldCount) const noexcept;

    /** The process-wide target: the fallback sink, and the parent of unset levels. */
    static LogTarget& process() noexcept;

private:
    struct Sink {
        mc_log_callback_t cb = nullptr;
        void* userData = nullptr;
    };

    mutable std::mutex mutex_;
    std::shared_ptr<const Sink> sink_;
    std::atomic<int> level_{0};
    // Mirrors `sink_ != nullptr` so `enabled()` never takes the mutex. A stale
    // read costs one wasted record's worth of field building, never a crash.
    std::atomic<bool> hasSink_{false};
    // Fail-safe default: a target nobody configured still redacts.
    std::atomic<bool> redactUrls_{true};
    // A sink that throws is reported nowhere - there is nothing left to report
    // it to - so it is recorded here instead, for tests and for anyone
    // wondering why their records stopped.
    mutable std::atomic<int64_t> sinkThrows_{0};

public:
    int64_t sinkThrowCount() const noexcept { return sinkThrows_.load(std::memory_order_relaxed); }
};

/**
 * The handle subsystems hold. Copyable and cheap: it is a pointer to a shared
 * target plus whatever context has been bound to it.
 *
 * A default-constructed logger writes to the process-wide target, which is what
 * standalone use of a subsystem (and most of the test suite) wants - records
 * still work, they just aren't attributed to a cache.
 */
class Logger {
public:
    Logger() = default;
    explicit Logger(std::shared_ptr<LogTarget> target) : target_(std::move(target)) {}

    /**
     * A logger writing to the same place with extra fields on every record.
     * Bound strings are copied, since a child outlives the call that made it.
     */
    Logger child(std::initializer_list<Field> bound) const;

    bool enabled(int level) const noexcept {
        return target_ ? target_->enabled(level) : LogTarget::process().enabled(level);
    }

    void emit(int level, const char* event, std::initializer_list<Field> fields) const noexcept;
    void emit(int level, const char* event, const Field* fields, size_t count) const noexcept;

    const std::shared_ptr<LogTarget>& target() const noexcept { return target_; }

private:
    struct BoundField {
        std::string key;
        int type = MC_FIELD_STR;
        std::string s;
        int64_t i = 0;
        double d = 0.0;
    };

    std::shared_ptr<LogTarget> target_;
    std::shared_ptr<const std::vector<BoundField>> bound_;
};

/** Identifies the emitting thread; stable for the thread's lifetime. */
const char* currentThreadName() noexcept;

}  // namespace mediacache::log

/**
 * Emit if the level is enabled. The guard is the whole point: everything after
 * the comma - every `log::str`, every `std::to_string` - is skipped when the
 * level is off.
 *
 *   MC_WARN(log_, MC_LOG_EVENT_STORAGE_WRITE_FAILED,
 *           log::str(MC_LOG_FIELD_CACHE_KEY, key),
 *           log::i64(MC_LOG_FIELD_BYTES, bytes));
 */
#define MC_LOG(logger, level, event, ...)                     \
    do {                                                         \
        const auto& _mc_log = (logger);                          \
        if (_mc_log.enabled(level)) {                             \
            _mc_log.emit((level), (event), {__VA_ARGS__});        \
        }                                                        \
    } while (0)

#define MC_TRACE(logger, event, ...) MC_LOG(logger, MC_LOG_TRACE, event, ##__VA_ARGS__)
#define MC_DEBUG(logger, event, ...) MC_LOG(logger, MC_LOG_DEBUG, event, ##__VA_ARGS__)
#define MC_INFO(logger, event, ...) MC_LOG(logger, MC_LOG_INFO, event, ##__VA_ARGS__)
#define MC_WARN(logger, event, ...) MC_LOG(logger, MC_LOG_WARN, event, ##__VA_ARGS__)
#define MC_ERROR(logger, event, ...) MC_LOG(logger, MC_LOG_ERROR, event, ##__VA_ARGS__)

#endif  // MEDIACACHE_LOGGING_H
