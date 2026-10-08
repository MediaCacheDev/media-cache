#include <mediacache/event_emitter.h>
#include <functional>

namespace mediacache {

std::function<void()> EventEmitter::on(EventType type, EventListener listener) {
    const ListenerId id = nextId_.fetch_add(1, std::memory_order_relaxed);
    {
        std::lock_guard<std::mutex> lock(mutex_);
        cacheLevel_[type].push_back(Slot{id, std::move(listener)});
    }
    return [this, type, id]() {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = cacheLevel_.find(type);
        if (it == cacheLevel_.end()) return;
        auto& vec = it->second;
        for (auto vit = vec.begin(); vit != vec.end(); ++vit) {
            if (vit->id == id) {
                vec.erase(vit);
                break;
            }
        }
        if (vec.empty()) cacheLevel_.erase(it);
    };
}

std::function<void()> EventEmitter::onForCacheKey(EventType type, const std::string& cacheKey, EventListener listener,
                                             bool wantsRanges) {
    const ListenerId id = nextId_.fetch_add(1, std::memory_order_relaxed);
    {
        std::lock_guard<std::mutex> lock(mutex_);
        perCacheKey_[type][cacheKey].push_back(Slot{id, std::move(listener)});
        if (wantsRanges) rangeWanters_[cacheKey]++;
    }
    // Hold the key by value so the unsubscribe lambda is safe to call after
    // the original `cacheKey` argument goes out of scope on the caller side.
    return [this, type, cacheKey, id, wantsRanges]() {
        std::lock_guard<std::mutex> lock(mutex_);
        if (wantsRanges) {
            auto rwIt = rangeWanters_.find(cacheKey);
            if (rwIt != rangeWanters_.end() && --rwIt->second <= 0) {
                rangeWanters_.erase(rwIt);
            }
        }
        auto outerIt = perCacheKey_.find(type);
        if (outerIt == perCacheKey_.end()) return;
        auto& byCacheKey = outerIt->second;
        auto innerIt = byCacheKey.find(cacheKey);
        if (innerIt == byCacheKey.end()) return;
        auto& vec = innerIt->second;
        for (auto vit = vec.begin(); vit != vec.end(); ++vit) {
            if (vit->id == id) {
                vec.erase(vit);
                break;
            }
        }
        if (vec.empty()) {
            byCacheKey.erase(innerIt);
            if (byCacheKey.empty()) perCacheKey_.erase(outerIt);
        }
    };
}

void EventEmitter::emit(const CacheEvent& event) {
    // Snapshot listeners under the lock so we never invoke a callback while
    // holding the mutex (callbacks may re-enter the emitter).
    std::vector<EventListener> snapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto cit = cacheLevel_.find(event.type);
        if (cit != cacheLevel_.end()) {
            snapshot.reserve(cit->second.size());
            for (const auto& slot : cit->second) snapshot.push_back(slot.fn);
        }
        auto pit = perCacheKey_.find(event.type);
        if (pit != perCacheKey_.end()) {
            auto kit = pit->second.find(event.cacheKey);
            if (kit != pit->second.end()) {
                snapshot.reserve(snapshot.size() + kit->second.size());
                for (const auto& slot : kit->second) snapshot.push_back(slot.fn);
            }
        }
    }
    for (const auto& fn : snapshot) {
        // One bad listener must not block the rest, nor unwind into the worker
        // thread that emitted. But a listener that throws is an app bug that
        // used to leave no trace on any channel - its events simply stopped
        // arriving.
        try {
            fn(event);
        } catch (const std::exception& e) {
            MC_ERROR(log_, MC_LOG_EVENT_LISTENER_THREW,
                     log::str(MC_LOG_FIELD_EVENT, eventTypeName(event.type)),
                     log::str(MC_LOG_FIELD_CACHE_KEY, event.cacheKey),
                     log::str(MC_LOG_FIELD_ERROR, e.what()));
        } catch (...) {
            MC_ERROR(log_, MC_LOG_EVENT_LISTENER_THREW,
                     log::str(MC_LOG_FIELD_EVENT, eventTypeName(event.type)),
                     log::str(MC_LOG_FIELD_CACHE_KEY, event.cacheKey),
                     log::reason("unknown-exception"));
        }
    }
}

bool EventEmitter::hasListenersFor(EventType type) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto cit = cacheLevel_.find(type);
    if (cit != cacheLevel_.end() && !cit->second.empty()) return true;
    auto pit = perCacheKey_.find(type);
    return pit != perCacheKey_.end() && !pit->second.empty();
}

bool EventEmitter::hasListenersFor(EventType type, const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto cit = cacheLevel_.find(type);
    if (cit != cacheLevel_.end() && !cit->second.empty()) return true;
    auto pit = perCacheKey_.find(type);
    if (pit == perCacheKey_.end()) return false;
    auto kit = pit->second.find(cacheKey);
    return kit != pit->second.end() && !kit->second.empty();
}

bool EventEmitter::cacheKeyWantsRanges(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = rangeWanters_.find(cacheKey);
    return it != rangeWanters_.end() && it->second > 0;
}

void EventEmitter::removeAllListeners(EventType type) {
    std::lock_guard<std::mutex> lock(mutex_);
    cacheLevel_.erase(type);
    perCacheKey_.erase(type);
}

void EventEmitter::removeAllListeners() {
    std::lock_guard<std::mutex> lock(mutex_);
    cacheLevel_.clear();
    perCacheKey_.clear();
}

int EventEmitter::listenerCount(EventType type) const {
    std::lock_guard<std::mutex> lock(mutex_);
    int total = 0;
    auto cit = cacheLevel_.find(type);
    if (cit != cacheLevel_.end()) total += static_cast<int>(cit->second.size());
    auto pit = perCacheKey_.find(type);
    if (pit != perCacheKey_.end()) {
        for (const auto& [_k, vec] : pit->second) total += static_cast<int>(vec.size());
    }
    return total;
}

int EventEmitter::listenerCount(EventType type, const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto pit = perCacheKey_.find(type);
    if (pit == perCacheKey_.end()) return 0;
    auto kit = pit->second.find(cacheKey);
    return kit == pit->second.end() ? 0 : static_cast<int>(kit->second.size());
}

}  // namespace mediacache
