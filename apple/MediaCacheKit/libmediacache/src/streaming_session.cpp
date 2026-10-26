#include <mediacache/streaming_session.h>
#include <functional>
#include <cstdint>
#include <algorithm>
#include <chrono>
#include <cmath>

namespace mediacache {

namespace {
// Fires its callback once, when the last copy is destroyed. Captured (by value)
// through every async prefetch continuation so the callback runs exactly once
// when the whole chain has unwound - on success, failure, or abort alike.
struct CompletionGuard {
    std::function<void()> fn;
    explicit CompletionGuard(std::function<void()> f) : fn(std::move(f)) {}
    ~CompletionGuard() { if (fn) fn(); }
};
}  // namespace

StreamingSession::StreamingSession(const std::string& cacheKey, const std::string& url,
                                   RangeStore& store, DownloadManager& downloads,
                                   EventEmitter& events, StreamingConfig config)
    : cacheKey_(cacheKey), url_(url), store_(store), downloads_(downloads),
      events_(events), config_(config) {}

StreamingSession::~StreamingSession() {
    if (reading_) downloads_.removeStreamReader(cacheKey_);
}

void StreamingSession::startReadingLocked() {
    if (reading_) return;
    reading_ = true;
    downloads_.addStreamReader(cacheKey_);
}

bool StreamingSession::stopReadingLocked() {
    if (!reading_) return downloads_.streamReaders(cacheKey_) == 0;
    reading_ = false;
    return downloads_.removeStreamReader(cacheKey_) == 0;
}

void StreamingSession::seedTotalSize(int64_t totalSize) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (totalSize > 0 && totalSize_ <= 0) totalSize_ = totalSize;
}

void StreamingSession::announceRequest() {
    // Exchange rather than test-then-set: two threads can open a window on the
    // same session at once, and the request must be announced exactly once.
    if (announced_.exchange(true)) return;

    CacheEvent requested;
    requested.type = EventType::MediaRequested;
    requested.cacheKey = cacheKey_;
    events_.emit(requested);

    // A network-only session reads nothing from the cache, so it is a miss
    // that saved nothing, whatever the cache holds for the key.
    // RangeStore carries its own lock, so this reads coverage without holding
    // mutex_ - emitting under it would let a listener re-enter and deadlock.
    const int64_t cachedBytes = buffer_ ? 0 : store_.getRangeMap(cacheKey_).getTotalBytes();
    int64_t total;
    { std::lock_guard<std::mutex> lock(mutex_); total = totalSize_; }
    const bool complete = !buffer_ && total > 0 && store_.isComplete(cacheKey_, total);

    CacheEvent outcome;
    outcome.cacheKey = cacheKey_;
    if (complete) {
        outcome.type = EventType::CacheHit;
        outcome.sizeBytes = total;
    } else {
        outcome.type = EventType::CacheMiss;
        outcome.bytesFromCache = cachedBytes;
    }
    events_.emit(outcome);
}

void StreamingSession::downloadTracked(int64_t fromBytes, int64_t toBytes, DownloadPriority priority,
                                       std::function<void(const DownloadResult&)> then) {
    if (buffer_) {
        buffer_->fetch(fromBytes, toBytes, priority, std::move(then));
        return;
    }
    // Nothing missing means no download happens at all, and emitting a Started
    // whose Completed never came would leave activeDownloads permanently high.
    if (store_.getMissing(cacheKey_, fromBytes, toBytes).empty()) {
        if (then) {
            DownloadResult cached;
            cached.cacheKey = cacheKey_;
            cached.success = true;
            then(cached);
        }
        return;
    }

    CacheEvent started;
    started.type = EventType::DownloadStarted;
    started.cacheKey = cacheKey_;
    started.fromBytes = fromBytes;
    started.rangeLength = toBytes > fromBytes ? toBytes - fromBytes : 0;
    events_.emit(started);

    const auto startedAt = std::chrono::steady_clock::now();
    EventEmitter* events = &events_;
    std::string cacheKey = cacheKey_;
    downloads_.downloadMissing(
        cacheKey_, url_, fromBytes, toBytes, priority, nullptr,
        [events, cacheKey, startedAt, then](const DownloadResult& res) {
            CacheEvent done;
            done.cacheKey = cacheKey;
            done.type = res.success ? EventType::DownloadCompleted : EventType::DownloadFailed;
            done.sizeBytes = res.bytesDownloaded;
            // Per-request, averaged over the gaps this fill fanned out to.
            // The wall time of the whole fill is the wrong number for a latency
            // metric: it grows with how fragmented the file happened to be, and
            // with queue waiting when the gaps run behind other downloads.
            // Falls back to the span when no sub-request reported (a fill that
            // failed before issuing one), so the sample is never silently 0 -
            // which would count toward the average while contributing nothing.
            done.latencyMs = res.latencyMs > 0
                                 ? res.latencyMs
                                 : std::chrono::duration<double, std::milli>(
                                       std::chrono::steady_clock::now() - startedAt)
                                       .count();
            if (!res.success) done.reason = res.errorMessage;
            events->emit(done);
            if (then) then(res);
        },
        config_.requestOptions.headers, config_.requestOptions.retry,
        config_.requestOptions.timeouts);
}

