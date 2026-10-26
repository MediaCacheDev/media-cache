#pragma once
#include "range_store.h"
#include <cstdint>
#include "logging.h"
#include "tee_buffer.h"
#include "platform_http.h"
#include "retry_policy.h"
#include "connectivity_observer.h"
#include "event_emitter.h"
#include "progress_gate.h"
#include <string>
#include <functional>
#include <memory>
#include <queue>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <optional>
#include <unordered_map>
#include <vector>

namespace mediacache {

enum class DownloadPriority { High = 0, Normal = 1, Low = 2, Background = 3 };

/**
 * Where a download's bytes go instead of the cache - a network-only stream,
 * which must write nothing. A request with a sink leaves the store, the tee,
 * the index and the size and written-bytes callbacks alone.
 */
class DownloadSink {
public:
    virtual ~DownloadSink() = default;
    /** The resource's full size, as soon as a response says it. */
    virtual void onTotalSize(int64_t totalSize) = 0;
    virtual void write(int64_t offset, const uint8_t* data, size_t length) = 0;
};

struct DownloadRequest {
    std::string cacheKey;
    std::string url;
    int64_t fromBytes = -1;
    int64_t toBytes = -1;
    DownloadPriority priority = DownloadPriority::Normal;
    std::unordered_map<std::string, std::string> headers;
    /** Optional per-request retry policy override. When set, fully replaces
     *  the DownloadManager's default policy for this request - hosts are
     *  expected to merge cache-level and item-level configs before enqueuing. */
    std::optional<RetryPolicy> retryOverride;
    /** Per-request transport timeouts; unset fields inherit the manager's default. */
    TransportTimeouts timeouts;
    /** Set: the bytes go here, not to the cache. Only for a ranged request. */
    std::shared_ptr<DownloadSink> sink;
};

/**
 * Structured retry event emitted by the DownloadManager for observability.
 * Hosts map these to application-level events (see event_emitter.h).
 */
enum class RetryEventKind {
    Scheduled,          // about to sleep for `delayMs` before attempt `attempt`
    ReconnectWaiting,   // offline; blocked on ConnectivityObserver
    ReconnectResumed,   // connectivity returned; will now retry
    ReconnectTimeout,   // reconnectWaitMs elapsed without recovery
    Exhausted,          // no more attempts; giving up
};

struct RetryEvent {
    std::string cacheKey;
    std::string url;
    RetryEventKind kind = RetryEventKind::Scheduled;
    int attempt = 0;          // 0-indexed; the upcoming attempt number
    int maxAttempts = 0;      // resolved maxRetries for this lane
    int64_t delayMs = 0;      // scheduled backoff (Scheduled) or wait (ReconnectWaiting)
    int httpStatus = 0;       // HTTP status that triggered retry (0 = transport)
    std::string errorMessage; // last attempt's error
    std::string lane;         // "http" | "transport"
};

struct DownloadProgress {
    std::string cacheKey;
    int64_t bytesReceived = 0;
    int64_t totalBytes = 0;
    double percent = 0;
};

struct DownloadResult {
    std::string cacheKey;
    bool success = false;
    int httpStatus = 0;
    int64_t bytesDownloaded = 0;
    int64_t totalSize = -1;
    std::string errorMessage;
    std::unordered_map<std::string, std::string> responseHeaders;

    /// Wall time of the HTTP request that produced this outcome, in ms.
    ///
    /// One attempt, not the whole retry sequence: each attempt is timed
    /// separately and this reports the last one, so backoff sleeps do not land
    /// in a latency figure. For the aggregate result of `downloadMissing` it is
    /// the *mean* over the sub-requests it fanned out to - a window fill is one
    /// download, but its latency should still read as a per-request number
    /// rather than the wall time of the whole fill.
    ///
    /// Feeds `CacheEvent::latencyMs` → `avgNetworkLatencyMs`. Before this
    /// existed, every DownloadCompleted from the `get()` path carried the
    /// default 0 while still counting, quietly dragging the average to zero.
    double latencyMs = 0;

    /// The response headers were fine (2xx) and the body died partway through.
    /// `httpStatus` still reports the status the server sent, so callers that
    /// key on 304 / 403 keep working, but the download failed and retries
    /// belong in the transport lane rather than the HTTP-status one - nothing
    /// about a 200 is worth re-evaluating when the socket is what broke.
    bool bodyFailed = false;
};

using ProgressCallback = std::function<void(const DownloadProgress&)>;
using CompletionCallback = std::function<void(const DownloadResult&)>;

class DownloadManager {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    /** Cache-level transport timeouts that requests' unset fields fall back to. */
    void setDefaultTimeouts(TransportTimeouts timeouts) { defaultTimeouts_ = timeouts; }
    const TransportTimeouts& defaultTimeouts() const { return defaultTimeouts_; }
    /**
     * Internal safety ceiling applied when the caller passes `maxConcurrent <= 0`
     * ("unlimited"). Worker threads are pre-spawned, so an unbounded value would
     * either deadlock (0 → no workers) or exhaust system resources. 64 is well
     * above what TCP/HTTP can usefully drive on a mobile device - HTTP/2
     * multiplexes over one connection per host, and HTTP/1.1 user agents
     * typically cap at 6 concurrent connections per host anyway.
     */
    static constexpr int kUnlimitedConcurrencyCap = 64;

