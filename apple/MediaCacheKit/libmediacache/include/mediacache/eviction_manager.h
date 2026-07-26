#pragma once
#include "cache_index.h"
#include "logging.h"
#include "eviction_policy.h"
#include "event_emitter.h"
#include <cstdint>
#include <cmath>
#include <thread>
#include <atomic>
#include <mutex>
#include <condition_variable>
#include <memory>
#include <functional>
#include <string>

namespace mediacache {

class RangeStore;  // forward declaration
class CachePluginRegistry;

struct ProactiveSweepConfig {
    bool enabled = false;
    double targetPercent = 50.0;    // 0-100
    double intervalHours = 24.0;
};

struct IdleCacheDecayConfig {
    bool enabled = false;
    double halfLifeDays = 7.0;
    int64_t minBudgetBytes = 0;
    double sweepIntervalHours = 12.0;
};

/** How much of the cache a single storage-pressure round may sacrifice. */
enum class StoragePressureAggressiveness { Gentle, Moderate, Aggressive };

/**
 * Storage-pressure eviction (storage-pressure design §2): opt-in, reacts to
 * low device free space by evicting the least important entries (via the
 * configured eviction policy) instead of letting the OS delete files blindly.
 * The core never reads platform storage APIs — free bytes are pushed in
 * (`checkStoragePressure`) or polled from an installed provider on the
 * background-cleanup tick.
 */
struct StoragePressureConfig {
    bool enabled = false;
    /** React when device free space drops below this. */
    int64_t thresholdBytes = 1024LL * 1024 * 1024;       // 1 GB
    /** Try to free space until the device has at least this much free. */
    int64_t targetFreeBytes = 2LL * 1024 * 1024 * 1024;  // 2 GB
    /** Never shrink the cache below this size. */
    int64_t minBudgetBytes = 10 * 1024 * 1024;           // 10 MB
    StoragePressureAggressiveness aggressiveness =
        StoragePressureAggressiveness::Moderate;
    /** Hysteresis: at most one eviction round per this many ms. */
    int64_t cooldownMs = 60'000;
};

struct VideoChunkingConfig {
    bool enabled = true;
    int64_t chunkSizeBytes = 2 * 1024 * 1024;  // 2MB default (progressive only)
    std::string defaultEvictionGranularity = "chunk";  // "video" or "chunk"
    /**
     * Cache-level default physical storage shape for single-source video:
     * `"sparse"` (default — one file per key, chunk eviction is index-only) or
     * `"segmented"` (fixed-size segment files, chunk eviction reclaims real
     * disk per segment). Per-session `StreamingConfig::videoStorageMode` wins.
     * Mirrors the web `MediaCacheConfig.videoStorageMode` default.
     */
    std::string defaultStorageMode = "sparse";
    /**
     * Segment-file size in bytes for `"segmented"` storage. `0` (default) means
     * "use `chunkSizeBytes`", which aligns each segment file 1:1 with an
     * eviction chunk so a chunk eviction reclaims exactly one segment file.
     */
    int64_t segmentSizeBytes = 0;
};

struct EvictionConfig {
    int64_t maxCacheSize = 500 * 1024 * 1024;  // 500MB default
    int64_t cleanupIntervalMs = 3600000;         // 1 hour
    bool lazyTTLCheck = true;
    std::shared_ptr<IEvictionPolicy> policy;
    ProactiveSweepConfig proactiveSweep;
    IdleCacheDecayConfig idleCacheDecay;
    StoragePressureConfig storagePressure;
    VideoChunkingConfig videoChunking;
};

class EvictionManager {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    EvictionManager(CacheIndex& index, RangeStore& store, EvictionConfig config = {});
    ~EvictionManager();

    int evict();
    // Size-based eviction only — preserves expired entries so SWR callers can
    // still serve them stale. Mirrors the JS `enforceSizeLimit()` behavior.
    // Called inline after `MediaCache::get()` / `put()`. Full expiry-based
    // eviction runs in the background sweep (`runBackgroundSweep`).
    int enforceSizeLimit();
    bool checkAndEvict(const std::string& key);

    void startBackgroundCleanup();
    void stopBackgroundCleanup();

