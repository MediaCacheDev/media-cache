#pragma once
#include <string>
#include <functional>
#include <unordered_map>
#include <vector>
#include <mutex>
#include <cstdint>

namespace mediacache {

enum class EventType {
    MediaRequested,     // 0
    DownloadStarted,    // 1
    DownloadProgress,   // 2
    DownloadCompleted,  // 3
    DownloadFailed,     // 4
    DownloadCancelled,  // 5
    CacheHit,           // 6
    CacheMiss,          // 7
    CacheStored,        // 8
    CacheEvicted,       // 9
    CacheExpired,       // 10
    CacheInvalidated,   // 11
    CacheCleared,       // 12
    CacheSyncOrphaned,  // 13
    CacheSyncCompleted, // 14
    Error,              // 15
    EntryRevalidated    // 16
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