    DownloadManager(RangeStore& store, TeeBuffer& teeBuffer,
                    std::shared_ptr<PlatformHttp> http, int maxConcurrent = 0,
                    RetryPolicy retryPolicy = {},
                    ConnectivityObserver* connectivity = nullptr);
    ~DownloadManager();

    void enqueue(const DownloadRequest& request,
                 ProgressCallback onProgress = nullptr,
                 CompletionCallback onComplete = nullptr);

    void cancel(const std::string& cacheKey);
    void cancelAll();

    /**
     * Counts the streaming sessions reading `cacheKey`. `cancel` reaches every
     * download for the key, whichever session asked for it, so a session that
     * stops reading cancels only when it was the last reader: the others are
     * still waiting for those bytes.
     */
    void addStreamReader(const std::string& cacheKey);
    /** One reader of `cacheKey` stopped. Returns how many are left. */
    int removeStreamReader(const std::string& cacheKey);
    int streamReaders(const std::string& cacheKey) const;

    void setPriority(const std::string& cacheKey, DownloadPriority priority);

    PlatformHttp& http() { return *http_; }

    /**
     * The connectivity observer this manager retries against, or null when the
     * host wired none. Exposed so the strategy layer can ask the same source of
     * truth: the negative cache must not remember a transport failure that
     * happened while the device was known to be offline, or one tunnel poisons
     * every asset requested during it.
     */
    ConnectivityObserver* connectivity() const { return connectivity_; }

    struct QueueState {
        int active = 0;
        int queued = 0;
        int byPriorityHigh = 0;
        int byPriorityNormal = 0;
        int byPriorityLow = 0;
        int byPriorityBackground = 0;
    };
    QueueState getQueueState() const;

    /** True if any download for `cacheKey` (any range) is currently in flight.
     *  Lets eviction protect a resource that is being actively written so a
     *  size sweep never deletes data mid-download. */
    bool isCacheKeyInFlight(const std::string& cacheKey) const;

    /** Every distinct base key with a download in flight. `isCacheKeyInFlight` answers
     *  "is this one busy?"; sync's orphan sweep needs the other direction - the
     *  keys whose on-disk directory must be spared even though no index entry
     *  claims it yet, because the row is written after the bytes. Queued-but-not-
     *  started downloads are deliberately absent: they have written nothing, so
     *  they own no directory to protect. */
    std::vector<std::string> inFlightCacheKeys() const;

    void downloadMissing(const std::string& cacheKey, const std::string& url,
                         int64_t fromBytes, int64_t toBytes,
                         DownloadPriority priority = DownloadPriority::Normal,
                         ProgressCallback onProgress = nullptr,
                         CompletionCallback onComplete = nullptr,
                         const std::unordered_map<std::string, std::string>& headers = {},
                         std::optional<RetryPolicy> retryOverride = std::nullopt,
                         TransportTimeouts timeouts = {});

    void start();
    void stop();

    using DataAvailableCallback = std::function<void()>;
    void setDataAvailableCallback(DataAvailableCallback cb);

    using TotalSizeCallback = std::function<void(const std::string& cacheKey, int64_t totalSize)>;
    void setTotalSizeCallback(TotalSizeCallback cb);

    using DataWrittenCallback = std::function<void(const std::string& cacheKey, int64_t offset, size_t length)>;
    void setDataWrittenCallback(DataWrittenCallback cb);

    void setRetryCallback(std::function<void()> cb);

    using RetryEventCallback = std::function<void(const RetryEvent&)>;
    void setRetryEventCallback(RetryEventCallback cb);

    /**
     * Wire an `EventEmitter` so the streaming chunk path emits
     * `EventType::DownloadProgress` events as bytes arrive. Each emit is
     * gated on `emitter->hasListenersFor(DownloadProgress, key)` - when
     * nobody is subscribed (cache-level or per-key), the per-chunk
     * `CacheEvent` allocation is skipped entirely. SDK facades can hook
     * `emitter.onForCacheKey(DownloadProgress, cacheKey, fn)` to build per-handle
     * progress without paying any cost when there are no observers.
     *
     * Pass `nullptr` to detach. Caller must outlive the DownloadManager.
     */
    void setEventEmitter(EventEmitter* emitter);

    /**
     * Configure emit-side coalescing for `EventType::DownloadProgress`, mirroring
     * the core's `CacheProgress` coalescer. Per-key rate-limit by interval (ms)
     * **and** min byte advance; terminal (100%) always flushes. Defaults
     * 100 ms / 0. Wired from `MediaCacheConfig.downloadProgress*`.
     */
    void setDownloadProgressCoalescing(int intervalMs, int64_t minBytes);

