#pragma once
#include "cache_index.h"
#include <cstdint>
#include <cmath>
#include <thread>
#include <atomic>
#include <mutex>
#include <condition_variable>

namespace mediacache {

class RangeStore;  // forward declaration

enum class EvictionPolicy { LRU, LFU, Decay };

struct EvictionConfig {
    int64_t maxCacheSize = 500 * 1024 * 1024;  // 500MB default
    int64_t cleanupIntervalMs = 3600000;         // 1 hour
    bool lazyTTLCheck = true;

    EvictionPolicy policy = EvictionPolicy::Decay;
    int64_t decayHalfLifeMs = 604800000;  // 7 days
    double sizeWeight = 0.0;              // neutral
    double ageWeight = 0.0;               // neutral
};

class EvictionManager {
public:
    EvictionManager(CacheIndex& index, RangeStore& store, EvictionConfig config = {});
    ~EvictionManager();

    int evict();
    bool checkAndEvict(const std::string& key);

    void startBackgroundCleanup();
    void stopBackgroundCleanup();

    int64_t currentCacheSize() const;
    int64_t maxCacheSize() const;
    double usagePercent() const;

private:
    CacheIndex& index_;
    RangeStore& store_;
    EvictionConfig config_;
    std::thread cleanupThread_;
    std::atomic<bool> running_{false};
    std::mutex cvMutex_;
    std::condition_variable cv_;

    int evictExpired();
    int evictLRU(int64_t targetSize);
    int evictByPolicy(int64_t targetSize);
    double lambda() const;
};

}  // namespace mediacache
