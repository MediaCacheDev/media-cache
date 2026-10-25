#include <mediacache/eviction_manager.h>
#include <functional>
#include <cstdint>
#include <mediacache/range_store.h>
#include <mediacache/cache_plugin.h>
#include <chrono>
#include <cmath>
#include <algorithm>
#include <unordered_map>
#include <unordered_set>

namespace mediacache {

EvictionManager::EvictionManager(CacheIndex& index, RangeStore& store, EvictionConfig config)
    : index_(index), store_(store), config_(std::move(config)) {
    if (!config_.policy) {
        config_.policy = createEvictionPolicy(EvictionPolicyType::Decay);
    }
    // Initialize lastActiveAt from persisted value, or now if not persisted
    int64_t persisted = index_.lastActiveAt();
    if (persisted > 0) {
        // Keep persisted value - catch-up sweep will use it
    } else {
        index_.setLastActiveAt(nowMs());
    }
}

EvictionManager::~EvictionManager() {
    stopBackgroundCleanup();
}

int EvictionManager::evict() {
    int total = evictExpired();

    if (index_.getTotalCachedSize() > config_.maxSizeBytes) {
        total += evictByPolicy(config_.maxSizeBytes);
    }

    return total;
}

// Size-based eviction only - mirrors the JS core's post-get behaviour.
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
    if (index_.getTotalCachedSize() <= config_.maxSizeBytes) return 0;
    return evictByPolicy(config_.maxSizeBytes);
}

void EvictionManager::emitEvicted(const std::string& cacheKey,
                                  const std::string& reason,
                                  int64_t freedBytes) {
    if (!events_) return;
    if (!events_->hasListenersFor(EventType::CacheEvicted, cacheKey)) return;
    CacheEvent ev{};
    ev.type = EventType::CacheEvicted;
    ev.cacheKey = cacheKey;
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
    for (const auto& cacheKey : expired) {
        auto entry = index_.get(cacheKey);
        if (entry.has_value() && (!entry->etag.empty() || !entry->lastModified.empty())) {
            // Keep stale entries with revalidation tokens - the next
            // access will 304-revalidate cheaply.  They still count
            // toward the size budget, so evictByPolicy can reclaim them.
            continue;
        }
        int64_t freed = entry.has_value() ? entry->cachedBytes : 0;
        try {
            store_.deleteAll(cacheKey);
            index_.remove(cacheKey);
        } catch (const std::exception& e) {
            reportRemovalFailure(cacheKey, e.what());
            continue;
        } catch (...) {
            reportRemovalFailure(cacheKey, "unknown exception");
            continue;
        }
        // Expiry folds into CacheEvicted with reason "ttl" (parity with the JS
        // core, which never emits a distinct CacheExpired event).
        emitEvicted(cacheKey, "ttl", freed);
        count++;
    }
    return count;
}

void EvictionManager::reportRemovalFailure(const std::string& cacheKey,
                                           const char* what) noexcept {
    MC_ERROR(log_, MC_LOG_EVENT_EVICTION_FAILED, log::reason("remove-threw"),
             log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey), log::str(MC_LOG_FIELD_ERROR, what));
}

void EvictionManager::reportPassFailure(const char* reason, const char* what) noexcept {
    MC_ERROR(log_, MC_LOG_EVENT_EVICTION_FAILED, log::reason(reason),
             log::str(MC_LOG_FIELD_ERROR, what));
}

void EvictionManager::runContained(const char* reason,
                                   const std::function<void()>& stage) noexcept {
    try {
        stage();
    } catch (const std::exception& e) {
        reportPassFailure(reason, e.what());
    } catch (...) {
        reportPassFailure(reason, "unknown exception");
    }
}

// Synthetic-key sentinel for packed-chunk eviction candidates (design §6.4).
// Control-char framing keeps it disjoint from any real cache key.
static constexpr const char* kPackedChunkPrefix = "\x01pc\x01";

// Candidates requested per ranking round (query pushdown or in-memory sort).
static constexpr int kEvictionBatch = 10;

