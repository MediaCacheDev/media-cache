#pragma once
#include "cache_index.h"
#include "logging.h"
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

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    CacheSyncEngine(CacheIndex& index, RangeStore& store, EventEmitter& events);
    ~CacheSyncEngine();

    SyncResult sync(bool removeOrphans = true);
    void startPeriodicSync(int64_t intervalMs);
    void stopPeriodicSync();

private:

    log::Logger log_;
    CacheIndex& index_;
    RangeStore& store_;
    EventEmitter& events_;
    std::thread syncThread_;
    std::atomic<bool> running_{false};
    std::mutex cvMutex_;
    std::condition_variable cv_;
};

}  // namespace mediacache
