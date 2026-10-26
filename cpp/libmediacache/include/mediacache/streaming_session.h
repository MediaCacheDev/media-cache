#pragma once
#include "range_store.h"
#include <cstdint>
#include "logging.h"
#include "download_manager.h"
#include "mp4_parser.h"
#include "event_emitter.h"
#include "session_buffer.h"
#include "strategy_engine.h"
#include <string>
#include <optional>
#include <atomic>
#include <mutex>
#include <memory>
#include <functional>

namespace mediacache {

enum class DownloadMode {
    Progressive = 0,
    Full = 1
};

struct StreamingConfig {
    int64_t probeSize = 32768;          // 32KB
    // Sliding fetch-ahead window. 0 = unset → makeStreamingSession() inherits
    // the cache-level VideoPrefetchDefaults.bufferAheadMs (which itself
    // defaults to 10000ms). A positive value is an explicit per-session override.
    int64_t prefetchWindowMs = 0;
    DownloadMode downloadMode = DownloadMode::Progressive;
    /// Strategy type for this streaming session. Empty = the cache-level strategy.
    std::string cacheStrategy;
    /**
     * What the strategy does to range fetches - a cache-only behaviour skips
     * the network (offline mode). `makeStreamingSession` resolves it through
     * the cache's strategies; unset, it is the built-in behaviour for
     * `cacheStrategy` (cache-first for a custom type).
     */
    std::optional<StreamingBehaviour> streaming;
    /**
     * Full per-request option bundle applied to the stream's cache entry and
     * threaded into its range fetches - mirroring `cache.get()`'s `GetOptions`
     * so a streamed video is a first-class entry. From it we apply:
     *   - entry policy: `ttl`→`expiresAt`, `tags`, `pinned`, `priority`,
     *     `credentials`, `requestHeaders`, `retry` (via
     *     `applyRequestDefaultsToEntry`);
     *   - fetch threading: `headers` + `retry` on every range request.
     * `strategy` is taken from `cacheStrategy` above (not from here); the rest
     * comes from this bundle. Default-constructed = no extra options (legacy
     * behaviour, no entry policy beyond key/url).
     */
    GetOptions requestOptions;
    /**
     * Per-session override of what unit eviction reclaims. `std::nullopt`
     * (default) inherits `MediaCacheConfig::videoEvictionMode`. Same name, same
     * values, same meaning as the cache-level field - item wins over cache.
     */
    std::optional<VideoShape> videoEvictionMode;
    /**
     * Per-session override of how the bytes are laid out. `std::nullopt`
     * (default) inherits `MediaCacheConfig::videoStorageMode`. Must be decided
     * before the first range write - there is no migration of existing bytes.
     */
    std::optional<VideoShape> videoStorageMode;
    /**
     * Per-session chunk unit in bytes. `0` (default) inherits
     * `MediaCacheConfig::chunkSizeBytes`. Like the storage shape, frozen for
     * the key once its first bytes land.
     */
    int64_t chunkSizeBytes = 0;
    /**
     * Per-session initial head-prefetch, mirroring web `cache.stream()`'s
     * `prefetchHead()`: warmed automatically at session creation. `0` = unset →
     * fall back to the cache-level `VideoPrefetchDefaults`. Explicit bytes win
     * over seconds. Bytes warm immediately; seconds trigger a probe→parse-moov→
     * resolve→warm continuation (the core has no duration metadata up front).
     */
    int64_t prefetchBytes = 0;
    int64_t prefetchSeconds = 0;
};

class StreamingSession : public std::enable_shared_from_this<StreamingSession> {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) { log_ = std::move(log); }
    StreamingSession(const std::string& cacheKey, const std::string& url,
                     RangeStore& store, DownloadManager& downloads,
                     EventEmitter& events, StreamingConfig config = {});
    ~StreamingSession();

    /**
     * Stream through `buffer` instead of the cache - a network-only session,
     * which reads and writes nothing in it. Set before the session is used.
     */
    void useBuffer(std::shared_ptr<SessionBuffer> buffer) { buffer_ = std::move(buffer); }
    /** The buffer a network-only session streams through; null for any other. */
    std::shared_ptr<SessionBuffer> buffer() const { return buffer_; }
    const std::string& cacheKey() const { return cacheKey_; }

    int64_t totalSize() const;
    bool supportsRanges() const;
    Mp4Layout layout() const;
    std::vector<Mp4TrackInfo> tracks() const;
    bool fastStart() const;

    std::vector<ByteRange> getBufferedRanges() const;
    double getBufferedPercent() const;
    void requestForTime(double timeMs, double prefetchMs = 0);
    void requestRange(int64_t fromBytes, int64_t toBytes);

