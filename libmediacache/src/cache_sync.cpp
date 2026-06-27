#include <mediacache/cache_sync.h>
#include <mediacache/range_store.h>
#include <filesystem>
#include <functional>
#include <unordered_set>

namespace mediacache {
namespace fs = std::filesystem;

CacheSyncEngine::CacheSyncEngine(CacheIndex& index, RangeStore& store, EventEmitter& events)
    : index_(index), store_(store), events_(events) {}

CacheSyncEngine::~CacheSyncEngine() {
    stopPeriodicSync();
}

SyncResult CacheSyncEngine::sync(bool removeOrphans) {
    SyncResult result;

    auto entries = index_.getAll();
    fs::path baseDir = store_.getBaseDir();

    // Phase 1: Verify each index entry has corresponding data on disk.
    // Repair cachedBytes mismatches, remove entries with no disk backing.
    for (const auto& entry : entries) {
        // Child chunk rows are owned by their parent (their bytes are parent
        // coverage, never a standalone file) — never orphan-check them directly
        // (design §9.7). Composite parents carry no child rows, so this only
        // skips legacy progressive child entries.
        if (!entry.parentKey.empty()) continue;

        // Hydrate the per-key coverage manifest from disk before judging.
        // Without this, a post-restart sync sees an empty in-memory manifest
        // (getCachedBytes == 0) and wrongly orphans valid entries — including
        // every HLS/DASH/range composite whose bytes are RangeStore coverage
        // under entry.key (design §9.7 gap #2).
        store_.loadIndex(entry.key);

        int64_t diskBytes = store_.getCachedBytes(entry.key);
        if (diskBytes == 0) {
            result.orphanedEntries.push_back(entry.key);
            index_.remove(entry.key);
        } else if (diskBytes != entry.cachedBytes) {
            CacheEntry updated = entry;
            updated.cachedBytes = diskBytes;
            if (updated.totalSize > 0) {
                updated.cachedPercent = static_cast<double>(diskBytes) / updated.totalSize * 100.0;
                updated.complete = (diskBytes >= updated.totalSize);
            }
            index_.put(updated);
            result.repairedEntries++;
        }
    }

    // Phase 2: Scan disk for directories not owned by any index entry.
    // Collect active keys (those surviving Phase 1) and count how many
    // have data on disk.  Any extra directories on disk are orphans.
    std::error_code ec;
    if (fs::exists(baseDir, ec) && fs::is_directory(baseDir, ec)) {
        auto activeEntries = index_.getAll();
        int64_t ownedDirCount = 0;
        for (const auto& e : activeEntries) {
            if (store_.getCachedBytes(e.key) > 0) {
                ownedDirCount++;
            }
        }

        int64_t diskDirCount = 0;
        std::vector<fs::path> allDirs;
        for (const auto& dirEntry : fs::directory_iterator(baseDir, ec)) {
            if (dirEntry.is_directory()) {
                allDirs.push_back(dirEntry.path());
                diskDirCount++;
            }
        }

        // If there are more disk directories than owned keys, the surplus
        // directories are orphaned.  Without access to the internal hash
        // function we can identify orphans by elimination: keep removing
        // known-good directories (by looking at size order or creation
        // time) until only surplus remain.
        if (diskDirCount > ownedDirCount && removeOrphans) {
            // Mark the smallest directories first as likely orphans.
            // A precise mapping would require the store to expose its
            // key-to-directory mapping; for now we remove directories
            // whose total size is zero (empty / abandoned).
            for (const auto& dir : allDirs) {
                std::error_code emptyEc;
                if (fs::is_empty(dir, emptyEc) && !emptyEc) {
                    result.orphanedFiles.push_back(dir.string());
                    std::error_code rmEc;
                    fs::remove_all(dir, rmEc);
                    if (!rmEc) {
                        result.removedOrphanedFiles++;
                    }
                }
            }
        }
    }

    // Emit per-orphan events
    for (const auto& orphanKey : result.orphanedEntries) {
        CacheEvent orphanEvent{};
        orphanEvent.type = EventType::CacheSyncOrphaned;
        orphanEvent.key = orphanKey;
        events_.emit(orphanEvent);
    }
    for (const auto& orphanFile : result.orphanedFiles) {
        CacheEvent orphanEvent{};
        orphanEvent.type = EventType::CacheSyncOrphaned;
        orphanEvent.key = orphanFile;
        events_.emit(orphanEvent);
    }

    // Emit sync completed summary
    CacheEvent completeEvent{};
    completeEvent.type = EventType::CacheSyncCompleted;
    completeEvent.sizeBytes = static_cast<int64_t>(result.orphanedEntries.size() +
                                                    result.orphanedFiles.size());
    completeEvent.freedBytes = result.removedOrphanedFiles;
    events_.emit(completeEvent);

    return result;
}

void CacheSyncEngine::startPeriodicSync(int64_t intervalMs) {
    if (running_.exchange(true)) return;

    syncThread_ = std::thread([this, intervalMs]() {
        std::unique_lock<std::mutex> lock(cvMutex_);
        while (running_.load()) {
            cv_.wait_for(lock, std::chrono::milliseconds(intervalMs),
                         [this]() { return !running_.load(); });

            if (running_.load()) {
                sync(true);
            }
        }
    });
}

void CacheSyncEngine::stopPeriodicSync() {
    if (!running_.exchange(false)) return;

    {
        std::lock_guard<std::mutex> lock(cvMutex_);
    }
    cv_.notify_all();

    if (syncThread_.joinable()) {
        syncThread_.join();
    }
}

}  // namespace mediacache
