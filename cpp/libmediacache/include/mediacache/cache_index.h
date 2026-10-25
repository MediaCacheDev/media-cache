#pragma once
#include "retry_policy.h"
#include "negative_cache.h"
#include "logging.h"
#include "index_adapter.h"
#include <string>
#include <vector>
#include <unordered_map>
#include <unordered_set>
#include <optional>
#include <cstdint>
#include <memory>
#include <mutex>
#include <thread>
#include <condition_variable>
#include <chrono>
#include <functional>

namespace mediacache {

/**
 * Index write cadence (design §9.6 / index-persistence doc §5.3). Native
 * mirror of the web `indexPersistence.mode`. `Auto` resolves to `Coalesced`
 * (perf-by-default on both platforms); `Through` writes each mutation's one
 * record immediately - O(1) on every native adapter since all are granular.
 */
enum class IndexPersistMode { Auto, Coalesced, Through };

/**
 * Coalesced index-persistence cadence (design §9.6). The native mirror of the
 * web `IndexPersistenceConfig`. `persist()` stays an immediate synchronous
 * flush; `schedulePersist()` batches frequent loss-tolerant writes (the
 * per-segment chunk-table updates) onto a debounced background flush so a
 * 1000-segment download does not rewrite the whole index 1000 times.
 */
struct IndexPersistConfig {
    /** Write cadence. `Through` bypasses the debounce entirely. */
    IndexPersistMode mode = IndexPersistMode::Auto;
    /** Quiet-period after the last change before a coalesced flush fires. */
    int64_t debounceMs = 100;
    /** Hard cap: a steady write stream still flushes at least this often. */
    int64_t maxDelayMs = 1000;
    /** Flush after this many pending changes regardless of the timers. */
    int maxBatch = 256;
};

/**
 * Cross-realm index coherence (design §9.6 / index-persistence doc §5) - for
 * sharing one backing index across processes (app + extension). Native mirror
 * of the web `IndexCoherenceConfig`. Cheap here because every native adapter
 * is granular (one record per key).
 */
struct IndexCoherenceConfig {
    /**
     * This holder is a *secondary* realm on a shared index: implies
     * `readThrough` (unless explicitly disabled) and the owning `MediaCache`
     * turns local periodic sweeps OFF - one designated holder owns eviction
     * (§5.7). The eviction owner uses `readThrough=true` WITHOUT `shared`.
     */
    bool shared = false;
    /** Consult the backend on reads so cross-realm create/update/delete show. */
    bool readThrough = false;
    /** Re-read a key only if the local copy is older than this (0 = every read). */
    int64_t staleMs = 0;
};

/**
 * One chunk/member's metadata inside a parent's packed chunk table (design §6).
 * Keyed by member id (HLS/DASH) or byte-window "from-to" (progressive/range).
 * Carries the full eviction-relevant stat set so the configured policy can rank
 * chunks the same way it ranks top-level entries (§6.4) - without exploding the
 * index into one row per segment. Persisted compactly (see entryToJson).
 */
struct ChunkMeta {
    int64_t offset = 0;          ///< byte offset in the parent's space (json "o")
    int64_t length = 0;          ///< byte length (json "l")
    int64_t lastAccessedAt = 0;  ///< epoch ms, recency for LRU/Decay (json "at")
    int64_t accessCount = 0;     ///< hit count for LFU (json "n")
    double score = 0.0;          ///< decay score (json "s")
    int64_t ttl = -1;            ///< per-chunk TTL seconds; -1 unset (json "ttl")
    int64_t createdAt = 0;       ///< epoch ms (json "ct")
};

struct CacheEntry {
    std::string cacheKey;
    std::string url;
    int64_t totalSize = -1;       // -1 if unknown
    int64_t cachedBytes = 0;
    int64_t createdAt = 0;        // unix timestamp ms
    int64_t lastAccessedAt = 0;
    int64_t expiresAt = 0;        // 0 = no expiry
    std::vector<std::string> tags;
    bool complete = false;
    std::string etag;             // ETag from response, for conditional revalidation
    std::string lastModified;     // Last-Modified from response, for conditional revalidation
    int64_t signedUrlExpiresAt = 0; // epoch ms, 0 = not a signed URL
    double score = 0.0;           // decay score - updated on every access
    int64_t accessCount = 0;      // total cache hits
    bool pinned = false;          // pinned entries survive eviction (only TTL removes them)
    bool stale = false;            // requires revalidation before serving (no-cache / must-revalidate)
    int64_t swrExpiresAt = 0;       // 0 = no SWR window; epoch ms when stale-while-revalidate window ends

