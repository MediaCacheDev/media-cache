#include <mediacache/streaming_session.h>
#include <algorithm>
#include <cmath>

namespace mediacache {

StreamingSession::StreamingSession(const std::string& key, const std::string& url,
                                   RangeStore& store, DownloadManager& downloads,
                                   EventEmitter& events, StreamingConfig config)
    : key_(key), url_(url), store_(store), downloads_(downloads),
      events_(events), config_(config) {}

int64_t StreamingSession::totalSize() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return totalSize_;
}

bool StreamingSession::supportsRanges() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return supportsRanges_;
}

Mp4Layout StreamingSession::layout() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return layout_;
}

std::vector<Mp4TrackInfo> StreamingSession::tracks() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return tracks_;
}

bool StreamingSession::fastStart() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return layout_.moovFirst;
}

std::vector<ByteRange> StreamingSession::getBufferedRanges() const {
    std::lock_guard<std::mutex> lock(mutex_);
    RangeMap rm = store_.getRangeMap(key_);
    return rm.getAll();
}

double StreamingSession::getBufferedPercent() const {
    std::lock_guard<std::mutex> lock(mutex_);
    if (totalSize_ <= 0) return 0.0;
    RangeMap rm = store_.getRangeMap(key_);
    return rm.getPercent(totalSize_);
}

void StreamingSession::requestRange(int64_t start, int64_t end) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (aborted_) return;
    if (config_.cacheStrategy == CacheStrategy::CacheOnly) return;
    downloads_.clearCancel(key_);
    if (end > start) {
        downloads_.downloadMissing(key_, url_, start, end,
                                   DownloadPriority::Normal, nullptr, nullptr,
                                   config_.requestOptions.headers,
                                   config_.requestOptions.retry);
    } else {
        DownloadRequest req;
        req.key = key_;
        req.url = url_;
        req.rangeStart = (start > 0) ? start : -1;
        req.rangeEnd = -1;
        req.priority = DownloadPriority::High;
        req.headers = config_.requestOptions.headers;
        req.retryOverride = config_.requestOptions.retry;
        downloads_.enqueue(req);
    }
}

void StreamingSession::requestForTime(double timeMs, double prefetchMs) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (aborted_) return;
    if (config_.cacheStrategy == CacheStrategy::CacheOnly) return;

    double windowMs = (prefetchMs > 0) ? prefetchMs : static_cast<double>(config_.prefetchWindowMs);

    if (!tracks_.empty()) {
        auto kf = findNearestKeyframe(tracks_, timeMs);
        int64_t startOffset = 0;
        if (kf.has_value()) {
            startOffset = kf->byteOffset;
        } else if (totalSize_ > 0 && !tracks_.empty() && tracks_[0].duration > 0) {
            double durationMs = static_cast<double>(tracks_[0].duration) /
                                tracks_[0].timescale * 1000.0;
            startOffset = static_cast<int64_t>((timeMs / durationMs) * totalSize_);
        }

        int64_t endOffset = startOffset;
        if (totalSize_ > 0 && !tracks_.empty() && tracks_[0].duration > 0) {
            double durationMs = static_cast<double>(tracks_[0].duration) /
                                tracks_[0].timescale * 1000.0;
            double bytesPerMs = static_cast<double>(totalSize_) / durationMs;
            endOffset = startOffset + static_cast<int64_t>(bytesPerMs * windowMs);
        } else {
            endOffset = startOffset + config_.probeSize;
        }

        if (totalSize_ > 0) {
            endOffset = std::min(endOffset, totalSize_);
        }

        downloads_.downloadMissing(key_, url_, startOffset, endOffset,
                                   DownloadPriority::Normal, nullptr, nullptr,
                                   config_.requestOptions.headers,
                                   config_.requestOptions.retry);
    } else if (totalSize_ > 0) {
        // No track info available; estimate byte offset proportionally.
        // Without duration metadata we request a window scaled by file size.
        double proportion = 0.0;
        double estimatedDurationMs = static_cast<double>(totalSize_) / 128.0;
        if (estimatedDurationMs > 0) {
            proportion = timeMs / estimatedDurationMs;
            proportion = std::min(proportion, 1.0);
        }

        int64_t startOffset = static_cast<int64_t>(proportion * totalSize_);
        double bytesPerMs = static_cast<double>(totalSize_) / std::max(estimatedDurationMs, 1.0);
        int64_t endOffset = startOffset + static_cast<int64_t>(bytesPerMs * windowMs);
        endOffset = std::min(endOffset, totalSize_);

        downloads_.downloadMissing(key_, url_, startOffset, endOffset,
                                   DownloadPriority::Normal, nullptr, nullptr,
                                   config_.requestOptions.headers,
                                   config_.requestOptions.retry);
    }
}

bool StreamingSession::hasRange(int64_t start, int64_t end) const {
    std::lock_guard<std::mutex> lock(mutex_);
    RangeMap rm = store_.getRangeMap(key_);
    return rm.contains(start, end);
}

std::optional<std::vector<uint8_t>> StreamingSession::readRange(int64_t start, int64_t end) {
    return store_.readRange(key_, start, end);
}

bool StreamingSession::isComplete() const {
    std::lock_guard<std::mutex> lock(mutex_);
    if (totalSize_ <= 0) return false;
    return store_.isComplete(key_, totalSize_);
}

void StreamingSession::abort() {
    std::lock_guard<std::mutex> lock(mutex_);
    aborted_ = true;
    downloads_.cancel(key_);
}

void StreamingSession::playerIdle() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (config_.downloadMode == DownloadMode::Progressive) {
        downloads_.cancel(key_);
    }
}

DownloadMode StreamingSession::downloadMode() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return config_.downloadMode;
}

CacheStrategy StreamingSession::cacheStrategy() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return config_.cacheStrategy;
}

void StreamingSession::setTotalSize(int64_t size) {
    std::lock_guard<std::mutex> lock(mutex_);
    totalSize_ = size;
}

void StreamingSession::setSupportsRanges(bool supports) {
    std::lock_guard<std::mutex> lock(mutex_);
    supportsRanges_ = supports;
}

}  // namespace mediacache
