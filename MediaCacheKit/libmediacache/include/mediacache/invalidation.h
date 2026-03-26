#pragma once
#include "cache_index.h"
#include "event_emitter.h"
#include <string>
#include <regex>

namespace mediacache {

class RangeStore;  // forward declaration

enum class InvalidationMode { Hard, Soft };

class InvalidationEngine {
public:
    InvalidationEngine(CacheIndex& index, RangeStore& store, EventEmitter& events);

    void invalidateByKey(const std::string& key, InvalidationMode mode = InvalidationMode::Hard);
    int invalidateByPattern(const std::string& globOrRegex, InvalidationMode mode = InvalidationMode::Hard);
    int invalidateByTag(const std::string& tag, InvalidationMode mode = InvalidationMode::Hard);
    void clearAll();

private:
    CacheIndex& index_;
    RangeStore& store_;
    EventEmitter& events_;

    void doInvalidate(const std::string& key, InvalidationMode mode);
    std::string globToRegex(const std::string& glob) const;
};

}  // namespace mediacache
