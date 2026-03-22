#include <mediacache/adaptive_prefetch.h>
#include <algorithm>
#include <cmath>

namespace mediacache {

AdaptivePrefetchStrategy::AdaptivePrefetchStrategy(StreamingSession& session,
                                                     DownloadManager& downloads,
                                                     EventEmitter& events,
                                                     AdaptivePrefetchConfig config)
    : session_(session), downloads_(downloads), events_(events), config_(config) {}

void AdaptivePrefetchStrategy::startInitialPrefetch() {
    std::lock_guard<std::mutex> lock(mutex_);
    phase_ = PrefetchPhase::Initial;

    int64_t chunkEnd = config_.initialChunkSize;
    int64_t total = session_.totalSize();
    if (total > 0) {
        chunkEnd = std::min(chunkEnd, total);
    }

    session_.requestRange(0, chunkEnd);

    initialReady_ = session_.hasRange(0, chunkEnd);

    CacheEvent event{};
    event.type = EventType::DownloadStarted;
    event.key = "initial_prefetch";
    event.sizeBytes = chunkEnd;
    events_.emit(event);
}

void AdaptivePrefetchStrategy::onPlay(double currentTimeMs) {
    std::lock_guard<std::mutex> lock(mutex_);
    phase_ = PrefetchPhase::Streaming;
    playheadMs_ = currentTimeMs;
    advanceStreamingWindow();
}

void AdaptivePrefetchStrategy::onPause() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (config_.pauseOnPause) {
        phase_ = PrefetchPhase::Paused;
    }
}

void AdaptivePrefetchStrategy::onSeek(double targetTimeMs) {
    std::lock_guard<std::mutex> lock(mutex_);
    phase_ = PrefetchPhase::Seeking;
    reprioritiseForSeek(targetTimeMs);
    phase_ = PrefetchPhase::Streaming;
    playheadMs_ = targetTimeMs;
    advanceStreamingWindow();
}

void AdaptivePrefetchStrategy::onBufferFull() {
    // No-op: future implementations may throttle prefetch here
}

PrefetchPhase AdaptivePrefetchStrategy::currentPhase() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return phase_;
}

bool AdaptivePrefetchStrategy::isInitialChunkReady() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return initialReady_;
}

void AdaptivePrefetchStrategy::advanceStreamingWindow() {
    int64_t total = session_.totalSize();
    if (total <= 0) return;

    auto tracksSnapshot = session_.tracks();
    double durationMs = 0;

    if (!tracksSnapshot.empty() && tracksSnapshot[0].duration > 0 && tracksSnapshot[0].timescale > 0) {
        durationMs = static_cast<double>(tracksSnapshot[0].duration) /
                     tracksSnapshot[0].timescale * 1000.0;
    }

    double bytesPerMs = 1.0;
    if (durationMs > 0) {
        bytesPerMs = static_cast<double>(total) / durationMs;
    }

    int64_t startOffset = 0;
    if (durationMs > 0) {
        startOffset = static_cast<int64_t>((playheadMs_ / durationMs) * total);
    }

    int64_t windowBytes = static_cast<int64_t>(bytesPerMs * static_cast<double>(config_.prefetchWindowMs));
    int64_t endOffset = std::min(startOffset + windowBytes, total);

    session_.requestRange(startOffset, endOffset);
}

void AdaptivePrefetchStrategy::reprioritiseForSeek(double targetTimeMs) {
    // Request the range around the new seek target at high priority.
    // Existing lower-priority downloads remain queued but are superseded
    // by the seek-target request due to priority ordering.

    int64_t total = session_.totalSize();
    if (total <= 0) return;

    auto tracksSnapshot = session_.tracks();
    double durationMs = 0;

    if (!tracksSnapshot.empty() && tracksSnapshot[0].duration > 0 && tracksSnapshot[0].timescale > 0) {
        durationMs = static_cast<double>(tracksSnapshot[0].duration) /
                     tracksSnapshot[0].timescale * 1000.0;
    }

    int64_t targetOffset = 0;
    if (durationMs > 0) {
        targetOffset = static_cast<int64_t>((targetTimeMs / durationMs) * total);
    }

    double bytesPerMs = (durationMs > 0) ? (static_cast<double>(total) / durationMs) : 1.0;
    int64_t windowBytes = static_cast<int64_t>(bytesPerMs * static_cast<double>(config_.prefetchWindowMs));
    int64_t endOffset = std::min(targetOffset + windowBytes, total);

    session_.requestRange(targetOffset, endOffset);
}

}  // namespace mediacache