void StreamingSession::fetchWindow(int64_t fromBytes, int64_t toBytes) {
    if (buffer_) {
        buffer_->want(fromBytes, toBytes);
    } else {
        downloadTracked(fromBytes, toBytes, DownloadPriority::Normal, nullptr);
    }
}

std::optional<std::vector<uint8_t>> StreamingSession::readHeld(int64_t fromBytes,
                                                               int64_t toBytes) const {
    return buffer_ ? buffer_->read(fromBytes, toBytes) : store_.readRange(cacheKey_, fromBytes, toBytes);
}

RangeMap StreamingSession::heldRanges() const {
    if (!buffer_) return store_.getRangeMap(cacheKey_);
    RangeMap held;
    for (const auto& range : buffer_->heldRanges()) held.add(range.fromBytes, range.toBytes);
    return held;
}

int64_t StreamingSession::totalSize() const {
    int64_t own;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        own = totalSize_;
    }
    if (own > 0) return own;
    if (buffer_) return buffer_->totalSize();
    if (!indexedSize_) return own;
    const int64_t indexed = indexedSize_();
    return indexed > 0 ? indexed : own;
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
    return heldRanges().getAll();
}

double StreamingSession::getBufferedPercent() const {
    const int64_t total = totalSize();
    if (total <= 0) return 0.0;
    return heldRanges().getPercent(total);
}

void StreamingSession::requestRange(int64_t fromBytes, int64_t toBytes) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (aborted_) return;
        startReadingLocked();
        // Once per seek or window extension - a handful per minute of playback
        // in the normal case, far more while someone scrubs, so trace.
        MC_TRACE(log_, MC_LOG_EVENT_VIDEO_WINDOW_EXTENDED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey_),
                 log::i64(MC_LOG_FIELD_FROM_BYTES, fromBytes),
                 log::i64(MC_LOG_FIELD_RANGE_LENGTH, toBytes > fromBytes ? toBytes - fromBytes : 0));
    }
    // Announced even for a CacheOnly session: an offline replay is still a
    // request, and one that the cache answers in full - it should read as a hit.
    announceRequest();
    if (!networkAllowed()) return;
    // No cancel state to clear: a request queued now is stamped with the key's
    // current cancel epoch, so a cancel that came before it cannot reach it and
    // this one's cannot be undone by the next window extension. A cancel after
    // it can, which is why a session only cancels as the key's last reader.
    if (buffer_) {
        // Open-ended or not, the buffer fetches only its window ahead of the
        // read position.
        buffer_->want(std::max<int64_t>(fromBytes, 0), toBytes);
    } else if (toBytes > fromBytes) {
        downloadTracked(fromBytes, toBytes, DownloadPriority::Normal, nullptr);
    } else {
        DownloadRequest req;
        req.cacheKey = cacheKey_;
        req.url = url_;
        req.fromBytes = (fromBytes > 0) ? fromBytes : -1;
        req.toBytes = -1;
        req.priority = DownloadPriority::High;
        req.headers = config_.requestOptions.headers;
        req.retryOverride = config_.requestOptions.retry;
        req.timeouts = config_.requestOptions.timeouts;
        downloads_.enqueue(req);
    }
}

void StreamingSession::requestForTime(double timeMs, double prefetchMs) {
    // The window is resolved under the lock, then dispatched outside it: the
    // dispatch emits, and a listener that re-entered the session would deadlock.
    int64_t wantStart = 0;
    int64_t wantEnd = 0;
    {
    std::lock_guard<std::mutex> lock(mutex_);
    if (aborted_) return;
    if (!networkAllowed()) return;
    startReadingLocked();

    // prefetchMs (explicit per-call) > config_.prefetchWindowMs (resolved by
    // makeStreamingSession to the per-session or cache-level value) > 10s floor
    // for any session constructed directly with an unresolved (0) config.
    double windowMs = (prefetchMs > 0)
        ? prefetchMs
        : (config_.prefetchWindowMs > 0 ? static_cast<double>(config_.prefetchWindowMs) : 10000.0);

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

        wantStart = startOffset;
        wantEnd = endOffset;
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

        wantStart = startOffset;
        wantEnd = endOffset;
    }
    }
    announceRequest();
    if (wantEnd > wantStart) fetchWindow(wantStart, wantEnd);
}