    // Chunk-level video support
    std::string parentCacheKey;         // non-empty for chunk entries; references the parent video key
    int64_t chunkIndex = -1;            // -1 = not a chunk; >= 0 = chunk index within parent
    int64_t chunkStart = 0;             // byte offset start in parent file (progressive only)
    int64_t chunkEnd = 0;               // byte offset end, exclusive (progressive only)
    std::string evictionGranularity;    // "whole" or "chunk" (set on parent entries only)
    std::string chunkType;              // "progressive", "hls", or "dash" (set on parent entries only)
    std::string filename;               // actual filename for storage (e.g., "video.mp4", "segment_003.ts")

    // ── Persisted request defaults ─────────────────────────────────────
    // Mirrors the persistable subset of `GetOptions`. Populated last-write-
    // wins by every successful `put()` and `get()` and replayed on subsequent
    // refetches by the strategy engine via `resolveFetchContext()` (call >
    // entry > cache config). Older on-disk entries lack these fields - the
    // resolver's "first non-default-wins" walk treats them as unset.

    /** Strategy type (`"network-first"`, or a custom type). Empty = unset. */
    std::string strategy;
    /** -1 = unset; otherwise int cast of `enum class DownloadPriority`. */
    int priority = -1;
    /** Empty = unset; otherwise the credentials mode ("include" | "omit" | "same-origin"). */
    std::string credentials;
    /** -1 = unset, 0 = false, 1 = true. */
    int ignoreServerHeaders = -1;
    /** -1 = unset, 0 = false, 1 = true. */
    int includeQueryString = -1;
    /** Empty = unset; otherwise "original" | "uuid". */
    std::string naming;
    /** Content version stamp (web `version`): bump to invalidate without
     *  changing the URL. Persisted so the derived change-detection stamp
     *  (etag → version → size) survives restart. Empty = unset. */
    std::string version;
    /** Persisted retry policy. nullopt = unset (fall through to cache config). */
    std::optional<RetryPolicy> retry;
    /** Persisted request headers (3-tier merge with config + per-call). */
    std::unordered_map<std::string, std::string> requestHeaders;

    // ── Packed chunk table (design §6) ─────────────────────────────────
    // Set on composite parents (HLS/DASH/byte-range). One record per cached
    // member, carrying per-chunk eviction stats so a 1000-segment video stays
    // ONE index row instead of 1000. Empty on ordinary (non-composite) entries.
    // Authoritative for cachedBytes on composites: cachedBytes == Σ chunks[].length.
    std::unordered_map<std::string, ChunkMeta> chunks;

    // ── Folded RangeStore coverage (design §6.5 / p8) ──────────────────
    // The per-key byte coverage (RangeMap JSON) and physical segment size that
    // used to live in a separate `.index/<hash>.json` sidecar. Folding them here
    // collapses the storage to two surfaces (data bytes + index record). Written
    // by the CacheIndex-backed IRangeIndexStore, NOT by ordinary metadata put()s
    // - CacheIndex::put preserves these across a metadata write (see put()).
    std::string coverage;       ///< RangeMap::toJSON(); empty = no coverage
    int64_t segmentSize = 0;    ///< physical segment size; 0 = sparse/single file