int EvictionManager::evictByPolicy(int64_t targetSize, const char* reason) {
    int count = 0;
    const auto startedAt = std::chrono::steady_clock::now();
    const int64_t sizeBefore = index_.getTotalCachedSize();
    int vetoed = 0;
    // Keys whose removal threw. Excluded from later rounds of this pass, or
    // the policy would rank the same failing key first every round.
    std::unordered_set<std::string> failed;
    while (index_.getTotalCachedSize() > targetSize) {
        // Side map: synthetic candidate key → the packed chunk it stands for, so
        // a chosen synthetic candidate can be resolved back to (parent, offset,
        // length) for the actual deleteRange + packed-table update. Always empty
        // on the pushdown path (chunk-granularity parents disable pushdown).
        struct SynthChunk {
            std::string parentCacheKey;
            std::string chunkId;
            int64_t offset = 0;
            int64_t length = 0;
        };
        std::unordered_map<std::string, SynthChunk> synthChunks;
        std::vector<std::string> cacheKeys;

        try {
            // ── Tier-3 query pushdown (tier3-query-pushdown-design.md §3) ──
            // A query-capable backend ranks the candidates itself; the core only
            // re-checks each returned key against the live index for state the
            // backend can't know (raced deletes/pins, in-flight protection).
            // Zero usable keys - for any reason - falls through to the in-memory
            // path below, so correctness never depends on the query.
            if (index_.adapter().caps().query && !index_.hasChunkGranularityParents()) {
                if (auto descriptor = config_.policy->queryDescriptor()) {
                    // Over-fetch to absorb the host-side post-filtering (§2.5).
                    auto raw = index_.queryEvictionCandidates(
                        *descriptor, /*count=*/kEvictionBatch * 2 + 8,
                        IndexEvictionFilters{});
                    for (auto& cacheKey : raw) {
                        if (failed.count(cacheKey) != 0) continue;
                        auto e = index_.get(cacheKey);
                        if (!e.has_value() || e->pinned) continue;
                        if (!e->parentCacheKey.empty()) continue;  // top-level rows only
                        if (isFailureOnlyEntry(*e)) continue;  // frees no bytes
                        if (cacheKeyProtected_ && cacheKeyProtected_(cacheKey)) continue;
                        cacheKeys.push_back(std::move(cacheKey));
                        if (static_cast<int>(cacheKeys.size()) >= kEvictionBatch) break;
                    }
                }
            }

            if (cacheKeys.empty()) {
                // In-memory path (no pushdown, or nothing usable this round):
                // build a filtered view of entries for the eviction policy.
                std::unordered_map<std::string, CacheEntry> filteredEntries;

                for (const auto& [k, v] : index_.entries()) {
                    if (v.pinned) continue;
                    if (failed.count(k) != 0) continue;
                    // A negative-cache row holds a failure record and no bytes, so
                    // evicting it under byte pressure frees nothing while dropping
                    // the record that was sparing the origin. Its own bound is
                    // `negativeCache.maxEntries`, enforced where the records are
                    // written (design §9).
                    if (isFailureOnlyEntry(v)) continue;
                    // In-flight protection: never evict a resource that is currently
                    // being downloaded (deleting its bytes mid-write corrupts the
                    // stream). Applies to the parent key and, transitively, its chunks.
                    const std::string& protectKey = v.parentCacheKey.empty() ? k : v.parentCacheKey;
                    if (cacheKeyProtected_ && cacheKeyProtected_(protectKey)) continue;
                    // Check if parent is pinned (chunk inherits parent pinned status)
                    if (!v.parentCacheKey.empty()) {
                        auto parent = index_.get(v.parentCacheKey);
                        if (parent.has_value() && parent->pinned) continue;
                    }

                    if (v.parentCacheKey.empty()) {
                        // Top-level entry (parent or non-video)
                        if (v.evictionGranularity == "chunk") {
                            // Chunk-granularity composite parent: skip the parent and
                            // synthesize one candidate per packed chunk so the configured
                            // policy ranks chunks the same way it ranks entries (§6.4).
                            for (const auto& [chunkId, cm] : v.chunks) {
                                std::string synthKey =
                                    kPackedChunkPrefix + k + "\x01" + chunkId;
                                if (failed.count(synthKey) != 0) continue;
                                CacheEntry cand;
                                cand.cacheKey = synthKey;
                                cand.parentCacheKey = k;  // marks it as a chunk for the policy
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
                        // carry no child rows - their chunks are synthesized above.
                        auto parent = index_.get(v.parentCacheKey);
                        if (parent.has_value() && parent->evictionGranularity == "chunk") {
                            // Chunk-level eviction: include chunks as candidates
                            filteredEntries[k] = v;
                        }
                        // else: video-level eviction, parent is the candidate, skip chunks
                    }
                }

                cacheKeys = config_.policy->getEvictionCandidates(filteredEntries,
                                                             kEvictionBatch);
            }
        } catch (const std::exception& e) {
            // No ranking, no candidates: this pass cannot make progress.
            reportPassFailure("policy-threw", e.what());
            break;
        } catch (...) {
            reportPassFailure("policy-threw", "unknown exception");
            break;
        }
        if (cacheKeys.empty()) break;

        bool evictedAny = false;
        for (const auto& cacheKey : cacheKeys) {
            // Packed-chunk candidate (composite, §6.4): resolve to the parent and
            // drop just this chunk's bytes + packed record.
            auto synthIt = synthChunks.find(cacheKey);
            const std::string& reportKey =
                synthIt != synthChunks.end() ? synthIt->second.parentCacheKey : cacheKey;
            try {
                if (synthIt != synthChunks.end()) {
                    const SynthChunk& sc = synthIt->second;
                    auto parent = index_.get(sc.parentCacheKey);
                    if (!parent.has_value() || parent->pinned) continue;

                    if (plugins_ && !plugins_->empty()) {
                        PluginContext pctx{parent->url, sc.parentCacheKey, nullptr};
                        if (!plugins_->runCacheWillEvict(pctx, sc.parentCacheKey)) continue;
                    }

                    store_.deleteRange(sc.parentCacheKey, sc.offset, sc.offset + sc.length);
                    parent->chunks.erase(sc.chunkId);
                    parent->cachedBytes -= sc.length;
                    if (parent->cachedBytes < 0) parent->cachedBytes = 0;
                    count++;
                    evictedAny = true;

                    if (parent->chunks.empty()) {
                        // Last chunk gone - reclaim the parent entirely.
                        int64_t freed = parent->cachedBytes;
                        store_.deleteAll(sc.parentCacheKey);
                        index_.remove(sc.parentCacheKey);
                        emitEvicted(sc.parentCacheKey, reason, freed);
                        count++;
                    } else {
                        index_.put(*parent);
                    }
                    if (index_.getTotalCachedSize() <= targetSize) break;
                    continue;
                }

                auto entry = index_.get(cacheKey);
                if (!entry.has_value()) continue;
                if (entry->pinned) continue;

                // Plugin veto. Plugins may block eviction of specific keys
                // (e.g. pinned-via-user-logic, currently-in-use by the app).
                if (plugins_ && !plugins_->empty()) {
                    PluginContext pctx{entry->url, cacheKey, nullptr};
                    if (!plugins_->runCacheWillEvict(pctx, cacheKey)) {
                        ++vetoed;
                        MC_DEBUG(log_, MC_LOG_EVENT_EVICTION_VETOED,
                                 log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey), log::reason("plugin"));
                        continue;
                    }
                }

                if (!entry->parentCacheKey.empty()) {
                    // Evicting a chunk
                    if (entry->chunkType == "progressive" || entry->chunkStart != entry->chunkEnd) {
                        // Progressive chunk: delete the byte range from shared file
                        store_.deleteRange(entry->parentCacheKey, entry->chunkStart,
                                           entry->chunkEnd);
                    } else {
                        // HLS/DASH segment: delete the whole segment file
                        store_.deleteAll(cacheKey);
                    }
                    // Update parent's cachedBytes
                    auto parent = index_.get(entry->parentCacheKey);
                    if (parent.has_value()) {
                        parent->cachedBytes -= entry->cachedBytes;
                        if (parent->cachedBytes < 0) parent->cachedBytes = 0;
                        index_.put(*parent);
                    }
                    index_.remove(cacheKey);
                    count++;
                    evictedAny = true;

                    // If no chunks remain, remove parent too
                    auto remainingChunks = index_.getChunks(entry->parentCacheKey);
                    if (remainingChunks.empty()) {
                        int64_t freed = 0;
                        if (auto p = index_.get(entry->parentCacheKey); p.has_value())
                            freed = p->cachedBytes;
                        store_.deleteAll(entry->parentCacheKey);
                        index_.remove(entry->parentCacheKey);
                        emitEvicted(entry->parentCacheKey, reason, freed);
                        count++;
                    }
                } else {
                    // Evicting a whole video or non-video entry
                    // Also remove all its chunks
                    int64_t freed = entry->cachedBytes;
                    auto chunks = index_.getChunks(cacheKey);
                    for (const auto& chunk : chunks) {
                        if (!chunk.parentCacheKey.empty()) {
                            store_.deleteAll(chunk.cacheKey);
                        }
                    }
                    index_.removeChunks(cacheKey);
                    store_.deleteAll(cacheKey);
                    index_.remove(cacheKey);
                    emitEvicted(cacheKey, reason, freed);
                    count++;
                    evictedAny = true;
                }
            } catch (const std::exception& e) {
                failed.insert(cacheKey);
                reportRemovalFailure(reportKey, e.what());
                continue;
            } catch (...) {
                failed.insert(cacheKey);
                reportRemovalFailure(reportKey, "unknown exception");
                continue;
            }
            if (index_.getTotalCachedSize() <= targetSize) break;
        }
        if (!evictedAny) break;
    }

    const int64_t sizeAfter = index_.getTotalCachedSize();
    const int64_t freed = sizeBefore - sizeAfter;
    if (count > 0 || vetoed > 0) {
        MC_DEBUG(log_, MC_LOG_EVENT_EVICTION_RUN, log::i64(MC_LOG_FIELD_FREED_BYTES, freed),
                 log::i64(MC_LOG_FIELD_COUNT, count),
                 log::i64(MC_LOG_FIELD_DURATION_MS,
                          std::chrono::duration_cast<std::chrono::milliseconds>(
                              std::chrono::steady_clock::now() - startedAt)
                              .count()),
                 log::reason(reason ? reason : "size"));
    }
    // Over budget with nothing left to take. Every subsequent write pushes the
    // cache further past its limit, and the only symptom is disk use that never
    // comes down - the record naming the cause is the difference between an
    // afternoon of guessing and a one-line answer.
    if (sizeAfter > targetSize) {
        const char* blockedBy = vetoed > 0        ? "all-candidates-vetoed"
                                : !failed.empty() ? "removal-failed"
                                                  : "no-candidates";
        MC_WARN(log_, MC_LOG_EVENT_EVICTION_BLOCKED, log::reason(blockedBy),
                log::i64(MC_LOG_FIELD_TOTAL_BYTES, sizeAfter),
                log::i64(MC_LOG_FIELD_MAX_SIZE_BYTES, targetSize),
                log::i64(MC_LOG_FIELD_COUNT, vetoed + static_cast<int>(failed.size())));
    }
    return count;
}

void EvictionManager::touch(const std::string& cacheKey) {
    int64_t now = nowMs();
    // Route through CacheIndex::update so the recency change is captured by the
    // per-entry dirty set (design §9.6) and lands on the next granular flush.
    std::string parentCacheKey;
    bool found = index_.update(cacheKey, [&](CacheEntry& e) {
        config_.policy->onAccess(e, now);
        parentCacheKey = e.parentCacheKey;
    });
    if (found && !parentCacheKey.empty()) {
        index_.update(parentCacheKey, [&](CacheEntry& e) { e.lastAccessedAt = now; });
    }
    markActive();
    // Recency bumps are loss-tolerant - coalesce the write-back rather than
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
        config_.maxSizeBytes * config_.proactiveSweep.targetPercent / 100.0);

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
    // Automatic aggregate sweep - honours the enable flags (runProactiveSweep
    // itself no longer self-gates, so the check lives here). runIdleSweep keeps
    // its own guard.
    int total = 0;
    if (config_.proactiveSweep.enabled) total += runProactiveSweep();
    total += runIdleSweep();
    return total;
}

