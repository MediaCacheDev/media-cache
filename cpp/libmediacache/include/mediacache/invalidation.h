#pragma once
#include "cache_index.h"
#include "logging.h"
#include "event_emitter.h"
#include <string>
#include <regex>
#include <vector>

namespace mediacache {

class RangeStore;  // forward declaration

enum class InvalidationMode { Hard, Soft };

class InvalidationEngine {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    InvalidationEngine(CacheIndex& index, RangeStore& store, EventEmitter& events);

    void invalidateByCacheKey(const std::string& cacheKey, InvalidationMode mode = InvalidationMode::Hard);
    /**
     * Invalidate a known set of keys in one call. Returns how many of them had
     * an entry, so a caller handing over a list built from stale state learns
     * what was actually there.
     *
     * A hard invalidation deletes every key's bytes first, then drops all the
     * rows in a single index pass, so the index is never held across file I/O
     * and readers see one transition rather than N. The bytes themselves are
     * still deleted one at a time - a filesystem offers nothing better.
     */
    int invalidateMany(const std::vector<std::string>& cacheKeys,
                       InvalidationMode mode = InvalidationMode::Hard);
    int invalidateByPattern(const std::string& globOrRegex, InvalidationMode mode = InvalidationMode::Hard);
    int invalidateByTag(const std::string& tag, InvalidationMode mode = InvalidationMode::Hard);
    void clearAll();

private:

    log::Logger log_;
    CacheIndex& index_;
    RangeStore& store_;
    EventEmitter& events_;

    /** Invalidate one key. Returns whether it had an entry to begin with. */
    bool doInvalidate(const std::string& cacheKey, InvalidationMode mode);
    void notifyInvalidated(const std::string& cacheKey, InvalidationMode mode);
    std::string globToRegex(const std::string& glob) const;
};

}  // namespace mediacache
