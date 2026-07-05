#include <mediacache/eviction_manager.h>
#include <mediacache/range_store.h>
#include <mediacache/cache_plugin.h>
#include <chrono>
#include <cmath>
#include <algorithm>
#include <unordered_map>

namespace mediacache {

EvictionManager::EvictionManager(CacheIndex& index, RangeStore& store, EvictionConfig config)
    : index_(index), store_(store), config_(std::move(config)) {
    if (!config_.policy) {
        config_.policy = createEvictionPolicy(EvictionPolicyType::Decay);
    }
    // Initialize lastActiveAt from persisted value, or now if not persisted
    int64_t persisted = index_.lastActiveAt();
    if (persisted > 0) {
        // Keep persisted value — catch-up sweep will use it
    } else {
        index_.setLastActiveAt(nowMs());
    }
}

EvictionManager::~EvictionManager() {
    stopBackgroundCleanup();
}

int EvictionManager::evict() {
    int total = evictExpired();

    if (index_.getTotalCachedSize() > config_.maxCacheSize) {
        total += evictByPolicy(config_.maxCacheSize);
    }

    return total;
}

// Size-based eviction only — mirrors the JS core's post-get behaviour.
//
// `MediaCache::get()` calls this inline after storing. Deliberately does NOT
// reap expired entries: the spec-compliant SWR 3-state model (see README
// "Reactive Stale-While-Revalidate") relies on expired entries staying in the
// index so a subsequent SWR request can serve them stale + revalidate.
//
// Expired-but-still-useful entries get reaped by `runBackgroundSweep` /
// `runIdleSweep`, which run on a timer and are independent of the hot GET
// path. If you want hard reap-on-access, use `checkAndEvict(key)` at call
// sites that cannot tolerate stale serving (non-SWR strategies already do
// this via the strategy engine).
int EvictionManager::enforceSizeLimit() {
    if (index_.getTotalCachedSize() <= config_.maxCacheSize) return 0;
    return evictByPolicy(config_.maxCacheSize);
}

void EvictionManager::emitEvicted(const std::string& key,
                                  const std::string& reason,
                                  int64_t freedBytes) {
    if (!events_) return;
    if (!events_->hasListenersFor(EventType::CacheEvicted, key)) return;
    CacheEvent ev{};
    ev.type = EventType::CacheEvicted;
    ev.key = key;
    ev.reason = reason;
    ev.freedBytes = freedBytes;
    ev.sizeBytes = freedBytes;
    events_->emit(ev);
}

int EvictionManager::evictExpired() {
    auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    auto expired = index_.getExpired(now);
    int count = 0;
    for (const auto& key : expired) {
        auto entry = index_.get(key);
        if (entry.has_value() && (!entry->etag.empty() || !entry->lastModified.empty())) {
            // Keep stale entries with revalidation tokens — the next
            // access will 304-revalidate cheaply.  They still count
            // toward the size budget, so evictByPolicy can reclaim them.
            continue;
        }
        int64_t freed = entry.has_value() ? entry->cachedBytes : 0;
        store_.deleteAll(key);
        index_.remove(key);
        // Expiry folds into CacheEvicted with reason "ttl" (parity with the JS
        // core, which never emits a distinct CacheExpired event).
        emitEvicted(key, "ttl", freed);
        count++;
    }
    return count;
}

// Synthetic-key sentinel for packed-chunk eviction candidates (design §6.4).
// Control-char framing keeps it disjoint from any real cache key.
static constexpr const char* kPackedChunkPrefix = "\x01pc\x01";

int EvictionManager::evictByPolicy(int64_t targetSize) {
    int count = 0;
    while (index_.getTotalCachedSize() > targetSize) {
        // Build a filtered view of entries for the eviction policy
        std::unordered_map<std::string, CacheEntry> filteredEntries;
        // Side map: synthetic candidate key → the packed chunk it stands for, so
        // a chosen synthetic candidate can be resolved back to (parent, offset,
        // length) for the actual deleteRange + packed-table update.
        struct SynthChunk {
            std::string parentKey;
            std::string chunkId;
            int64_t offset = 0;
            int64_t length = 0;
        };
        std::unordered_map<std::string, SynthChunk> synthChunks;

        for (const auto& [k, v] : index_.entries()) {
            if (v.pinned) continue;
            // In-flight protection: never evict a resource that is currently
            // being downloaded (deleting its bytes mid-write corrupts the
            // stream). Applies to the parent key and, transitively, its chunks.
            const std::string& protectKey = v.parentKey.empty() ? k : v.parentKey;
            if (keyProtected_ && keyProtected_(protectKey)) continue;
            // Check if parent is pinned (chunk inherits parent pinned status)
            if (!v.parentKey.empty()) {
                auto parent = index_.get(v.parentKey);
                if (parent.has_value() && parent->pinned) continue;
            }

            if (v.parentKey.empty()) {
                // Top-level entry (parent or non-video)
                if (v.evictionGranularity == "chunk") {
                    // Chunk-granularity composite parent: skip the parent and
                    // synthesize one candidate per packed chunk so the configured
                    // policy ranks chunks the same way it ranks entries (§6.4).
                    for (const auto& [chunkId, cm] : v.chunks) {
                        std::string synthKey =
                            kPackedChunkPrefix + k + "\x01" + chunkId;
                        CacheEntry cand;
                        cand.key = synthKey;
                        cand.parentKey = k;  // marks it as a chunk for the policy
                        cand.cachedBytes = cm.length;
                        cand.lastAccessedAt = cm.lastAccessedAt;
                        cand.createdAt = cm.createdAt;
                        cand.accessCount = cm.accessCount;
                        cand.score = cm.score;
                        filteredEntries[synthKey] = std::move(cand);
                        synthChunks[synthKey] = {k, chunkId, cm.offset, cm.length};
                    }
                    continue;
                }
                // video-level eviction or non-video entry: include parent
                filteredEntries[k] = v;
            } else {
                // Legacy child-row chunk entry (progressive). Composite parents
                // carry no child rows — their chunks are synthesized above.
                auto parent = index_.get(v.parentKey);
                if (parent.has_value() && parent->evictionGranularity == "chunk") {
                    // Chunk-level eviction: include chunks as candidates
                    filteredEntries[k] = v;
                }
                // else: video-level eviction, parent is the candidate, skip chunks
            }
        }

        auto keys = config_.policy->getEvictionCandidates(filteredEntries, 10);
        if (keys.empty()) break;

        bool evictedAny = false;
        for (const auto& key : keys) {
            // Packed-chunk candidate (composite, §6.4): resolve to the parent and
            // drop just this chunk's bytes + packed record.
            auto synthIt = synthChunks.find(key);
            if (synthIt != synthChunks.end()) {
                const SynthChunk& sc = synthIt->second;
                auto parent = index_.get(sc.parentKey);
                if (!parent.has_value() || parent->pinned) continue;

                if (plugins_ && !plugins_->empty()) {
                    PluginContext pctx{parent->url, sc.parentKey, nullptr};
                    if (!plugins_->runCacheWillEvict(pctx, sc.parentKey)) continue;
                }

                store_.deleteRange(sc.parentKey, sc.offset, sc.offset + sc.length);
                parent->chunks.erase(sc.chunkId);
                parent->cachedBytes -= sc.length;
                if (parent->cachedBytes < 0) parent->cachedBytes = 0;
                if (parent->totalSize > 0) {
                    parent->cachedPercent = static_cast<double>(parent->cachedBytes) /
                                            parent->totalSize * 100.0;
                }
                count++;
                evictedAny = true;

                if (parent->chunks.empty()) {
                    // Last chunk gone — reclaim the parent entirely.
                    int64_t freed = parent->cachedBytes;
                    store_.deleteAll(sc.parentKey);
                    index_.remove(sc.parentKey);
                    emitEvicted(sc.parentKey, "size", freed);
                    count++;
                } else {
                    index_.put(*parent);
                }
                if (index_.getTotalCachedSize() <= targetSize) break;
                continue;
            }

            auto entry = index_.get(key);
            if (!entry.has_value()) continue;
            if (entry->pinned) continue;

            // Plugin veto. Plugins may block eviction of specific keys
            // (e.g. pinned-via-user-logic, currently-in-use by the app).
            if (plugins_ && !plugins_->empty()) {
                PluginContext pctx{entry->url, key, nullptr};
                if (!plugins_->runCacheWillEvict(pctx, key)) continue;
            }

            if (!entry->parentKey.empty()) {
                // Evicting a chunk
                if (entry->chunkType == "progressive" || entry->chunkStart != entry->chunkEnd) {
                    // Progressive chunk: delete the byte range from shared file
                    store_.deleteRange(entry->parentKey, entry->chunkStart, entry->chunkEnd);
                } else {
                    // HLS/DASH segment: delete the whole segment file
                    store_.deleteAll(key);
                }
                // Update parent's cachedBytes
                auto parent = index_.get(entry->parentKey);
                if (parent.has_value()) {
                    parent->cachedBytes -= entry->cachedBytes;
                    if (parent->cachedBytes < 0) parent->cachedBytes = 0;
                    if (parent->totalSize > 0) {
                        parent->cachedPercent = static_cast<double>(parent->cachedBytes) / parent->totalSize * 100.0;
                    }
                    index_.put(*parent);
                }
                index_.remove(key);
                count++;
                evictedAny = true;

                // If no chunks remain, remove parent too
                auto remainingChunks = index_.getChunks(entry->parentKey);
                if (remainingChunks.empty()) {
                    int64_t freed = 0;
                    if (auto p = index_.get(entry->parentKey); p.has_value())
                        freed = p->cachedBytes;
                    store_.deleteAll(entry->parentKey);
                    index_.remove(entry->parentKey);
                    emitEvicted(entry->parentKey, "size", freed);
                    count++;
                }
            } else {
                // Evicting a whole video or non-video entry
                // Also remove all its chunks
                int64_t freed = entry->cachedBytes;
                auto chunks = index_.getChunks(key);
                for (const auto& chunk : chunks) {
                    if (!chunk.parentKey.empty()) {
                        store_.deleteAll(chunk.key);
                    }
                }
                index_.removeChunks(key);
                store_.deleteAll(key);
                index_.remove(key);
                emitEvicted(key, "size", freed);
                count++;
                evictedAny = true;
            }
            if (index_.getTotalCachedSize() <= targetSize) break;
        }
        if (!evictedAny) break;
    }
    return count;
}

void EvictionManager::touch(const std::string& key) {
    int64_t now = nowMs();
    // Route through CacheIndex::update so the recency change is captured by the
    // per-entry dirty set (design §9.6) and lands on the next granular flush.
    std::string parentKey;
    bool found = index_.update(key, [&](CacheEntry& e) {
        config_.policy->onAccess(e, now);
        parentKey = e.parentKey;
    });
    if (found && !parentKey.empty()) {
        index_.update(parentKey, [&](CacheEntry& e) { e.lastAccessedAt = now; });
    }
    markActive();
    // Recency bumps are loss-tolerant — coalesce the write-back rather than
    // forcing a synchronous index write on every cache hit.
    if (found) index_.schedulePersist();
}

void EvictionManager::markActive() {
    index_.setLastActiveAt(nowMs());
}

int64_t EvictionManager::lastActiveAt() const {
    return index_.lastActiveAt();
}

int EvictionManager::runProactiveSweep() {
    // On-demand contract: this always runs. `proactiveSweep.enabled` governs
    // only the *automatic* timer (see runBackgroundSweep / startBackground
    // cleanup), not manual calls through MediaCache::runProactiveSweep. A
    // disabled config still has a sensible targetPercent (default 50), so a
    // caller can reclaim down to that watermark whenever they choose.
    int64_t targetSize = static_cast<int64_t>(
        config_.maxCacheSize * config_.proactiveSweep.targetPercent / 100.0);

    int total = evictExpired();
    if (index_.getTotalCachedSize() > targetSize) {
        total += evictByPolicy(targetSize);
    }
    if (total > 0) {
        index_.persist();
    }
    return total;
}

int EvictionManager::runIdleSweep() {
    if (!config_.idleCacheDecay.enabled) return 0;

    int64_t budget = computeIdleBudget();

    int total = evictExpired();
    if (index_.getTotalCachedSize() > budget) {
        total += evictByPolicy(budget);
    }
    if (total > 0) {
        index_.persist();
    }
    return total;
}

int EvictionManager::runBackgroundSweep() {
    // Automatic aggregate sweep — honours the enable flags (runProactiveSweep
    // itself no longer self-gates, so the check lives here). runIdleSweep keeps
    // its own guard.
    int total = 0;
    if (config_.proactiveSweep.enabled) total += runProactiveSweep();
    total += runIdleSweep();
    return total;
}

int64_t EvictionManager::computeIdleBudget() const {
    if (!config_.idleCacheDecay.enabled) return config_.maxCacheSize;

    int64_t last = index_.lastActiveAt();
    int64_t now = nowMs();
    double idleMs = static_cast<double>(now - last);
    if (idleMs <= 0) return config_.maxCacheSize;

    double idleDays = idleMs / 86400000.0;
    double halfLifeDays = config_.idleCacheDecay.halfLifeDays;
    if (halfLifeDays <= 0) halfLifeDays = 7.0;

    // budget = maxCacheSize * exp(-ln2 / halfLifeDays * idleDays)
    double decayFactor = std::exp(-std::log(2.0) / halfLifeDays * idleDays);
    int64_t budget = static_cast<int64_t>(config_.maxCacheSize * decayFactor);

    budget = std::max(budget, config_.idleCacheDecay.minBudgetBytes);
    budget = std::min(budget, config_.maxCacheSize);

    return budget;
}

int64_t EvictionManager::nowMs() const {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

bool EvictionManager::checkAndEvict(const std::string& key) {
    if (!config_.lazyTTLCheck) return false;

    auto entry = index_.get(key);
    if (!entry.has_value()) return false;

    if (entry->expiresAt > 0) {
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();

        if (entry->expiresAt < now) {
            // Don't evict entries with revalidation tokens — strategy
            // engine will use If-None-Match / If-Modified-Since to
            // revalidate cheaply instead of re-downloading.
            if (!entry->etag.empty() || !entry->lastModified.empty()) {
                return false;
            }
            // Don't evict entries still within an explicit SWR window.
            // The strategy engine already skips checkAndEvict for SWR
            // requests, so this only guards against non-SWR callers
            // evicting an entry that still has SWR time remaining.
            if (entry->swrExpiresAt > 0 && now < entry->swrExpiresAt) {
                return false;
            }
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

        auto lastEvict = std::chrono::steady_clock::now();
        auto lastProactiveSweep = lastEvict;
        auto lastIdleSweep = lastEvict;

        // Find the shortest interval to use as tick period
        auto tickMs = std::chrono::milliseconds(config_.cleanupIntervalMs);
        if (config_.proactiveSweep.enabled) {
            auto psMs = std::chrono::milliseconds(
                static_cast<int64_t>(config_.proactiveSweep.intervalHours * 3600000.0));
            if (psMs < tickMs) tickMs = psMs;
        }
        if (config_.idleCacheDecay.enabled) {
            auto idMs = std::chrono::milliseconds(
                static_cast<int64_t>(config_.idleCacheDecay.sweepIntervalHours * 3600000.0));
            if (idMs < tickMs) tickMs = idMs;
        }

        while (running_.load()) {
            cv_.wait_for(lock, tickMs,
                         [this]() { return !running_.load(); });

            if (!running_.load()) break;

            auto now = std::chrono::steady_clock::now();

            // Standard eviction
            auto evictInterval = std::chrono::milliseconds(config_.cleanupIntervalMs);
            if (now - lastEvict >= evictInterval) {
                evict();
                lastEvict = now;
            }

            // Proactive sweep
            if (config_.proactiveSweep.enabled) {
                auto psInterval = std::chrono::milliseconds(
                    static_cast<int64_t>(config_.proactiveSweep.intervalHours * 3600000.0));
                if (now - lastProactiveSweep >= psInterval) {
                    runProactiveSweep();
                    lastProactiveSweep = now;
                }
            }

            // Idle sweep
            if (config_.idleCacheDecay.enabled) {
                auto idInterval = std::chrono::milliseconds(
                    static_cast<int64_t>(config_.idleCacheDecay.sweepIntervalHours * 3600000.0));
                if (now - lastIdleSweep >= idInterval) {
                    runIdleSweep();
                    lastIdleSweep = now;
                }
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