int64_t EvictionManager::computeIdleBudget() const {
    if (!config_.idleCacheDecay.enabled) return config_.maxSizeBytes;

    int64_t last = index_.lastActiveAt();
    int64_t now = nowMs();
    double idleMs = static_cast<double>(now - last);
    if (idleMs <= 0) return config_.maxSizeBytes;

    double idleDays = idleMs / 86400000.0;
    double halfLifeDays = config_.idleCacheDecay.halfLifeDays;
    if (halfLifeDays <= 0) halfLifeDays = 7.0;

    // budget = maxSizeBytes * exp(-ln2 / halfLifeDays * idleDays)
    double decayFactor = std::exp(-std::log(2.0) / halfLifeDays * idleDays);
    int64_t budget = static_cast<int64_t>(config_.maxSizeBytes * decayFactor);

    budget = std::max(budget, config_.idleCacheDecay.minBudgetBytes);
    budget = std::min(budget, config_.maxSizeBytes);

    return budget;
}

int64_t EvictionManager::checkStoragePressure(int64_t deviceFreeBytes,
                                               bool signalled) {
    const auto& sp = config_.storagePressure;
    if (!sp.enabled) return 0;

    // Negative = "measure it yourself": callers (bindings, broadcast
    // receivers) can delegate the probe to the installed provider instead of
    // duplicating platform free-space plumbing.
    if (deviceFreeBytes < 0) {
        std::function<int64_t()> provider;
        {
            std::lock_guard<std::mutex> lk(pressureMutex_);
            provider = freeBytesProvider_;
        }
        if (!provider) return 0;
        deviceFreeBytes = provider();
        if (deviceFreeBytes < 0) return 0;  // the provider doesn't know either
    }

    // The OS signal is authoritative (design §2.2): a developer may configure
    // thresholdBytes LOWER than the OS trigger level, and a gated check would
    // then no-op on an explicit OS distress signal.
    if (!signalled && deviceFreeBytes >= sp.thresholdBytes) {
        std::lock_guard<std::mutex> lk(pressureMutex_);
        pressureActive_ = false;  // recovered - reset hysteresis
        return 0;
    }

    {
        // Cooldown: converge over repeated rounds instead of thrashing when the
        // trigger re-fires while the device stays low.
        std::lock_guard<std::mutex> lk(pressureMutex_);
        int64_t now = nowMs();
        if (lastPressureEvictionAt_ > 0 &&
            now - lastPressureEvictionAt_ < sp.cooldownMs) {
            return 0;
        }
        pressureActive_ = true;
        lastPressureEvictionAt_ = now;
    }

    int64_t needToFree = sp.targetFreeBytes - deviceFreeBytes;
    if (needToFree <= 0) return 0;

    int64_t cacheSize = index_.getTotalCachedSize();
    double maxFraction = 1.0;
    switch (sp.aggressiveness) {
        case StoragePressureAggressiveness::Gentle:   maxFraction = 0.25; break;
        case StoragePressureAggressiveness::Moderate: maxFraction = 0.50; break;
        case StoragePressureAggressiveness::Aggressive: maxFraction = 1.0; break;
    }
    int64_t maxEvictable = static_cast<int64_t>(cacheSize * maxFraction);
    int64_t toEvict = std::min(needToFree, maxEvictable);
    int64_t targetSize = std::max(cacheSize - toEvict, sp.minBudgetBytes);

    // Phase 1: TTL-expired entries are free wins.
    evictExpired();

    // Phase 2: policy-ordered eviction down to the pressure target.
    int64_t before = index_.getTotalCachedSize();
    if (before > targetSize) {
        evictByPolicy(targetSize, "storage-pressure");
    }
    int64_t evictedBytes = before - index_.getTotalCachedSize();
    if (evictedBytes < 0) evictedBytes = 0;

    // Persist immediately - this ran because the device is in trouble; a
    // debounced write-back could lose the trim on a subsequent hard kill and
    // leave the index claiming files that are gone.
    if (evictedBytes > 0) index_.persist();

    // The device is low on space and the cache just gave some back. This is
    // the one eviction the app itself may need to know about, because entries
    // it thought were warm are gone for a reason unrelated to its own budget.
    MC_WARN(log_, MC_LOG_EVENT_STORAGE_PRESSURE, log::i64(MC_LOG_FIELD_FREE_BYTES, deviceFreeBytes),
            log::i64(MC_LOG_FIELD_THRESHOLD_BYTES, sp.thresholdBytes),
            log::i64(MC_LOG_FIELD_FREED_BYTES, evictedBytes),
            log::reason(signalled ? "os-signal" : "threshold"));
    return evictedBytes;
}