    // ── Folded composite metadata sidecars (design §6.5 / p8) ──────────
    // The Layer-2 sidecars that used to live in `.members.json` /
    // `.signed-urls.json`, keyed by sidecar name ("members", "signed-urls").
    // Opaque JSON blobs owned by CompositeStore/VideoMemberStore; like coverage
    // they are written by the index-backed IMetadataStore and preserved across
    // ordinary metadata put()s (see CacheIndex::put).
    std::unordered_map<std::string, std::string> sidecars;

    // ── Negative cache (docs/negative-caching-design.md) ───────────────
    // What is known about this asset's *failures*. Absent until something
    // fails with the policy enabled. An annotation rather than an entry of its
    // own, which is what lets a row carry bytes AND a failure - a cached image
    // whose revalidation now 500s keeps serving under stale-if-error while the
    // origin is spared.
    std::optional<FailureRecord> failure;
};

/**
 * True when a row holds a failure and nothing else - no bytes, never completed.
 *
 * Two invariants hang off this. Such a row must never be *served*: a zero-byte
 * incomplete entry returned as a hit is how a broken asset becomes a permanent
 * hit serving an empty URI. And it must never be judged by the rules that apply
 * to real entries - it is invisible to byte-pressure eviction (it frees
 * nothing) and to completeness repair.
 */
inline bool isFailureOnlyEntry(const CacheEntry& e) {
    return e.failure.has_value() && !e.complete && e.cachedBytes == 0;
}

/**
 * True for a composite parent or member - HLS/DASH/byte-range. Partial coverage
 * is their normal resting state, and they are read through the range path rather
 * than served whole, so the completeness rules below do not apply to them.
 */
bool isCompositeEntry(const CacheEntry& entry);

/**
 * True for a row that no completed fetch or `put` ever wrote. Coverage can reach
 * the index before an entry does - `CompositeStore::writeMember` persists a
 * member's bytes and only then seeds the parent - so the CacheIndex-backed
 * `IRangeIndexStore` upserts a stub to hang that coverage on. A stub has no URL
 * to refetch from and no size to check against; serving one is how an
 * interrupted download used to become a permanent cache hit that returned an
 * empty URI (docs/partial-bytes-cancellation-and-coverage.md §4).
 */
bool isProvisionalEntry(const CacheEntry& entry);

/**
 * True when a plain (non-composite) entry holds fewer bytes than the total the
 * origin reported. `cachedBytes` is a parameter rather than being read off the
 * entry so callers holding live `RangeStore` coverage can pass that instead -
 * the row's own count can lag a write, and a stub's is simply zero.
 *
 * An unknown total (`totalSize <= 0`) is not incomplete: a 200 without a
 * Content-Length is a legitimate complete download, and the fetch path back-fills
 * `totalSize` from the bytes received in that case.
 */
bool isKnownIncomplete(const CacheEntry& entry, int64_t cachedBytes);

class CacheIndex {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) {
        log_ = std::move(log);
        if (adapter_) adapter_->attachLog(log_);
    }
    /**
     * Construct over the default filesystem index adapter rooted at
     * `indexFilePath` (one JSON file per entry under `<dir>/entries/` + a meta
     * doc). Back-compat: this is the historical constructor.
     */
    explicit CacheIndex(const std::string& indexFilePath);
    /**
     * Construct over a host-supplied {@link IIndexAdapter} (SQLite, encrypted
     * KV, …). The core still owns serialization, the in-memory Map and the
     * coalesced flush; the adapter only persists opaque records (design §11.3).
     */
    explicit CacheIndex(std::shared_ptr<IIndexAdapter> adapter);
    ~CacheIndex();

    /** The backing index adapter (never null - defaults to filesystem). */
    IIndexAdapter& adapter() const { return *adapter_; }

    void put(const CacheEntry& entry);
    std::optional<CacheEntry> get(const std::string& cacheKey) const;
    void remove(const std::string& cacheKey);
    /**
     * Drop several keys under a single lock acquisition. Returns how many of
     * them were actually present, so a batch invalidation can report what it
     * removed rather than what it was asked to remove.
     */
    int removeMany(const std::vector<std::string>& cacheKeys);
    bool has(const std::string& cacheKey) const;
    void touch(const std::string& cacheKey);  // update lastAccessedAt to now
    void touchWithDecay(const std::string& cacheKey, double lambda);  // update score + accessCount

