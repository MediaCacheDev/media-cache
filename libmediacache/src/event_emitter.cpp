#include <mediacache/event_emitter.h>
#include <vector>

namespace mediacache {

std::function<void()> EventEmitter::on(EventType type, EventListener listener) {
    std::lock_guard<std::mutex> lock(mutex_);
    int id = nextId_++;
    listeners_.emplace(id, std::make_pair(type, std::move(listener)));
    return [this, id]() {
        std::lock_guard<std::mutex> lock(mutex_);
        listeners_.erase(id);
    };
}

void EventEmitter::emit(const CacheEvent& event) {
    std::vector<EventListener> snapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& [id, entry] : listeners_) {
            if (entry.first == event.type) {
                snapshot.push_back(entry.second);
            }
        }
    }
    for (const auto& listener : snapshot) {
        listener(event);
    }
}

void EventEmitter::removeAllListeners(EventType type) {
    std::lock_guard<std::mutex> lock(mutex_);
    for (auto it = listeners_.begin(); it != listeners_.end();) {
        if (it->second.first == type) {
            it = listeners_.erase(it);
        } else {
            ++it;
        }
    }
}

void EventEmitter::removeAllListeners() {
    std::lock_guard<std::mutex> lock(mutex_);
    listeners_.clear();
}

int EventEmitter::listenerCount(EventType type) const {
    std::lock_guard<std::mutex> lock(mutex_);
    int count = 0;
    for (const auto& [id, entry] : listeners_) {
        if (entry.first == type) {
            ++count;
        }
    }
    return count;
}

}  // namespace mediacache
