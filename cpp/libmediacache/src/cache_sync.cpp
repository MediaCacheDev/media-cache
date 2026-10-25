#include <mediacache/cache_sync.h>
#include <cstdint>
#include <mediacache/range_store.h>
#include <cctype>
#include <chrono>
#include <filesystem>
#include <functional>
#include <unordered_set>

namespace mediacache {
namespace fs = std::filesystem;

namespace {

/**
 * Do this entry's bytes live as RangeStore coverage rather than as one blob at
 * the key? Mirrors the web core's `isCoverageEntry` (`media-cache.ts`), and the
 * distinction decides how Phase 1 is allowed to judge presence.
 */
bool isCoverageEntry(const CacheEntry& entry) {
    if (!entry.evictionGranularity.empty()) return true;
    const std::string& t = entry.chunkType;
    return t == "hls" || t == "dash" || t == "progressive" || t == "composite";
}

}  // namespace

CacheSyncEngine::CacheSyncEngine(CacheIndex& index, RangeStore& store, EventEmitter& events)
    : index_(index), store_(store), events_(events) {}

CacheSyncEngine::~CacheSyncEngine() {
    stop();
}

SyncResult CacheSyncEngine::sync(bool removeOrphans, bool automatic) {
    SyncResult result;
    const auto startedAt = std::chrono::steady_clock::now();

    auto entries = index_.getAll();
    fs::path baseDir = store_.getBaseDir();

    // Keys a download is filling. An automatic pass must not judge them: their
    // bytes are arriving, not missing.
    std::unordered_set<std::string> liveCacheKeys;
    if (automatic && inFlightCacheKeys_) {
        for (auto& cacheKey : inFlightCacheKeys_()) liveCacheKeys.insert(std::move(cacheKey));
    }

    // Set only for a pass driven by our own worker; a foreground `sync()` from
    // the host runs to completion because the host is waiting for the result.
    const bool cancellable = running_.load();
    const auto cancelled = [&] { return cancellable && !running_.load(); };

    // Phase 1: Verify each index entry has corresponding data on disk.
    // Repair cachedBytes mismatches, remove entries with no disk backing.
    for (const auto& entry : entries) {
        // Teardown asked us to stop. Every repair so far is already committed and
        // the pass is idempotent, so stopping here costs nothing but the tail.
        if (cancelled()) break;

        // Child chunk rows are owned by their parent (their bytes are parent
        // coverage, never a standalone file) - never orphan-check them directly
        // (design §9.7). Composite parents carry no child rows, so this only
        // skips legacy progressive child entries.
        if (!entry.parentCacheKey.empty()) continue;

        // A negative-cache row is a record with no bytes behind it by design, so
        // it looks exactly like the orphan this pass exists to reclaim - and
        // reclaiming it would delete the failure history that is suppressing the
        // requests, handing a permanently dead asset its full request budget
        // back on the next sync. It has no disk footprint to reclaim either, so
        // there is nothing here for the pass to do (design §12).
        if (isFailureOnlyEntry(entry)) continue;

        if (liveCacheKeys.count(entry.cacheKey) != 0) continue;

        // Hydrate the per-key coverage manifest from disk before judging.
        // Without this, a post-restart sync sees an empty in-memory manifest
        // (getCachedBytes == 0) and wrongly orphans valid entries - including
        // every HLS/DASH/range composite whose bytes are RangeStore coverage
        // under entry.key (design §9.7 gap #2).
        store_.loadIndex(entry.cacheKey);

        int64_t diskBytes = store_.getCachedBytes(entry.cacheKey);

        // Coverage is not the only way bytes exist. A plain put()/blob entry is a
        // single file whose range map is pure accounting, and that map does not
        // always survive a restart - `RangeStore::loadIndexLocked` documents
        // "coverage lost, bytes still on disk" as a reachable state, and a
        // URL-less put reaches it routinely. Judging such an entry by coverage
        // alone deletes an index row whose file is sitting right there, so ask the
        // physical layer instead. This is the branch the web core has always had
        // as `exists(entry.key)` and native never grew.
        //
        // A *coverage* entry with no coverage gets no such reprieve: without the
        // range map there is no way to know which bytes of the file are valid, so
        // the row is genuinely dead and Phase 2 can reclaim the file.
        if (diskBytes == 0 && !isCoverageEntry(entry) && store_.hasPhysicalData(entry.cacheKey)) {
            continue;
        }

        if (diskBytes == 0) {
            // An automatic pass repairs; it drops rows only if the host asked for
            // reclamation too (see the header). Losing a live row costs a
            // re-download; keeping a dead one costs nothing, because the next read
            // refetches it anyway.
            if (automatic && !removeOrphans) continue;

            result.orphanedEntries.push_back(entry.cacheKey);
            index_.remove(entry.cacheKey);
        } else if (diskBytes != entry.cachedBytes) {
            // In place, not `put(snapshot)`: `entries` was copied at the top of
            // the pass, and a whole-record write would post that stale copy back
            // over whatever the app has done since - a re-read's lastAccessedAt
            // among it, which is what LRU eviction ranks on.
            bool repaired = index_.update(entry.cacheKey, [&](CacheEntry& live) {
                live.cachedBytes = diskBytes;
                if (live.totalSize > 0) {
                    live.complete = (diskBytes >= live.totalSize);
                }
            });
            if (repaired) result.repairedEntries++;
        }
    }

    // Phase 2: reclaim on-disk data directories owned by no live index entry.
    std::error_code ec;
    if (removeOrphans && !cancelled() && fs::exists(baseDir, ec) &&
        fs::is_directory(baseDir, ec)) {
        auto activeEntries = index_.getAll();

        // Directories belonging to a download still in flight. Its index row is
        // written after its bytes, so between those two moments the directory
        // looks exactly like an orphan - and reclaiming it deletes the bytes a
        // writer is still appending to (§4.3b). Snapshot the keys now and
        // re-check immediately before each delete: that narrows the window to the
        // span of one `remove_all` rather than the whole sweep. It does not close
        // it, which is one of the reasons `removeOrphanedFiles` is opt-in.
        std::unordered_set<std::string> inFlightDirs;
        if (inFlightCacheKeys_) {
            for (const auto& cacheKey : inFlightCacheKeys_()) {
                if (auto d = store_.exclusiveKeyDir(cacheKey)) {
                    inFlightDirs.insert(d->lexically_normal().string());
                }
            }
        }

        // Precise mode (design §9.7 #6): on the Hashed layout every key owns
        // exactly one directory (baseDir/<hash>), so we can attribute each disk
        // directory to a key and reclaim any that maps to none - now that the
        // storage restructure exposes the key→path mapping (exclusiveKeyDir).
        // Layouts that co-locate keys in shared directories (Flat/Mirror) return
        // nullopt and fall back to the safe empty-dir sweep. `baseDir` is the
        // dedicated data subtree (basePath/data), never the index storage, and
        // we additionally restrict precise deletion to directories whose name is
        // exactly the 16-hex hashKey shape - so internal dirs (`.index`) or
        // anything unexpected are never touched.
        std::unordered_set<std::string> ownedDirs;
        bool precise = false;
        for (const auto& e : activeEntries) {
            if (auto d = store_.exclusiveKeyDir(e.cacheKey)) {
                ownedDirs.insert(d->lexically_normal().string());
                precise = true;
            }
        }

        auto isHashDirName = [](const std::string& n) {
            if (n.size() != 16) return false;
            for (char c : n) {
                if (!std::isxdigit(static_cast<unsigned char>(c)) ||
                    (c >= 'A' && c <= 'F')) {
                    return false;  // hashKey emits lowercase hex only
                }
            }
            return true;
        };

        for (const auto& dirEntry : fs::directory_iterator(baseDir, ec)) {
            if (cancelled()) break;
            if (!dirEntry.is_directory()) continue;
            const fs::path dir = dirEntry.path();
            const std::string name = dir.filename().string();
            if (name == ".index") continue;  // internal

            const std::string normalised = dir.lexically_normal().string();
            if (inFlightDirs.count(normalised) != 0) continue;

            bool orphan;
            if (precise) {
                orphan = isHashDirName(name) && ownedDirs.find(normalised) == ownedDirs.end();
            } else {
                std::error_code emptyEc;
                orphan = fs::is_empty(dir, emptyEc) && !emptyEc;
            }
            if (!orphan) continue;

            // Re-ask, as late as possible: a download may have started since the
            // snapshot above and already created this directory.
            if (inFlightCacheKeys_) {
                bool nowInFlight = false;
                for (const auto& cacheKey : inFlightCacheKeys_()) {
                    if (auto d = store_.exclusiveKeyDir(cacheKey)) {
                        if (d->lexically_normal().string() == normalised) {
                            nowInFlight = true;
                            break;
                        }
                    }
                }
                if (nowInFlight) continue;
            }

            result.orphanedFiles.push_back(dir.string());
            std::error_code rmEc;
            fs::remove_all(dir, rmEc);
            if (!rmEc) {
                result.removedOrphanedFiles++;
            } else {
                // Sync reports success and the caller believes the disk is
                // clean, but these bytes now belong to no index entry and no
                // future sweep will look at them again.
                MC_WARN(log_, MC_LOG_EVENT_STORAGE_DELETE_FAILED,
                        log::str(MC_LOG_FIELD_PATH, dir.filename().string()),
                        log::reason("orphan-dir-not-removed"),
                        log::str(MC_LOG_FIELD_ERROR, rmEc.message()));
            }
        }
    }

    // Emit per-orphan events
    for (const auto& orphanKey : result.orphanedEntries) {
        CacheEvent orphanEvent{};
        orphanEvent.type = EventType::CacheSyncOrphaned;
        orphanEvent.cacheKey = orphanKey;
        events_.emit(orphanEvent);
    }
    for (const auto& orphanFile : result.orphanedFiles) {
        CacheEvent orphanEvent{};
        orphanEvent.type = EventType::CacheSyncOrphaned;
        orphanEvent.cacheKey = orphanFile;
        events_.emit(orphanEvent);
    }

    // One record for the whole pass. The per-entry orphan records are debug
    // (see StrategyEngine::canServeCachedOrSelfHeal) precisely so that this
    // summary is the thing a default-level log shows.
    MC_INFO(log_, MC_LOG_EVENT_INDEX_SYNC_COMPLETED,
            log::i64(MC_LOG_FIELD_DURATION_MS,
                     std::chrono::duration_cast<std::chrono::milliseconds>(
                         std::chrono::steady_clock::now() - startedAt)
                         .count()),
            log::i64(MC_LOG_FIELD_ORPHANS_REMOVED,
                     static_cast<int64_t>(result.orphanedEntries.size() +
                                          result.orphanedFiles.size())),
            log::i64(MC_LOG_FIELD_ENTRY_COUNT, static_cast<int64_t>(entries.size())));

    // Emit sync completed summary
    CacheEvent completeEvent{};
    completeEvent.type = EventType::CacheSyncCompleted;
    completeEvent.sizeBytes = static_cast<int64_t>(result.orphanedEntries.size() +
                                                    result.orphanedFiles.size());
    completeEvent.freedBytes = result.removedOrphanedFiles;
    events_.emit(completeEvent);

    return result;
}

void CacheSyncEngine::start(const SyncConfig& config) {
    const bool wantsStartup = config.onStartup;
    const bool wantsPeriodic = config.periodic && config.intervalMs > 0;
    if (!wantsStartup && !wantsPeriodic) return;
    if (running_.exchange(true)) return;
    {
        std::lock_guard<std::mutex> lock(startupMutex_);
        startupEnded_ = false;
    }

    // One worker for both jobs, so there is exactly one thread to join at
    // teardown and no path by which a pass outlives the subsystems it reads.
    syncThread_ = std::thread([this, wantsStartup, wantsPeriodic,
                               removeOrphans = config.removeOrphanedFiles,
                               intervalMs = config.intervalMs]() {
        if (wantsStartup) {
            const bool synced = runContained("on-startup", removeOrphans);
            // False when the pass threw or teardown cut it short, so a waiter is
            // told it did not get the full reconciliation it asked for.
            startupDone_.store(synced && running_.load());
            {
                std::lock_guard<std::mutex> lock(startupMutex_);
                startupEnded_ = true;
            }
            startupCv_.notify_all();
        }

        if (!wantsPeriodic) return;

        std::unique_lock<std::mutex> lock(cvMutex_);
        while (running_.load()) {
            cv_.wait_for(lock, std::chrono::milliseconds(intervalMs),
                         [this]() { return !running_.load(); });
            if (!running_.load()) break;

            // Not while holding cvMutex_: a sweep of a large index would
            // otherwise block `stop()` on the lock for its whole duration, and
            // the point of the cooperative cancel is that teardown is prompt.
            lock.unlock();
            // Honours the configured policy, where the old periodic loop
            // hardcoded deletion and silently overrode the host (F3).
            runContained("periodic", removeOrphans);
            lock.lock();
        }
    });
}

bool CacheSyncEngine::runContained(const char* reason, bool removeOrphans) noexcept {
    // A pass reads through the storage and index adapters, which may be host
    // code. Uncaught here, a throw would terminate the process.
    try {
        sync(removeOrphans, /*automatic=*/true);
        return true;
    } catch (const std::exception& e) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_SYNC_FAILED, log::reason(reason),
                log::str(MC_LOG_FIELD_ERROR, e.what()));
    } catch (...) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_SYNC_FAILED, log::reason(reason),
                log::str(MC_LOG_FIELD_ERROR, "unknown exception"));
    }
    return false;
}

void CacheSyncEngine::stop() {
    if (!running_.exchange(false)) return;

    {
        std::lock_guard<std::mutex> lock(cvMutex_);
    }
    cv_.notify_all();

    if (syncThread_.joinable()) {
        syncThread_.join();
    }

    // A startup pass that was cancelled mid-flight still has to release anyone
    // waiting on it, or `waitForStartupSync` would sit out its whole timeout
    // during teardown.
    {
        std::lock_guard<std::mutex> lock(startupMutex_);
    }
    startupCv_.notify_all();
}

bool CacheSyncEngine::waitForStartupSync(int64_t timeoutMs) {
    std::unique_lock<std::mutex> lock(startupMutex_);
    startupCv_.wait_for(lock, std::chrono::milliseconds(timeoutMs), [this]() {
        return startupEnded_ || !running_.load();
    });
    return startupDone_.load();
}

}  // namespace mediacache