    /**
     * Apply an in-place mutation to one entry under the index lock and mark it
     * dirty for the granular write-back. Returns false if the key is absent.
     * Preferred over `entriesMut()` so the change is captured by the per-entry
     * dirty set (design §9.6) and persisted on the next flush.
     */
    bool update(const std::string& cacheKey,
                const std::function<void(CacheEntry&)>& fn);

    void pin(const std::string& cacheKey);
    void unpin(const std::string& cacheKey);

    // Chunk-level helpers
    std::vector<CacheEntry> getChunks(const std::string& parentCacheKey) const;
    void removeChunks(const std::string& parentCacheKey);
    std::vector<CacheEntry> getAllTopLevel() const;  // excludes chunk entries
    int getEntryCountTopLevel() const;               // excludes chunk entries
    CacheEntry aggregateParent(const std::string& parentCacheKey) const;  // recompute parent stats from chunks
    bool isChunkEntry(const std::string& cacheKey) const;

    std::vector<CacheEntry> getAll() const;
    std::vector<CacheEntry> getByTag(const std::string& tag) const;
    std::vector<std::string> getExpired(int64_t now) const;
    std::vector<std::string> getLRUCacheKeys(int count) const;  // sorted by lastAccessedAt ascending
    std::vector<std::string> getLFUCacheKeys(int count) const;  // sorted by accessCount ascending
    std::vector<std::string> getDecayCacheKeys(int count, double lambda,
                                          double sizeWeight, double ageWeight) const;

    int64_t getTotalCachedSize() const;
    int getEntryCount() const;

    const std::unordered_map<std::string, CacheEntry>& entries() const;
    std::unordered_map<std::string, CacheEntry>& entriesMut();

    int64_t lastActiveAt() const;
    void setLastActiveAt(int64_t ms);

    void persist();  // immediate synchronous write to disk as JSON
    void load();     // read from disk JSON

    /**
     * Coalesced write-back (design §9.6). Marks the index dirty and lets a
     * debounced background flush write it, collapsing a burst of mutations
     * (e.g. per-segment chunk-table updates) into far fewer whole-index writes.
     * Loss-tolerant: a hard crash inside the debounce window loses only the
     * last few ms of *index* updates - the data is already on disk and a stale
     * index just re-probes (see §9.6 crash-window note). Clean shutdown is
     * always durable: the destructor (and `MediaCache::~MediaCache`) flush.
     */
    void schedulePersist();

    /** Stop the background flush thread and write any pending changes. */
    void dispose();

    /** Override the coalescing cadence / write mode (call before scheduling). */
    void setPersistConfig(const IndexPersistConfig& cfg);

    /**
     * Enable cross-realm read coherence (design §9.6 / persistence doc §5).
     * `shared` implies `readThrough` unless it was explicitly disabled by the
     * caller - resolve that before calling (MediaCache does).
     */
    void setCoherenceConfig(const IndexCoherenceConfig& cfg);

    // ── Tier-3 query pushdown (tier3-query-pushdown-design.md §3/§5.3) ──

    /**
     * True when any top-level entry uses chunk-granularity eviction. Those
     * caches are ineligible for query pushdown (their candidates are
     * synthesized from packed chunk tables, which the backend can't rank).
     * Cached - recomputed lazily after mutations, not scanned per call.
     */
    bool hasChunkGranularityParents() const;

    /**
     * Tier-3 query with the flush-before-query freshness contract (§2.4):
     * flushes dirty/removed keys to the adapter first (no-op when clean / in
     * through mode), then delegates to `adapter().evictionCandidates`.
     * Returns empty when `caps().query` is false or when a previous adapter
     * throw latched pushdown off for this index (fail-safe - callers fall
     * back to the in-memory ranking).
     */
    std::vector<std::string> queryEvictionCandidates(
        const IndexQueryDescriptor& descriptor, int count,
        const IndexEvictionFilters& filters);

private:

    log::Logger log_;
    std::shared_ptr<IIndexAdapter> adapter_;
    mutable std::mutex mutex_;
    // `mutable`: read-through refresh (a logically-const read) reconciles the
    // local copy with the backend under mutex_ (design §9.6).
    mutable std::unordered_map<std::string, CacheEntry> entries_;
    int64_t lastActiveAt_ = 0;

    // ── Cross-realm read-through (design §9.6 / persistence doc §5) ─────
    IndexCoherenceConfig coherence_;
    /** Per-key recency of the last backend consult (epoch ms). */
    mutable std::unordered_map<std::string, int64_t> lastReadAt_;
    /**
     * Re-read one key from the adapter and reconcile the local copy: backend
     * absent ⇒ cross-realm delete (drop local, do NOT re-persist the removal);
     * present ⇒ adopt, preserving the LOCAL packed chunk table (per-chunk
     * coherence is deferred; tier-2 parents are stored chunks-stripped anyway).
     * A locally-dirty/removed key wins. Caller holds mutex_. No-op unless
     * `coherence_.readThrough`.
     */
    void refreshFromBackendLocked(const std::string& cacheKey) const;

    // ── Granular per-entry persistence (design §9.4/§6.5) ───────────────
    // The index is stored as one file per entry under `<indexDir>/entries/`,
    // plus a small meta file (lastActiveAt) at `indexFilePath_`. A per-entry
    // dirty/removed set (guarded by mutex_, populated by every mutator) lets a
    // coalesced flush write only what changed - O(changed), not O(n) - which
    // is what makes folding per-key coverage/members into the record affordable
    // (stage 2b/2c). `persist()` still writes a full snapshot for robustness.
    std::unordered_set<std::string> dirtyCacheKeys_;
    std::unordered_set<std::string> removedCacheKeys_;
    bool metaDirty_ = true;
    void markDirty(const std::string& cacheKey);    // caller holds mutex_
    void markRemoved(const std::string& cacheKey);  // caller holds mutex_

    /**
     * May this realm tell the adapter "this is every entry there is"?
     *
     * Only when nothing else writes the same records. On a shared or
     * read-through index another realm does, so the claim would be false and
     * `replaceAll` would license the backend to discard their entries. Those
     * indexes get the long-hand mirror instead (write each entry, prune what is
     * no longer in memory). Evaluated per flush rather than cached, since
     * `setCoherenceConfig()` lands after construction. Caller holds mutex_.
     *
     * Note what is deliberately NOT considered here: how expensive the write
     * is, or whether the backend would rather consolidate. Both are the
     * adapter's to weigh, and the filesystem's answer is not everyone's.
     */
    bool canClaimWholeSetLocked() const;
    /** Write the small index-wide meta doc (lastActiveAt). Caller holds mutex_. */
    void writeMetaLocked();
    /** Drop tier-2 chunk rows whose parent or member is gone. Caller holds mutex_. */
    void sweepChunkOrphansLocked();

    // ── Tier-3 pushdown state (guarded by mutex_) ───────────────────────
    // Eligibility cache for hasChunkGranularityParents(): invalidated at the
    // markDirty/markRemoved choke points (every mutation flows through one),
    // plus load() and read-through adoption.
    mutable bool chunkParentsStale_ = true;
    mutable bool chunkParentsCached_ = false;
    // Pushdown suspension after an adapter evictionCandidates throw. Suspended
    // rather than latched: a locked database file or a single I/O fault should
    // not cost backend-ranked eviction for the life of the process, but nor
    // should a genuinely broken backend be asked again on every sweep. Doubles
    // per consecutive failure, capped, and resets on the first success.
    int64_t queryPushdownRetryAt_ = 0;   // steady-clock ms; 0 = pushdown live
    int queryPushdownFailures_ = 0;
    static constexpr int64_t kPushdownCooldownMs = 60'000;
    static constexpr int64_t kPushdownCooldownMaxMs = 30 * 60'000;

