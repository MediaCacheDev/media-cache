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

std::function<void()> EventEmitter::onForKey(EventType type, const std::string& key, EventListener listener,
                                             bool wantsRanges) {
    const ListenerId id = nextId_.fetch_add(1, std::memory_order_relaxed);
    {
        std::lock_guard<std::mutex> lock(mutex_);
        perKey_[type][key].push_back(Slot{id, std::move(listener)});
        if (wantsRanges) rangeWanters_[key]++;
    }
    // Hold the key by value so the unsubscribe lambda is safe to call after
    // the original `key` argument goes out of scope on the caller side.
    return [this, type, key, id, wantsRanges]() {
        std::lock_guard<std::mutex> lock(mutex_);
        if (wantsRanges) {
            auto rwIt = rangeWanters_.find(key);
            if (rwIt != rangeWanters_.end() && --rwIt->second <= 0) {
                rangeWanters_.erase(rwIt);
            }
        }
        auto outerIt = perKey_.find(type);
        if (outerIt == perKey_.end()) return;
        auto& byKey = outerIt->second;
        auto innerIt = byKey.find(key);
        if (innerIt == byKey.end()) return;
        auto& vec = innerIt->second;
        for (auto vit = vec.begin(); vit != vec.end(); ++vit) {
            if (vit->id == id) {
                vec.erase(vit);
                break;
            }
        }
        if (vec.empty()) {
            byKey.erase(innerIt);
            if (byKey.empty()) perKey_.erase(outerIt);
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
        auto pit = perKey_.find(event.type);
        if (pit != perKey_.end()) {
            auto kit = pit->second.find(event.key);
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
                     log::str(MC_LOG_FIELD_CACHE_KEY, event.key),
                     log::str(MC_LOG_FIELD_ERROR, e.what()));
        } catch (...) {
            MC_ERROR(log_, MC_LOG_EVENT_LISTENER_THREW,
                     log::str(MC_LOG_FIELD_EVENT, eventTypeName(event.type)),
                     log::str(MC_LOG_FIELD_CACHE_KEY, event.key),
                     log::reason("unknown-exception"));
        }
    }
}

bool EventEmitter::hasListenersFor(EventType type) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto cit = cacheLevel_.find(type);
    if (cit != cacheLevel_.end() && !cit->second.empty()) return true;
    auto pit = perKey_.find(type);
    return pit != perKey_.end() && !pit->second.empty();
}

bool EventEmitter::hasListenersFor(EventType type, const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto cit = cacheLevel_.find(type);
    if (cit != cacheLevel_.end() && !cit->second.empty()) return true;
    auto pit = perKey_.find(type);
    if (pit == perKey_.end()) return false;
    auto kit = pit->second.find(key);
    return kit != pit->second.end() && !kit->second.empty();
}

bool EventEmitter::keyWantsRanges(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = rangeWanters_.find(key);
    return it != rangeWanters_.end() && it->second > 0;
}

void EventEmitter::removeAllListeners(EventType type) {
    std::lock_guard<std::mutex> lock(mutex_);
    cacheLevel_.erase(type);
    perKey_.erase(type);
}

void EventEmitter::removeAllListeners() {
    std::lock_guard<std::mutex> lock(mutex_);
    cacheLevel_.clear();
    perKey_.clear();
}

int EventEmitter::listenerCount(EventType type) const {
    std::lock_guard<std::mutex> lock(mutex_);
    int total = 0;
    auto cit = cacheLevel_.find(type);
    if (cit != cacheLevel_.end()) total += static_cast<int>(cit->second.size());
    auto pit = perKey_.find(type);
    if (pit != perKey_.end()) {
        for (const auto& [_k, vec] : pit->second) total += static_cast<int>(vec.size());
    }
    return total;
}

int EventEmitter::listenerCount(EventType type, const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto pit = perKey_.find(type);
    if (pit == perKey_.end()) return 0;
    auto kit = pit->second.find(key);
    return kit == pit->second.end() ? 0 : static_cast<int>(kit->second.size());
}

}  // namespace mediacache