int64_t EvictionManager::nowMs() const {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

bool EvictionManager::checkAndEvict(const std::string& cacheKey) {
    if (!config_.lazyTTLCheck) return false;

    auto entry = index_.get(cacheKey);
    if (!entry.has_value()) return false;

    if (entry->expiresAt > 0) {
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();

        if (entry->expiresAt < now) {
            // Don't evict entries with revalidation tokens - strategy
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
            store_.deleteAll(cacheKey);
            index_.remove(cacheKey);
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
        if (config_.storagePressure.enabled) {
            // A free-space probe is cheap; the cooldown inside
            // checkStoragePressure prevents eviction thrash. Poll at least
            // once per cooldown window so pressure is noticed promptly.
            auto spMs = std::chrono::milliseconds(
                std::max<int64_t>(config_.storagePressure.cooldownMs, 1000));
            if (spMs < tickMs) tickMs = spMs;
        }

        while (running_.load()) {
            cv_.wait_for(lock, tickMs,
                         [this]() { return !running_.load(); });

            if (!running_.load()) break;

            auto now = std::chrono::steady_clock::now();

            // Standard eviction
            auto evictInterval = std::chrono::milliseconds(config_.cleanupIntervalMs);
            if (now - lastEvict >= evictInterval) {
                runContained("scheduled-cleanup", [this] { evict(); });
                lastEvict = now;
            }

            // Proactive sweep
            if (config_.proactiveSweep.enabled) {
                auto psInterval = std::chrono::milliseconds(
                    static_cast<int64_t>(config_.proactiveSweep.intervalHours * 3600000.0));
                if (now - lastProactiveSweep >= psInterval) {
                    runContained("proactive-sweep", [this] { runProactiveSweep(); });
                    lastProactiveSweep = now;
                }
            }

            // Idle sweep
            if (config_.idleCacheDecay.enabled) {
                auto idInterval = std::chrono::milliseconds(
                    static_cast<int64_t>(config_.idleCacheDecay.sweepIntervalHours * 3600000.0));
                if (now - lastIdleSweep >= idInterval) {
                    runContained("idle-sweep", [this] { runIdleSweep(); });
                    lastIdleSweep = now;
                }
            }

            // Storage-pressure poll (design §2.3): only when a provider is
            // installed; checkStoragePressure self-gates on enabled/threshold/
            // cooldown so a quiet device costs one free-space probe per tick.
            if (config_.storagePressure.enabled) {
                std::function<int64_t()> provider;
                {
                    std::lock_guard<std::mutex> plk(pressureMutex_);
                    provider = freeBytesProvider_;
                }
                if (provider) {
                    runContained("storage-pressure",
                                 [&] { checkStoragePressure(provider()); });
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

int64_t EvictionManager::maxSizeBytes() const {
    return config_.maxSizeBytes;
}

double EvictionManager::usagePercent() const {
    return static_cast<double>(currentCacheSize()) / config_.maxSizeBytes * 100.0;
}

}  // namespace mediacache
