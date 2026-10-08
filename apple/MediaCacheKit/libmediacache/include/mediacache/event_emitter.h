#pragma once
#include "range_map.h"  // ByteRange
#include "logging.h"
#include <string>
#include <functional>
#include <unordered_map>
#include <vector>
#include <mutex>
#include <atomic>
#include <cstdint>

namespace mediacache {

enum class EventType {
    MediaRequested,     // 0
    DownloadStarted,    // 1
    DownloadProgress,   // 2
    DownloadCompleted,  // 3
    DownloadFailed,     // 4
    DownloadCancelled,  // 5
    CacheHit,           // 6
    CacheMiss,          // 7
    CacheStored,        // 8
    CacheEvicted,       // 9
    CacheExpired,       // 10
    CacheInvalidated,   // 11
    CacheCleared,       // 12
    CacheSyncOrphaned,  // 13
    CacheSyncCompleted, // 14
    Error,              // 15
    EntryRevalidated,   // 16
    CacheProgress,      // 17 - streamed bytes/ranges grew for a key (gated + coalesced)
    // Negative cache (docs/negative-caching-design.md). Suppression is silent
    // by construction - no request leaves and no server answers - so these
    // three are the only way an operator can see it working.
    FetchSuppressed,    // 18 - a request was answered from a remembered failure
    FailureRemembered,  // 19 - a terminal failure opened or extended a window
    FailureCleared      // 20 - the asset answered, or the record was cleared
};

/** Event names as they appear in the `event` field of a log record. */
inline const char* eventTypeName(EventType type) {
    switch (type) {
        case EventType::MediaRequested: return "mediaRequested";
        case EventType::DownloadStarted: return "downloadStarted";
        case EventType::DownloadProgress: return "downloadProgress";
        case EventType::DownloadCompleted: return "downloadCompleted";
        case EventType::DownloadFailed: return "downloadFailed";
        case EventType::DownloadCancelled: return "downloadCancelled";
        case EventType::CacheHit: return "cacheHit";
        case EventType::CacheMiss: return "cacheMiss";
        case EventType::CacheStored: return "cacheStored";
        case EventType::CacheEvicted: return "cacheEvicted";
        case EventType::CacheExpired: return "cacheExpired";
        case EventType::CacheInvalidated: return "cacheInvalidated";
        case EventType::CacheCleared: return "cacheCleared";
        case EventType::CacheSyncOrphaned: return "cacheSyncOrphaned";
        case EventType::CacheSyncCompleted: return "cacheSyncCompleted";
        case EventType::Error: return "error";
        case EventType::EntryRevalidated: return "entryRevalidated";
        case EventType::CacheProgress: return "cacheProgress";
        case EventType::FetchSuppressed: return "fetchSuppressed";
        case EventType::FailureRemembered: return "failureRemembered";
        case EventType::FailureCleared: return "failureCleared";
    }
    return "unknown";
}

struct CacheEvent {
    EventType type;
    std::string cacheKey;
    int64_t sizeBytes = 0;
    double latencyMs = 0;
    std::string reason;
    double percent = 0;
    int64_t freedBytes = 0;
    int64_t bytesReceived = 0;
    int64_t totalBytes = 0;  // 0 = unknown (server omitted Content-Length)
    // CacheMiss only: bytes already cached at request time, on a miss that
    // still had *some* of the resource - a streaming session opening on a
    // partly-watched video. A miss because the network was still needed, but
    // these bytes are served locally, so MetricsCollector credits them to
    // totalBytesServedFromCache without counting a hit. 0 for an ordinary
    // whole-file miss, where nothing was there.
    int64_t bytesFromCache = 0;
    // CacheProgress payload: cachedBytes lands in `bytesReceived`, totalSize in
    // `totalBytes`, percent in `percent`; the range that just changed is
    // `[fromBytes, fromBytes+rangeLength)` so subscribers can update
    // incrementally without re-reading the whole range map.
    int64_t fromBytes = 0;
    int64_t rangeLength = 0;
    // CacheProgress only: the full merged buffered range set for the key. Built
    // and attached by the producer **only** when a subscriber for the key asked
    // for ranges (`onForCacheKey(..., wantsRanges=true)` → `cacheKeyWantsRanges(cacheKey)`), so
    // stats-only subscribers never pay the build/marshal cost. Empty otherwise.
    std::vector<ByteRange> ranges;
    // Negative-cache payload (FetchSuppressed / FailureRemembered /
    // FailureCleared). `reason` carries the failure's discriminant; the status
    // is 0 for a transport failure. `suppressUntil` is 0 on a FailureRemembered
    // that is still only *counting* - the status has an `after` threshold that
    // has not been reached, so nothing is suppressed yet.
    int httpStatus = 0;
    int consecutiveFailures = 0;
    int64_t suppressUntil = 0;
};

using EventListener = std::function<void(const CacheEvent&)>;

/**
 * Typed event emitter with two listener tiers, indexed differently:
 *
 *   • Cache-level   `on(type, fn)`            → `Map<type, vec<fn>>`
 *   • Per-key       `onForCacheKey(type, cacheKey, fn)` → `Map<type, Map<cacheKey, vec<fn>>>`
 *
 * On `emit()` we look up both tiers by hash - no key comparison or filter
 * predicate runs anywhere on the hot path. `hasListenersFor(type, key)`
 * is the gate producers use to skip event payload construction when nobody
 * is listening (the common case for high-frequency progress emits).
 *
 * Empty per-key buckets (and per-type maps) are torn down when their last
 * listener unsubscribes so a cache with millions of short-lived handles
 * doesn't accumulate empty maps.
 */
class EventEmitter {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    /**
     * Subscribe to all events of the given type, regardless of cache key.
     * Returns an idempotent unsubscribe handle.
     */
    std::function<void()> on(EventType type, EventListener listener);