    /// Milliseconds on the steady clock, for the pushdown cooldown only.
    static int64_t steadyNowMs();
    /// Suspends pushdown with the next backoff step. Caller holds `mutex_`.
    int64_t suspendPushdownLocked();

public:
    /// Cooldowns are minutes long by design, so tests move the clock rather
    /// than wait on it. Not part of the supported surface.
    void setPushdownRetryAtForTest(int64_t atMs) {
        std::lock_guard<std::mutex> lock(mutex_);
        queryPushdownRetryAt_ = atMs;
    }
    /// The delay the *next* retry is waiting out, in ms.
    int64_t pushdownRetryDelayForTest() const {
        std::lock_guard<std::mutex> lock(mutex_);
        int64_t delay = kPushdownCooldownMs;
        for (int i = 1; i < queryPushdownFailures_ && delay < kPushdownCooldownMaxMs; ++i)
            delay *= 2;
        return delay > kPushdownCooldownMaxMs ? kPushdownCooldownMaxMs : delay;
    }

private:

    // ── Tier-2 granular chunk rows (design §9.4) ────────────────────────
    // Mirror of adapter_->caps().granularChunks, captured at construction. When
    // true the core stops packing a composite's chunk table into the parent
    // record (entryToJson omits it) and persists one adapter row per chunk via
    // putChunk/removeChunk. `chunkShadow_` tracks the last-persisted chunk set
    // per parent (chunkId → cheap fingerprint) so a coalesced flush writes only
    // the chunks that actually changed - O(changed), not O(all chunks).
    bool granularChunks_ = false;
    std::unordered_map<std::string,
                       std::unordered_map<std::string, uint64_t>> chunkShadow_;
    // Diff entries_[parentCacheKey].chunks vs chunkShadow_[parentCacheKey] and emit the
    // minimal put/removeChunk set, updating the shadow. Caller holds mutex_.
    // No-op unless granularChunks_.
    void reconcileChunksLocked(const std::string& parentCacheKey);

    // ── Coalesced persistence (design §9.6) ────────────────────────────
    void writeToDisk(bool fullSnapshot);  // the actual file write; takes mutex_
    /**
     * `writeToDisk` for the callers with nobody to throw to: the flush thread,
     * write-through mutations (which may run on the eviction or sync thread),
     * the pushdown freshness flush and `dispose()` (run from the destructor).
     * An adapter that throws there used to terminate the process. Logs
     * `index.flush_failed` with `reason` and returns false; the dirty and
     * removed sets survive a failed write, so the next flush retries them.
     */
    bool tryWriteToDisk(bool fullSnapshot, const char* reason) noexcept;
    void flushLoop();            // background debounce/flush worker
    IndexPersistConfig persistConfig_;
    mutable std::mutex schedMutex_;           // guards the scheduler state below
    std::condition_variable schedCv_;
    std::thread flushThread_;
    bool flushThreadStarted_ = false;
    bool stopFlush_ = false;
    bool disposed_ = false;
    bool flushPending_ = false;
    int pendingCount_ = 0;
    std::chrono::steady_clock::time_point firstDirtyAt_;
    std::chrono::steady_clock::time_point lastDirtyAt_;
    // Retry backoff after a failed background flush: doubles per consecutive
    // failure up to the cap, resets on the first success. A backend that is
    // down is retried about once a minute rather than on every mutation.
    int flushFailures_ = 0;
    int64_t flushRetryBaseMs_ = 1'000;
    static constexpr int64_t kFlushRetryMaxMs = 60'000;
    int64_t flushRetryDelayLocked() const;

public:
    /// The backoff starts at a second, so tests shorten it rather than wait.
    /// Not part of the supported surface.
    void setFlushRetryBaseMsForTest(int64_t ms) {
        std::lock_guard<std::mutex> lk(schedMutex_);
        flushRetryBaseMs_ = ms;
    }
};

}  // namespace mediacache