void StreamingSession::startPrefetch(int64_t prefetchBytes, int64_t prefetchSeconds,
                                     std::function<void()> onComplete) {
    // The guard fires `onComplete` once when it (and every async continuation
    // that captured it) is destroyed. Held across the whole function so the
    // synchronous bytes / no-op paths also fire it on return.
    std::shared_ptr<void> guard =
        onComplete ? std::make_shared<CompletionGuard>(std::move(onComplete)) : nullptr;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (aborted_) return;
        // CacheOnly = offline; never reach out to warm.
        if (!networkAllowed()) return;
        if (prefetchBytes > 0 || prefetchSeconds > 0) startReadingLocked();
    }
    // Explicit bytes win over seconds (mirrors the web `prefetchHead()` +
    // `VideoPrefetchDefaults` precedence). Bytes need no metadata, so warm now.
    if (prefetchBytes > 0) {
        requestRange(0, prefetchBytes);
        return;
    }
    if (prefetchSeconds <= 0) return;

    // Seconds path: the core has no duration/moov yet, so probe the head, parse
    // moov (fetching the trailing region for non-faststart files), then warm the
    // N-second window via requestForTime - the same probe→prefetch sequence the
    // web `cache.stream()` runs (just async, since createStreamingSession is sync).
    const int64_t probeEnd = std::max<int64_t>(config_.probeSize, 64 * 1024);
    std::weak_ptr<StreamingSession> weak = weak_from_this();
    announceRequest();
    downloadTracked(
        0, probeEnd, DownloadPriority::High,
        [weak, prefetchSeconds, guard](const DownloadResult& res) {
            auto self = weak.lock();
            if (!self) return;
            if (!res.success) {
                // The session stays alive and playable - it simply never warms
                // anything, so the first seconds of playback buffer as if no
                // cache were configured at all.
                MC_WARN(self->log_, MC_LOG_EVENT_VIDEO_PREFETCH_FAILED,
                        log::reason("head-probe-failed"),
                        log::str(MC_LOG_FIELD_ERROR, res.errorMessage));
                return;
            }
            self->onHeadProbed(prefetchSeconds, res.totalSize, guard);
        });
}

void StreamingSession::onHeadProbed(int64_t prefetchSeconds, int64_t totalSize,
                                    std::shared_ptr<void> keepAlive) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (aborted_) return;
        if (totalSize > 0) totalSize_ = totalSize;
    }
    const int64_t probeEnd = std::max<int64_t>(config_.probeSize, 64 * 1024);
    auto head = readHeld(0, probeEnd);
    if (!head || head->size() < 8) {
        MC_WARN(log_, MC_LOG_EVENT_VIDEO_MOOV_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey_),
                log::reason("head-unreadable"));
        return;
    }

    Mp4Layout layout = detectLayout(head->data(), head->size());

    if (layout.moov.has_value()) {
        const int64_t mOff = layout.moov->offset;
        const int64_t mSize = layout.moov->size;
        if (mSize > 0 && mOff + mSize <= static_cast<int64_t>(head->size())) {
            // Faststart with a small moov: it's already in the head buffer.
            applyTracksAndWarm(prefetchSeconds,
                               parseMoov(head->data() + mOff, static_cast<size_t>(mSize)));
        } else if (mSize > 0) {
            // moov location known but past the head - fetch it precisely.
            fetchMoovRange(prefetchSeconds, mOff, mSize, std::move(keepAlive));
        }
        return;
    }

    // No moov in the head → likely non-faststart (moov trails mdat). Fetch the
    // region after mdat (which holds moov + minor trailing boxes) and locate it.
    int64_t total;
    { std::lock_guard<std::mutex> lock(mutex_); total = totalSize_; }
    if (layout.mdat.has_value() && total > 0) {
        const int64_t mdatEnd = layout.mdat->offset + layout.mdat->size;
        if (mdatEnd > 0 && mdatEnd < total) {
            fetchMoovRange(prefetchSeconds, mdatEnd, total - mdatEnd, std::move(keepAlive));
        }
    }
}

