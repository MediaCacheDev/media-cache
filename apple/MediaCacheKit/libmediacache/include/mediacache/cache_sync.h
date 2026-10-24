#pragma once
#include "cache_index.h"
#include <cstdint>
#include "logging.h"
#include "event_emitter.h"
#include <string>
#include <vector>
#include <functional>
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

/**
 * When the index and the disk are reconciled, and how forcefully.
 *
 * `onStartup` is on by default: an index that quietly over-reports its size, or
 * that holds rows for bytes that are gone, is a bug the cache can fix by itself,
 * and requiring every host to know that first defeats the point. It costs one
 * pass over the index per launch, off the calling thread (see
 * `CacheSyncEngine::start`).
 *
 * `removeOrphanedFiles` is off by default, and that asymmetry is deliberate:
 * repairing records is safe and idempotent, whereas deleting is neither. The case
 * that decides it is a version rollback - an older build cannot parse newer index
 * records, skips them, and every file they named then looks like an orphan.
 * Reconciling by default is right; deleting a user's cache because they
 * downgraded is not. See `docs/sync-redesign.md` §4.2.
 *
 * It is also the switch that lets the automatic passes delete anything at all:
 * left off, they repair accounting and touch nothing else.
 */
struct SyncConfig {
    bool onStartup = true;
    bool periodic = false;
    int64_t intervalMs = 3600000;
    bool removeOrphanedFiles = false;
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

    /**
     * @param removeOrphans Reclaim files that no index entry claims (Phase 2).
     * @param automatic Set for the passes this engine schedules itself. Those run
     *   alongside the app's own writes, so they repair accounting but drop no
     *   index rows unless `removeOrphans` says the host wants that too: between a
     *   row being written and its bytes landing, a live entry is indistinguishable
     *   from a dead one, and an entry whose payload really is missing is caught
     *   and refetched on its next read anyway. A foreground `sync()` has no such
     *   restraint, because the caller has picked the moment.
     */
    SyncResult sync(bool removeOrphans, bool automatic = false);

    /**
     * Keys with a download in flight, so the orphan sweep can spare directories
     * whose index row has not been written yet. Without it, Phase 2 racing a
     * download deletes the bytes underneath the writer - which only became
     * reachable when the startup pass moved off the constructor, where it used to
     * run before any download could exist (`docs/sync-redesign.md` §4.3b).
     * Unset means "assume nothing is in flight", which is right for a standalone
     * engine and for most of the test suite.
     */
    void setInFlightCacheKeysProvider(std::function<std::vector<std::string>()> provider) {
        inFlightCacheKeys_ = std::move(provider);
    }

    /**
     * Runs the startup pass and/or the periodic loop described by `config`, on a
     * single worker thread this object owns and joins. Returns immediately: the
     * startup pass is I/O proportional to the index size and the caller is
     * usually a constructor on the host's main thread.
     *
     * Spawns nothing when the config asks for neither.
     */
    void start(const SyncConfig& config);

    /**
     * Joins the worker. A pass already under way is asked to stop between
     * entries rather than being abandoned, so teardown is not held for a whole
     * sweep of a large index; work already done is committed, and the rest is
     * simply the next launch's problem.
     */
    void stop();

    /**
     * Blocks until the startup pass has finished, or `timeoutMs` elapses, or the
     * worker exits without running one. Returns whether a startup pass completed;
     * a pass that threw has finished but not completed, so it returns false.
     * Exists because `start()` is asynchronous and both tests and hosts otherwise
     * have no way to observe a pass that is meant to be invisible.
     */
    bool waitForStartupSync(int64_t timeoutMs);

private:
    // One automatic pass on the worker thread. Returns false when the pass
    // threw; the throw is logged as `index.sync_failed` and goes no further.
    bool runContained(const char* reason, bool removeOrphans) noexcept;

    log::Logger log_;
    CacheIndex& index_;
    RangeStore& store_;
    EventEmitter& events_;
    std::function<std::vector<std::string>()> inFlightCacheKeys_;
    std::thread syncThread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> startupDone_{false};
    std::mutex cvMutex_;
    std::condition_variable cv_;
    std::mutex startupMutex_;
    std::condition_variable startupCv_;
    // The startup pass is over, whether or not it succeeded (guarded by
    // startupMutex_). Without it a failed pass held waiters for their timeout.
    bool startupEnded_ = false;
};

}  // namespace mediacache
