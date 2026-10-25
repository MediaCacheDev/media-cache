#include <mediacache/logging.h>

#include <array>
#include <cstring>
#include <string>
#include <vector>
#include <sstream>
#include <thread>

namespace mediacache::log {

namespace {

// Bound context plus call-site fields plus the thread field. Records well
// inside this are the norm; the cap exists so `emit` can use the stack, which
// is what keeps a log call free of allocation.
constexpr int kMaxFields = 32;

/** Left where a query string was, so a reader can tell stripped from absent. */
constexpr const char* kStripped = "?\xE2\x80\xA6";  // "?…"

/** `url`, and anything else whose name ends in "url" - `manifestUrl`, `baseURL`. */
bool isUrlFieldKey(const char* key) noexcept {
    if (key == nullptr) return false;
    const size_t n = std::strlen(key);
    if (n < 3) return false;
    const char* tail = key + (n - 3);
    return (tail[0] == 'u' || tail[0] == 'U') && (tail[1] == 'r' || tail[1] == 'R') &&
           (tail[2] == 'l' || tail[2] == 'L');
}

/**
 * Keeps scheme, host and path - enough to identify what was fetched - and drops
 * everything that authorises fetching it. Mirrors `redactUrl` in the JS core so
 * the same URL reads the same way in both logs.
 */
std::string redactUrlValue(const char* raw) {
    std::string url(raw);

    // Credentials in userinfo are as sensitive as a signature.
    const size_t schemeEnd = url.find("://");
    if (schemeEnd != std::string::npos) {
        const size_t authorityStart = schemeEnd + 3;
        size_t authorityEnd = url.find('/', authorityStart);
        if (authorityEnd == std::string::npos) authorityEnd = url.size();
        const size_t at = url.rfind('@', authorityEnd);
        if (at != std::string::npos && at >= authorityStart) {
            url.erase(authorityStart, at - authorityStart + 1);
        }
    }

    // A signed path can appear with or without a scheme, so the query is cut
    // either way.
    const size_t query = url.find('?');
    if (query != std::string::npos) {
        url.resize(query);
        url += kStripped;
    }
    return url;
}

/**
 * True when a field carries something worth stripping.
 *
 * Two rules, because a signature does not only travel in fields called "url".
 * The default cache key *is* the request URL - query string included - so a
 * name-based rule alone leaks the signature in `cacheKey` on the very first
 * signed request. Any value that looks like an absolute URL is therefore
 * treated as one, whatever the field is called.
 *
 * An app-authored key like `video?id=7` has no scheme and is left alone: it is
 * the caller's own identifier, and mangling it would cost correlation for no
 * safety.
 */
bool needsRedaction(const char* key, const char* value) noexcept {
    if (value == nullptr) return false;
    const bool hasSecret =
        std::strchr(value, '?') != nullptr || std::strchr(value, '@') != nullptr;
    if (!hasSecret) return false;
    if (isUrlFieldKey(key)) return true;
    return std::strstr(value, "://") != nullptr;
}

}  // namespace

int levelFromString(const char* name) noexcept {
    if (name == nullptr) return 0;
    if (std::strcmp(name, "trace") == 0) return MC_LOG_TRACE;
    if (std::strcmp(name, "debug") == 0) return MC_LOG_DEBUG;
    if (std::strcmp(name, "info") == 0) return MC_LOG_INFO;
    if (std::strcmp(name, "warn") == 0) return MC_LOG_WARN;
    if (std::strcmp(name, "error") == 0) return MC_LOG_ERROR;
    if (std::strcmp(name, "silent") == 0) return MC_LOG_SILENT;
    // 0 rather than a default level, so callers can distinguish a typo from a
    // deliberate choice and say so.
    return 0;
}

const char* levelName(int level) noexcept {
    switch (level) {
        case MC_LOG_TRACE: return "trace";
        case MC_LOG_DEBUG: return "debug";
        case MC_LOG_INFO: return "info";
        case MC_LOG_WARN: return "warn";
        case MC_LOG_ERROR: return "error";
        case MC_LOG_SILENT: return "silent";
        default: return "unknown";
    }
}

const char* currentThreadName() noexcept {
    // Formatted once per thread and kept, because the point of the field is to
    // separate interleaved records - it must not cost a stringstream per log
    // call on a download worker.
    static thread_local std::string name = [] {
        std::ostringstream out;
        out << std::this_thread::get_id();
        return out.str();
    }();
    return name.c_str();
}

// ─── LogTarget ───────────────────────────────────────────────────────

LogTarget& LogTarget::process() noexcept {
    // Deliberately never destroyed: detached threads can outlive main's exit,
    // and a record arriving at a destroyed target would be a crash in the
    // logging code - the least helpful place to put one.
    static LogTarget* instance = new LogTarget();
    return *instance;
}

void LogTarget::setSink(mc_log_callback_t cb, void* userData) noexcept {
    std::shared_ptr<const Sink> next;
    if (cb != nullptr) {
        next = std::make_shared<const Sink>(Sink{cb, userData});
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sink_ = next;
    }
    hasSink_.store(cb != nullptr, std::memory_order_release);
}

void LogTarget::setLevel(int level) noexcept { level_.store(level, std::memory_order_relaxed); }

int LogTarget::effectiveLevel() const noexcept {
    const int own = level_.load(std::memory_order_relaxed);
    if (own != 0) return own;
    if (this == &process()) return MC_LOG_WARN;
    return process().effectiveLevel();
}

bool LogTarget::enabled(int level) const noexcept {
    // No sink means nobody is listening, and building fields for a record that
    // will be dropped is the one cost worth avoiding everywhere.
    const bool listening = hasSink_.load(std::memory_order_acquire) ||
                           (this != &process() && process().hasSink_.load(std::memory_order_acquire));
    if (!listening) return false;
    return level >= effectiveLevel();
}

void LogTarget::deliver(int level, const char* event, const Field* fields,
                        int fieldCount) const noexcept {
    std::shared_ptr<const Sink> sink;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sink = sink_;
    }
    // A cache without its own sink still reports to the process-wide one, so
    // that a host can register once and see everything.
    if (!sink && this != &process()) {
        std::lock_guard<std::mutex> lock(process().mutex_);
        sink = process().sink_;
    }
    if (!sink || sink->cb == nullptr) return;