void StreamingSession::fetchMoovRange(int64_t prefetchSeconds, int64_t fromBytes, int64_t len,
                                      std::shared_ptr<void> keepAlive) {
    if (len <= 0) return;
    std::weak_ptr<StreamingSession> weak = weak_from_this();
    downloadTracked(
        fromBytes, fromBytes + len, DownloadPriority::High,
        [weak, prefetchSeconds, fromBytes, len, keepAlive](const DownloadResult& res) {
            auto self = weak.lock();
            if (!self || !res.success) return;
            auto buf = self->readHeld(fromBytes, fromBytes + len);
            if (!buf || buf->size() < 8) return;
            // The fetched range starts on a box boundary, so detectLayout finds
            // moov within it (offset relative to the buffer).
            Mp4Layout layout = detectLayout(buf->data(), buf->size());
            if (!layout.moov.has_value()) {
                // Without a moov there is no duration, so seconds-based warming
                // and seek-by-time quietly stop working for this file.
                MC_WARN(self->log_, MC_LOG_EVENT_VIDEO_MOOV_FAILED,
                        log::str(MC_LOG_FIELD_CACHE_KEY, self->cacheKey_),
                        log::reason("no-moov-in-tail"));
                return;
            }
            const int64_t mOff = layout.moov->offset;
            const int64_t mSize = layout.moov->size;
            if (mSize <= 0 || mOff + mSize > static_cast<int64_t>(buf->size())) {
                MC_WARN(self->log_, MC_LOG_EVENT_VIDEO_MOOV_FAILED,
                        log::str(MC_LOG_FIELD_CACHE_KEY, self->cacheKey_),
                        log::i64(MC_LOG_FIELD_BYTES, mSize), log::reason("moov-truncated"));
                return;
            }
            self->applyTracksAndWarm(
                prefetchSeconds,
                parseMoov(buf->data() + mOff, static_cast<size_t>(mSize)));
        });
}

void StreamingSession::applyTracksAndWarm(int64_t prefetchSeconds,
                                          std::vector<Mp4TrackInfo> tracks) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (aborted_) return;
        if (!tracks.empty()) {
            tracks_ = std::move(tracks);
            probed_ = true;
        }
    }
    if (probed_) {
        MC_DEBUG(log_, MC_LOG_EVENT_VIDEO_MOOV_RESOLVED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey_),
                 log::i64(MC_LOG_FIELD_TOTAL_BYTES, totalSize_));
    } else {
        MC_WARN(log_, MC_LOG_EVENT_VIDEO_MOOV_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey_),
                log::reason("no-tracks-parsed"));
    }
    // Keyframe-aware warm of the first N seconds, reusing the seek path.
    requestForTime(0, static_cast<double>(prefetchSeconds) * 1000.0);
}

bool StreamingSession::hasRange(int64_t fromBytes, int64_t toBytes) const {
    if (buffer_) return buffer_->contains(fromBytes, toBytes);
    std::lock_guard<std::mutex> lock(mutex_);
    RangeMap rm = store_.getRangeMap(cacheKey_);
    return rm.contains(fromBytes, toBytes);
}

std::optional<std::vector<uint8_t>> StreamingSession::readRange(int64_t fromBytes, int64_t toBytes) {
    return readHeld(fromBytes, toBytes);
}

bool StreamingSession::isComplete() const {
    const int64_t total = totalSize();
    if (total <= 0) return false;
    if (buffer_) return buffer_->contains(0, total);
    return store_.isComplete(cacheKey_, total);
}

void StreamingSession::abort() {
    std::lock_guard<std::mutex> lock(mutex_);
    aborted_ = true;
    if (stopReadingLocked()) downloads_.cancel(cacheKey_);
    MC_DEBUG(log_, MC_LOG_EVENT_VIDEO_SESSION_CLOSED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey_),
             log::reason("aborted"));
}

void StreamingSession::playerIdle() {
    std::lock_guard<std::mutex> lock(mutex_);
    // A network-only session keeps nothing it fetches, so there is no
    // background download to finish in full mode: it idles like progressive.
    if (buffer_) buffer_->pause();
    const bool lastReader = stopReadingLocked();
    if (lastReader && (buffer_ || config_.downloadMode == DownloadMode::Progressive)) {
        downloads_.cancel(cacheKey_);
    }
}

DownloadMode StreamingSession::downloadMode() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return config_.downloadMode;
}

std::string StreamingSession::cacheStrategy() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return config_.cacheStrategy;
}

bool StreamingSession::networkAllowed() const {
    return streamingFlags(config_.streaming.value_or(builtInStreamingBehaviour(config_.cacheStrategy)))
        .network;
}

void StreamingSession::setTotalSize(int64_t size) {
    if (buffer_) buffer_->setTotalSize(size);
    std::lock_guard<std::mutex> lock(mutex_);
    totalSize_ = size;
}

void StreamingSession::setSupportsRanges(bool supports) {
    std::lock_guard<std::mutex> lock(mutex_);
    supportsRanges_ = supports;
}

}  // namespace mediacache
