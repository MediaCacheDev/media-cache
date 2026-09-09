#include <mediacache/invalidation.h>
#include <cstdint>
#include <mediacache/range_store.h>

namespace mediacache {

InvalidationEngine::InvalidationEngine(CacheIndex& index, RangeStore& store, EventEmitter& events)
    : index_(index), store_(store), events_(events) {}

void InvalidationEngine::invalidateByKey(const std::string& key, InvalidationMode mode) {
    doInvalidate(key, mode);
}

int InvalidationEngine::invalidateByPattern(const std::string& globOrRegex, InvalidationMode mode) {
    std::string regexStr = globToRegex(globOrRegex);
    std::regex pattern(regexStr);

    auto entries = index_.getAll();
    int count = 0;
    for (const auto& entry : entries) {
        if (std::regex_match(entry.key, pattern)) {
            doInvalidate(entry.key, mode);
            count++;
        }
    }
    return count;
}

int InvalidationEngine::invalidateByTag(const std::string& tag, InvalidationMode mode) {
    auto entries = index_.getByTag(tag);
    int count = 0;
    for (const auto& entry : entries) {
        doInvalidate(entry.key, mode);
        count++;
    }
    return count;
}

void InvalidationEngine::clearAll() {
    auto entries = index_.getAll();
    for (const auto& entry : entries) {
        doInvalidate(entry.key, InvalidationMode::Hard);
    }

    // Wipe ALL data from disk — catches data not tracked by the index
    // (e.g. downloads via enqueueDownload/requestRange that bypass the strategy engine)
    store_.deleteAllData();

    // Deleting everything is the kind of thing people later insist they never
    // asked for, so it is reported at info even in a quiet log.
    MC_INFO(log_, MC_LOG_EVENT_CACHE_CLEARED,
            log::i64(MC_LOG_FIELD_COUNT, static_cast<int64_t>(entries.size())));

    CacheEvent event{};
    event.type = EventType::CacheCleared;
    events_.emit(event);
}

void InvalidationEngine::doInvalidate(const std::string& key, InvalidationMode mode) {
    if (mode == InvalidationMode::Hard) {
        store_.deleteAll(key);
        index_.remove(key);
    } else {
        auto entry = index_.get(key);
        if (entry.has_value()) {
            CacheEntry updated = *entry;
            updated.expiresAt = 0;
            // A soft invalidation says "check this again", which is the same
            // instruction an active suppression window is currently refusing.
            // Leaving the record would make `invalidate(key, Soft)` a no-op on
            // exactly the assets a caller reaches for it about.
            const bool hadFailure = updated.failure.has_value();
            updated.failure.reset();
            if (hadFailure && isFailureOnlyEntry(*entry)) {
                // The row existed only to carry the record, so it goes too
                // rather than lingering as a zero-byte entry.
                index_.remove(key);
            } else {
                index_.put(updated);
            }
        }
    }

    MC_DEBUG(log_, MC_LOG_EVENT_CACHE_INVALIDATED,
             log::str(MC_LOG_FIELD_MODE, mode == InvalidationMode::Hard ? "hard" : "soft"),
             log::str(MC_LOG_FIELD_CACHE_KEY, key));

    CacheEvent event{};
    event.type = EventType::CacheInvalidated;
    event.key = key;
    events_.emit(event);
}

std::string InvalidationEngine::globToRegex(const std::string& glob) const {
    std::string result = "^";
    for (char c : glob) {
        switch (c) {
            case '*': result += ".*"; break;
            case '?': result += "."; break;
            case '.': result += "\\."; break;
            case '(': result += "\\("; break;
            case ')': result += "\\)"; break;
            case '[': result += "\\["; break;
            case ']': result += "\\]"; break;
            case '{': result += "\\{"; break;
            case '}': result += "\\}"; break;
            case '+': result += "\\+"; break;
            case '^': result += "\\^"; break;
            case '$': result += "\\$"; break;
            case '|': result += "\\|"; break;
            case '\\': result += "\\\\"; break;
            default: result += c; break;
        }
    }
    result += "$";
    return result;
}

}  // namespace mediacache
