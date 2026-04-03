#pragma once
#include "range_store.h"
#include "download_manager.h"
#include "mp4_parser.h"
#include "event_emitter.h"
#include "strategy_engine.h"
#include <string>
#include <optional>
#include <mutex>

namespace mediacache {

enum class PrefetchStrategy {
    Progressive = 0,
    Full = 1
};

struct StreamingConfig {
    int64_t probeSize = 32768;          // 32KB
    int64_t prefetchWindowMs = 10000;   // 10 seconds
    bool warnOnSlowStart = false;
    PrefetchStrategy prefetchStrategy = PrefetchStrategy::Progressive;
    /// Cache strategy for this streaming session. CacheOnly skips network fetches (offline mode).
    CacheStrategy cacheStrategy = CacheStrategy::CacheFirst;
};

class StreamingSession {
public:
    StreamingSession(const std::string& key, const std::string& url,
                     RangeStore& store, DownloadManager& downloads,
                     EventEmitter& events, StreamingConfig config = {});

    int64_t totalSize() const;
    bool supportsRanges() const;
    Mp4Layout layout() const;
    std::vector<Mp4TrackInfo> tracks() const;
    bool fastStart() const;

    std::vector<ByteRange> getBufferedRanges() const;
    double getBufferedPercent() const;
    void requestForTime(double timeMs, double prefetchMs = 0);
    void requestRange(int64_t start, int64_t end);
    bool hasRange(int64_t start, int64_t end) const;
    std::optional<std::vector<uint8_t>> readRange(int64_t start, int64_t end);
    bool isComplete() const;
    void abort();

    /// Signal from the platform player that it has enough buffered data.
    /// In progressive mode this cancels active downloads to save bandwidth.
    /// In full mode this is a no-op so the background download continues.
    void playerIdle();

    PrefetchStrategy prefetchStrategy() const;
    CacheStrategy cacheStrategy() const;

    void setTotalSize(int64_t size);
    void setSupportsRanges(bool supports);

private:
    std::string key_;
    std::string url_;
    RangeStore& store_;
    DownloadManager& downloads_;
    EventEmitter& events_;
    StreamingConfig config_;
    mutable std::mutex mutex_;

    int64_t totalSize_ = -1;
    bool supportsRanges_ = false;
    Mp4Layout layout_;
    std::vector<Mp4TrackInfo> tracks_;
    bool probed_ = false;
    bool aborted_ = false;
};

}  // namespace mediacache