    /**
     * Auto-warm the head at session creation, mirroring web `cache.stream()`.
     * `prefetchBytes` warms `[0, prefetchBytes)` immediately; otherwise
     * `prefetchSeconds` kicks an async probe→parse-moov→resolve→warm
     * continuation. Both `0` (or CacheOnly strategy / aborted) = no-op.
     * Safe to call once, right after construction (uses shared_from_this).
     *
     * `onComplete`, if set, fires exactly once when the warm has finished
     * *enqueuing* its downloads (synchronously for the bytes path; after the
     * async probe/parse chain unwinds for the seconds path - including failure
     * / abort paths, via a shared completion guard). Used by the detached
     * `MediaCache::prefetchStream` to release the otherwise-unreferenced session
     * once its head-warm is in flight (the DownloadManager owns the actual
     * byte transfers independently of the session).
     */
    void startPrefetch(int64_t prefetchBytes, int64_t prefetchSeconds,
                       std::function<void()> onComplete = nullptr);
    bool hasRange(int64_t fromBytes, int64_t toBytes) const;
    std::optional<std::vector<uint8_t>> readRange(int64_t fromBytes, int64_t toBytes);
    bool isComplete() const;
    void abort();

    /// Signal from the platform player that it has enough buffered data.
    /// In progressive mode this cancels active downloads to save bandwidth,
    /// unless another session is still reading the file.
    /// In full mode this is a no-op so the background download continues.
    void playerIdle();

    DownloadMode downloadMode() const;
    std::string cacheStrategy() const;

    void setTotalSize(int64_t size);
    void setSupportsRanges(bool supports);

private:

    log::Logger log_;
    // Seconds-prefetch continuation steps (run on download-worker threads).
    // `keepAlive` is an opaque completion guard captured through every async
    // hop so it (and any detached-session strong ref it releases) survives
    // until the chain ends; null on the interactive `createStreamingSession`
    // path. See `startPrefetch`.
    void onHeadProbed(int64_t prefetchSeconds, int64_t totalSize,
                      std::shared_ptr<void> keepAlive);
    void fetchMoovRange(int64_t prefetchSeconds, int64_t fromBytes, int64_t len,
                        std::shared_ptr<void> keepAlive);
    void applyTracksAndWarm(int64_t prefetchSeconds, std::vector<Mp4TrackInfo> tracks);

    /**
     * The once-per-session half of the cache-level accounting: one
     * `MediaRequested` and exactly one `CacheHit` or `CacheMiss`, so
     * `totalRequests` and `hitRate` keep meaning "of N media items, how many
     * came from cache" rather than being swamped by one video's ranges.
     * Per-range downloads are counted separately, by `downloadTracked`.
     *
     * Partial coverage is a **miss** - the session still has to reach the
     * network - carrying `bytesFromCache` so the bytes already on disk are
     * still credited to `totalBytesServedFromCache`.
     *
     * Must be called *without* `mutex_` held: it emits, and a listener that
     * re-entered the session would deadlock.
     */
    void announceRequest();

public:
    /**
     * Adopt a resource size already known from the cache index, so a warm
     * session starts out knowing how big the file is instead of rediscovering
     * it. Only takes effect before the session probes.
     */
    void seedTotalSize(int64_t totalSize);
    /**
     * Where a session with no buffer of its own learns a size it did not find
     * itself - one another session or a whole-file get recorded in the index
     * after this session opened. Asked while the session's own size is unknown.
     */
    void setIndexedSize(std::function<int64_t()> lookup) { indexedSize_ = std::move(lookup); }

private:

    /**
     * `downloads_.downloadMissing` plus the cache-level download lifecycle, so
     * streamed bytes reach `totalBytesDownloaded` and the queue view instead of
     * only ever showing up as progress. Emits nothing when the window is
     * already cached, which keeps `activeDownloads` balanced (the collector
     * pairs Started with exactly one Completed or Failed).
     */
    void downloadTracked(int64_t fromBytes, int64_t toBytes, DownloadPriority priority,
                         std::function<void(const DownloadResult&)> then);
    /** Fetch a window for playback: through the buffer's sliding window when set. */
    void fetchWindow(int64_t fromBytes, int64_t toBytes);
    /** The session's bytes: from the buffer when set, else the store. */
    std::optional<std::vector<uint8_t>> readHeld(int64_t fromBytes, int64_t toBytes) const;
    RangeMap heldRanges() const;

    std::string cacheKey_;
    std::string url_;
    RangeStore& store_;
    DownloadManager& downloads_;
    EventEmitter& events_;
    StreamingConfig config_;
    std::shared_ptr<SessionBuffer> buffer_;
    std::function<int64_t()> indexedSize_;
    mutable std::mutex mutex_;

    int64_t totalSize_ = -1;
    bool supportsRanges_ = false;
    Mp4Layout layout_;
    std::vector<Mp4TrackInfo> tracks_;
    bool probed_ = false;
    bool aborted_ = false;
    std::atomic<bool> announced_{false};

    /** Counted among the key's readers in the download manager: from its first window request until idle. */
    bool reading_ = false;
    /** Caller holds `mutex_`. */
    void startReadingLocked();
    /** Stops counting as a reader; true when no other session reads the key. Caller holds `mutex_`. */
    bool stopReadingLocked();

    /** False for a cache-only behaviour. Caller holds `mutex_`. */
    bool networkAllowed() const;
};

}  // namespace mediacache