    /**
     * Subscribe to events of the given type **scoped to a specific cache
     * key**. Backed by an indexed `Map<type, Map<cacheKey, vec<fn>>>` - emit
     * fan-out is O(1) by key, with no key comparison. Used by the C++
     * `Handle::on()` per-request facade.
     */
    std::function<void()> onForCacheKey(EventType type, const std::string& cacheKey, EventListener listener,
                                   bool wantsRanges = false);

    /**
     * Fan an event out to both tiers - cache-level subscribers for the
     * type and per-key subscribers for `(type, event.key)`. Listeners
     * are snapshotted under the lock and invoked outside it; listener
     * exceptions are caught so one bad listener cannot poison the rest.
     */
    void emit(const CacheEvent& event);

    /**
     * Producer-side fast gate. Returns `true` if at least one listener is
     * registered for `type` - either cache-level or, when `cacheKey` is
     * supplied, for `(type, key)` specifically. Lets producers skip
     * building event payloads for types nobody is observing.
     *
     *     if (events.hasListenersFor(EventType::DownloadProgress, &key)) {
     *         events.emit({ EventType::DownloadProgress, key, ... });
     *     }
     */
    bool hasListenersFor(EventType type) const;
    bool hasListenersFor(EventType type, const std::string& cacheKey) const;

    /**
     * True if at least one per-key `CacheProgress` subscriber for `cacheKey`
     * registered with `wantsRanges=true`. Producers use this to decide whether
     * to build the (variable-cost) merged range list for the payload - the
     * in-core equivalent of the bindings' `includeRanges` opt-in.
     */
    bool cacheKeyWantsRanges(const std::string& cacheKey) const;

    void removeAllListeners(EventType type);
    void removeAllListeners();

    /** Total listener count for `type` across both tiers. */
    int listenerCount(EventType type) const;
    /** Listener count for `(type, key)` from the per-key tier only. */
    int listenerCount(EventType type, const std::string& cacheKey) const;

private:

    log::Logger log_;
    using ListenerId = uint64_t;
    struct Slot { ListenerId id; EventListener fn; };

    struct EventTypeHash {
        std::size_t operator()(EventType t) const noexcept {
            return std::hash<int>{}(static_cast<int>(t));
        }
    };

    mutable std::mutex mutex_;
    // Cache-level: type → ordered vector of {id, fn}.
    std::unordered_map<EventType, std::vector<Slot>, EventTypeHash> cacheLevel_;
    // Per-key: type → key → ordered vector of {id, fn}.
    std::unordered_map<
        EventType,
        std::unordered_map<std::string, std::vector<Slot>>,
        EventTypeHash> perCacheKey_;
    // Per-key count of CacheProgress subscribers that asked for ranges. Keyed by
    // cache key; a positive count means `cacheKeyWantsRanges(cacheKey)` is true.
    std::unordered_map<std::string, int> rangeWanters_;
    std::atomic<ListenerId> nextId_{0};
};

}  // namespace mediacache