    int64_t currentCacheSize() const;
    int64_t maxCacheSize() const;
    double usagePercent() const;

    IEvictionPolicy* policy() const { return config_.policy.get(); }
    void touch(const std::string& key);

    void markActive();
    int64_t lastActiveAt() const;

    // Reclaim down to `proactiveSweep.targetPercent` of maxCacheSize. Runs
    // on demand regardless of `proactiveSweep.enabled` — that flag only
    // controls the automatic timer (runBackgroundSweep / background cleanup).
    int runProactiveSweep();
    int runIdleSweep();
    // Automatic aggregate sweep; honours the enable flags for each sub-sweep.
    int runBackgroundSweep();

    int64_t computeIdleBudget() const;

    /**
     * Storage-pressure check (storage-pressure design §2.2). `deviceFreeBytes`
     * is the free space on the volume holding the cache, as measured by the
     * platform layer. `signalled = true` means the OS itself flagged low
     * storage (Android ACTION_DEVICE_STORAGE_LOW) — the OS signal is
     * authoritative and bypasses our own thresholdBytes comparison; the
     * deficit math, aggressiveness caps, and cooldown still apply.
     * Pass a NEGATIVE `deviceFreeBytes` to have the installed provider
     * measure free space itself (no-op if no provider).
     * Returns bytes evicted (0 if disabled / above threshold / in cooldown).
     */
    int64_t checkStoragePressure(int64_t deviceFreeBytes, bool signalled = false);

    /**
     * Optional free-bytes provider. When set AND storagePressure.enabled, the
     * background-cleanup thread calls `checkStoragePressure(provider())` on
     * its normal tick — periodic coverage with no extra platform wiring. The
     * SDKs install this at create time (std::filesystem::space on the base
     * path by default; iOS overrides with volumeAvailableCapacityFor-
     * ImportantUsage which includes system-purgeable space).
     */
    void setDeviceFreeBytesProvider(std::function<int64_t()> provider) {
        std::lock_guard<std::mutex> lk(pressureMutex_);
        freeBytesProvider_ = std::move(provider);
    }

    const StoragePressureConfig& storagePressureConfig() const {
        return config_.storagePressure;
    }

    /** Non-owning pointer; the MediaCache owns the registry. Plugins may
        veto individual eviction candidates via `cacheWillEvict`. */
    void setPluginRegistry(CachePluginRegistry* plugins) { plugins_ = plugins; }

    /** Non-owning pointer; the MediaCache owns the emitter. When set, the
        manager emits a reason-tagged `CacheEvicted` (`ttl` for expiry reap,
        `size` for size-budget reclaim) for each entry-level key removed, so
        eviction is observable identically to the JS core. */
    void setEventEmitter(EventEmitter* events) { events_ = events; }

    /** Predicate identifying keys that must never be evicted right now
        (e.g. a resource with an in-flight download — deleting its bytes
        mid-write would corrupt the stream). Consulted by evictByPolicy for
        both parent entries and chunk rows. */
    void setKeyProtectedPredicate(std::function<bool(const std::string&)> pred) {
        keyProtected_ = std::move(pred);
    }

private:

    log::Logger log_;
    CacheIndex& index_;
    RangeStore& store_;
    EvictionConfig config_;
    CachePluginRegistry* plugins_ = nullptr;
    EventEmitter* events_ = nullptr;

    // Emit a reason-tagged CacheEvicted for an entry-level key removal (no-op
    // when no emitter is wired or nobody is listening for the type).
    void emitEvicted(const std::string& key, const std::string& reason,
                     int64_t freedBytes);
    std::function<bool(const std::string&)> keyProtected_;
    std::thread cleanupThread_;
    std::atomic<bool> running_{false};
    std::mutex cvMutex_;
    std::condition_variable cv_;

    int evictExpired();
    int evictByPolicy(int64_t targetSize, const char* reason = "size");

    // Storage-pressure state (guarded by pressureMutex_).
    std::mutex pressureMutex_;
    std::function<int64_t()> freeBytesProvider_;
    bool pressureActive_ = false;
    int64_t lastPressureEvictionAt_ = 0;

    int64_t nowMs() const;
};

}  // namespace mediacache
