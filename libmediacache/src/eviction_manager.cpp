#include <mediacache/eviction_manager.h>
#include <mediacache/range_store.h>
#include <chrono>

namespace mediacache {

EvictionManager::EvictionManager(CacheIndex& index, RangeStore& store, EvictionConfig config)
    : index_(index), store_(store), config_(config) {}

EvictionManager::~EvictionManager() {
    stopBackgroundCleanup();
}

int EvictionManager::evict() {
    int total = evictExpired();

    if (index_.getTotalCachedSize() > config_.maxCacheSize) {
        total += evictLRU(config_.maxCacheSize);
    }

    return total;
}

int EvictionManager::evictExpired() {
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    auto expired = index_.getExpired(now);
    for (const auto& key : expired) {
        store_.deleteAll(key);
        index_.remove(key);
    }
    return static_cast<int>(expired.size());
}

int EvictionManager::evictLRU(int64_t targetSize) {
    int count = 0;
    while (index_.getTotalCachedSize() > targetSize) {
        auto lruKeys = index_.getLRUKeys(10);
        if (lruKeys.empty()) break;

        for (const auto& key : lruKeys) {
            store_.deleteAll(key);
            index_.remove(key);
            count++;
            if (index_.getTotalCachedSize() <= targetSize) break;
        }
    }
    return count;
}

bool EvictionManager::checkAndEvict(const std::string& key) {
    if (!config_.lazyTTLCheck) return false;

    auto entry = index_.get(key);
    if (!entry.has_value()) return false;

    if (entry->expiresAt > 0) {
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();

        if (entry->expiresAt < now) {
            store_.deleteAll(key);
            index_.remove(key);
            return true;
        }
    }

    return false;
}

void EvictionManager::startBackgroundCleanup() {
    if (running_.exchange(true)) return;

    cleanupThread_ = std::thread([this]() {
        std::unique_lock<std::mutex> lock(cvMutex_);
        while (running_.load()) {
            cv_.wait_for(lock, std::chrono::milliseconds(config_.cleanupIntervalMs),
                         [this]() { return !running_.load(); });

            if (running_.load()) {
                evict();
            }
        }
    });
}

void EvictionManager::stopBackgroundCleanup() {
    if (!running_.exchange(false)) return;

    {
        std::lock_guard<std::mutex> lock(cvMutex_);
    }
    cv_.notify_all();

    if (cleanupThread_.joinable()) {
        cleanupThread_.join();
    }
}

int64_t EvictionManager::currentCacheSize() const {
    return index_.getTotalCachedSize();
}

int64_t EvictionManager::maxCacheSize() const {
    return config_.maxCacheSize;
}

double EvictionManager::usagePercent() const {
    return static_cast<double>(currentCacheSize()) / config_.maxCacheSize * 100.0;
}

}  // namespace mediacache
