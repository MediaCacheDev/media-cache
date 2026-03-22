#pragma once
#include <string>
#include <functional>
#include <unordered_map>
#include <vector>
#include <mutex>
#include <cstdint>

namespace mediacache {

enum class EventType {
    MediaRequested,
    DownloadStarted,
    DownloadProgress,
    DownloadCompleted,
    DownloadFailed,
    DownloadCancelled,
    CacheHit,
    CacheMiss,
    CacheStored,
    CacheEvicted,
    CacheExpired,
    CacheInvalidated,
    CacheCleared,
    Error
};

struct CacheEvent {
    EventType type;
    std::string key;
    int64_t sizeBytes = 0;
    double latencyMs = 0;
    std::string reason;
    double percent = 0;
    int64_t freedBytes = 0;
};

using EventListener = std::function<void(const CacheEvent&)>;

class EventEmitter {
public:
    // Returns an unsubscribe function
    std::function<void()> on(EventType type, EventListener listener);
    void emit(const CacheEvent& event);
    void removeAllListeners(EventType type);
    void removeAllListeners();
    int listenerCount(EventType type) const;

private:
    mutable std::mutex mutex_;
    std::unordered_map<int, std::pair<EventType, EventListener>> listeners_;
    int nextId_ = 0;
};

}  // namespace mediacache