    // Redaction happens here, on the last line before the sink, so that every
    // producer is covered - including call sites written after this and sinks
    // supplied by the host.
    std::array<Field, kMaxFields> scrubbed{};
    std::vector<std::string> owned;
    if (redactUrls_.load(std::memory_order_relaxed)) {
        for (int i = 0; i < fieldCount && i < kMaxFields; ++i) {
            const Field& f = fields[i];
            if (f.type != MC_FIELD_STR || !needsRedaction(f.key, f.s)) continue;
            if (owned.empty()) {
                owned.reserve(static_cast<size_t>(fieldCount));
                for (int j = 0; j < fieldCount && j < kMaxFields; ++j) scrubbed[j] = fields[j];
                fields = scrubbed.data();
            }
            owned.push_back(redactUrlValue(f.s));
            scrubbed[i].s = owned.back().c_str();
        }
    }

    try {
        sink->cb(level, event, fields, fieldCount, sink->userData);
    } catch (...) {
        // Reporting a broken sink through the sink is not an option. Count it
        // and carry on: a host logger that throws must not take the download
        // worker that logged with it.
        sinkThrows_.fetch_add(1, std::memory_order_relaxed);
    }
}

// ─── Logger ──────────────────────────────────────────────────────────

Logger Logger::child(std::initializer_list<Field> bound) const {
    Logger next;
    next.target_ = target_;

    auto fields = std::make_shared<std::vector<BoundField>>();
    if (bound_) *fields = *bound_;
    fields->reserve(fields->size() + bound.size());
    for (const Field& f : bound) {
        if (f.key == nullptr) continue;
        BoundField owned;
        owned.key = f.key;
        owned.type = f.type;
        if (f.type == MC_FIELD_STR) {
            if (f.s == nullptr) continue;
            owned.s = f.s;
        }
        owned.i = f.i;
        owned.d = f.d;
        fields->push_back(std::move(owned));
    }
    next.bound_ = std::move(fields);
    return next;
}

void Logger::emit(int level, const char* event, std::initializer_list<Field> fields) const noexcept {
    emit(level, event, fields.begin(), fields.size());
}

void Logger::emit(int level, const char* event, const Field* fields, size_t fieldCount) const noexcept {
    LogTarget& target = target_ ? *target_ : LogTarget::process();
    const Field* const end = fields != nullptr ? fields + fieldCount : fields;

    std::array<Field, kMaxFields> buffer{};
    int count = 0;

    if (bound_) {
        for (const BoundField& b : *bound_) {
            if (count >= kMaxFields) break;
            buffer[static_cast<size_t>(count)] =
                Field{b.key.c_str(), b.type, b.type == MC_FIELD_STR ? b.s.c_str() : nullptr, b.i,
                      b.d};
            ++count;
        }
    }

    for (const Field* it = fields; it != end; ++it) {
        const Field& f = *it;
        if (count >= kMaxFields) break;
        // log::none() and absent optional strings land here and are dropped, so
        // call sites can pass conditional fields inline.
        if (f.key == nullptr) continue;
        if (f.type == MC_FIELD_STR && f.s == nullptr) continue;
        buffer[static_cast<size_t>(count)] = f;
        ++count;
    }

    if (count < kMaxFields) {
        buffer[static_cast<size_t>(count)] = str(MC_LOG_FIELD_THREAD, currentThreadName());
        ++count;
    }

    target.deliver(level, event, buffer.data(), count);
}

}  // namespace mediacache::log
