#pragma once
#include "cache_index.h"
#include "event_emitter.h"
#include <string>
#include <vector>
#include <thread>
#include <atomic>
#include <mutex>
#include <condition_variable>

namespace mediacache {

class RangeStore;

struct SyncResult {
    std::vector<std::string> orphanedEntries;
    std::vector<std::string> orphanedFiles;
    int removedOrphanedFiles = 0;
    int repairedEntries = 0;
};

struct SyncConfig {
    bool onStartup = false;
    bool periodic = false;
    int64_t intervalMs = 3600000;
    bool removeOrphanedFiles = true;
};

class CacheSyncEngine {
public:
    CacheSyncEngine(CacheIndex& index, RangeStore& store, EventEmitter& events);
    ~CacheSyncEngine();

    SyncResult sync(bool removeOrphans = true);
    void startPeriodicSync(int64_t intervalMs);
    void stopPeriodicSync();

private:
    CacheIndex& index_;
    RangeStore& store_;
    EventEmitter& events_;
    std::thread syncThread_;
    std::atomic<bool> running_{false};
    std::mutex cvMutex_;
    std::condition_variable cv_;
};

}  // namespace mediacache