    /**
     * Subscription-driven per-key override of the DownloadProgress cadence
     * (design §10). `key == "*"` sets a global floor; a negative field inherits
     * the coalescing default. The JS layer computes the min across live
     * subscribers and pushes the resolved value here; `clearProgressCadence`
     * removes it so the producer relaxes back to the default.
     */
    void setProgressCadence(const std::string& cacheKey, int intervalMs, int64_t minBytes);
    void clearProgressCadence(const std::string& cacheKey);

    /**
     * The resource's full size from a response: the `Content-Range` total on a
     * 206, `Content-Length` on a 200. -1 when neither says.
     */
    static int64_t parseTotalSizeFromHeaders(
        const std::unordered_map<std::string, std::string>& headers, int statusCode);

private:

    log::Logger log_;
    struct QueueEntry {
        DownloadRequest request;
        ProgressCallback onProgress;
        CompletionCallback onComplete;
        /**
         * The key's cancel counter as it stood when this request was queued.
         * `cancel(key)` bumps the counter, so every transfer that existed at
         * that moment - queued or already streaming - is left behind it and
         * knows it was cancelled, however many of them share the key. Work
         * queued afterwards carries the new value and runs: a cancel speaks
         * about the transfers alive when it is called, not about the key
         * forever.
         */
        uint64_t cancelEpoch = 0;
        bool operator>(const QueueEntry& other) const {
            return static_cast<int>(request.priority) > static_cast<int>(other.request.priority);
        }
    };

    RangeStore& store_;
    TeeBuffer& teeBuffer_;
    std::shared_ptr<PlatformHttp> http_;
    int maxConcurrent_;
    RetryPolicy retryPolicy_;
    TransportTimeouts defaultTimeouts_;
    ConnectivityObserver* connectivity_ = nullptr;

    mutable std::mutex mutex_;
    std::condition_variable cv_;
    /** Interruptible condvar for in-progress retry backoff sleeps. Woken by
     *  stop(), cancel(), cancelAll(), so waits abort promptly. */
    std::condition_variable retryCv_;
    std::priority_queue<QueueEntry, std::vector<QueueEntry>, std::greater<QueueEntry>> queue_;
    /** Per-key cancel counter, bumped by `cancel`/`cancelAll`. A key absent
     *  from the map has never been cancelled (epoch 0). Read against a queue
     *  entry's stamp rather than consumed, so one cancel reaches every transfer
     *  sharing the key instead of only whichever worker looked first. */
    std::unordered_map<std::string, uint64_t> cancelEpoch_;
    std::unordered_map<std::string, DownloadPriority> priorityOverrides_;
    std::unordered_map<std::string, std::string> activeUrls_;
    int activeCount_ = 0;
    // Its own lock, so counting a reader never waits behind the queue's.
    mutable std::mutex readersMutex_;
    std::unordered_map<std::string, int> streamReaders_;

    struct InFlightEntry {
        int subscribers = 1;
        std::string baseKey;
        std::vector<ProgressCallback> progressCallbacks;
        std::vector<CompletionCallback> completionCallbacks;
    };
    std::unordered_map<std::string, InFlightEntry> inFlight_;

    static std::string makeInFlightCacheKey(const std::string& cacheKey,
                                       int64_t fromBytes, int64_t toBytes) {
        return cacheKey + "|" + std::to_string(fromBytes) + "|" + std::to_string(toBytes);
    }
    std::vector<std::thread> workers_;
    std::atomic<bool> running_{false};
    DataAvailableCallback dataAvailableCb_;
    TotalSizeCallback totalSizeCb_;
    DataWrittenCallback dataWrittenCb_;
    std::function<void()> retryCb_;
    RetryEventCallback retryEventCb_;
    // Optional, non-owning. Producer-side `hasListenersFor` gates per-chunk emits.
    EventEmitter* eventEmitter_ = nullptr;
    // Emit-side coalescing for DownloadProgress (see setDownloadProgressCoalescing).
    int downloadProgressIntervalMs_ = 100;
    int64_t downloadProgressMinBytes_ = 0;
    ProgressGate downloadProgressGate_;
    // Subscription-driven per-key cadence overrides (design §10).
    ProgressCadence downloadProgressCadence_;

    void workerLoop();
    void executeDownload(QueueEntry entry);
    DownloadResult executeSingleAttempt(QueueEntry& entry);
    /** Sleep up to `ms` on retryCv_ - wakes early if the engine stops or this
     *  entry is cancelled. Returns true if the wait completed normally, false
     *  if it was interrupted. */
    bool interruptibleSleep(const QueueEntry& entry, int64_t ms);
    /** Whether a cancel has landed on this entry's key since it was queued. */
    bool isEntryCancelled(const QueueEntry& entry) const;
    bool isEntryCancelledLocked(const QueueEntry& entry) const;
    /** The key's current cancel counter. Caller holds `mutex_`. */
    uint64_t cancelEpochLocked(const std::string& cacheKey) const;
    /** Forget a key's cancel counter once no work for it is left. Caller holds `mutex_`. */
    void pruneCancelEpochLocked(const std::string& cacheKey);
    void emitRetryEvent(const RetryEvent& ev);
};

}  // namespace mediacache
