#include <mediacache/cache_sync.h>
#include <mediacache/range_store.h>
#include <cctype>
#include <chrono>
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
    const auto startedAt = std::chrono::steady_clock::now();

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

    // Phase 2: reclaim on-disk data directories owned by no live index entry.
    std::error_code ec;
    if (removeOrphans && fs::exists(baseDir, ec) && fs::is_directory(baseDir, ec)) {
        auto activeEntries = index_.getAll();

        // Precise mode (design §9.7 #6): on the Hashed layout every key owns
        // exactly one directory (baseDir/<hash>), so we can attribute each disk
        // directory to a key and reclaim any that maps to none — now that the
        // storage restructure exposes the key→path mapping (exclusiveKeyDir).
        // Layouts that co-locate keys in shared directories (Flat/Mirror) return
        // nullopt and fall back to the safe empty-dir sweep. `baseDir` is the
        // dedicated data subtree (basePath/data), never the index storage, and
        // we additionally restrict precise deletion to directories whose name is
        // exactly the 16-hex hashKey shape — so internal dirs (`.index`,
        // `.assembled`) or anything unexpected are never touched.
        std::unordered_set<std::string> ownedDirs;
        bool precise = false;
        for (const auto& e : activeEntries) {
            if (auto d = store_.exclusiveKeyDir(e.key)) {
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
            if (!dirEntry.is_directory()) continue;
            const fs::path dir = dirEntry.path();
            const std::string name = dir.filename().string();
            if (name == ".index" || name == ".assembled") continue;  // internal

            bool orphan;
            if (precise) {
                orphan = isHashDirName(name) &&
                         ownedDirs.find(dir.lexically_normal().string()) == ownedDirs.end();
            } else {
                std::error_code emptyEc;
                orphan = fs::is_empty(dir, emptyEc) && !emptyEc;
            }
            if (!orphan) continue;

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
        orphanEvent.key = orphanKey;
        events_.emit(orphanEvent);
    }
    for (const auto& orphanFile : result.orphanedFiles) {
        CacheEvent orphanEvent{};
        orphanEvent.type = EventType::CacheSyncOrphaned;
        orphanEvent.key = orphanFile;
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
