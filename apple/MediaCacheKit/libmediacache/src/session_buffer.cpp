#include <mediacache/session_buffer.h>
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <limits>

namespace mediacache {

namespace {
constexpr int64_t kBlockBytes = 256 * 1024;
constexpr size_t kMaxPiecesInFlight = 4;
}  // namespace

/**
 * Hands a download's bytes to the buffer. Holds it weakly, so a piece still on
 * the wire after the last session let go writes nowhere rather than keeping
 * the buffer alive.
 */
class SessionBuffer::Sink : public DownloadSink {
public:
    explicit Sink(std::weak_ptr<SessionBuffer> buffer) : buffer_(std::move(buffer)) {}
    void onTotalSize(int64_t totalSize) override {
        if (auto buffer = buffer_.lock()) buffer->setTotalSize(totalSize);
    }
    void write(int64_t offset, const uint8_t* data, size_t length) override {
        if (auto buffer = buffer_.lock()) buffer->write(offset, data, length);
    }

private:
    std::weak_ptr<SessionBuffer> buffer_;
};

SessionBuffer::SessionBuffer(std::string cacheKey, Source source, int64_t capacityBytes,
                             DownloadManager& downloads, EventEmitter& events)
    : cacheKey_(std::move(cacheKey)),
      source_(std::move(source)),
      capacityBytes_(std::max(capacityBytes, 4 * kBlockBytes)),
      downloads_(downloads),
      events_(events) {}

int64_t SessionBuffer::pieceBytes() const {
    return std::clamp(windowBytes() / 4, kBlockBytes, kPieceBytes);
}

// ── Player side ────────────────────────────────────────────────────────────

int SessionBuffer::read(int64_t fromBytes, int64_t toBytes, uint8_t* dest,
                        size_t destSize) const {
    if (!dest || fromBytes >= toBytes) return -1;
    const auto length = static_cast<size_t>(toBytes - fromBytes);
    if (length > destSize) return -1;
    std::lock_guard<std::mutex> lock(mutex_);
    if (!held_.contains(fromBytes, toBytes)) return -1;
    for (int64_t pos = fromBytes; pos < toBytes;) {
        const int64_t index = pos / kBlockBytes;
        const int64_t blockStart = index * kBlockBytes;
        const int64_t n = std::min(toBytes, blockStart + kBlockBytes) - pos;
        std::memcpy(dest + (pos - fromBytes), blocks_.at(index).data() + (pos - blockStart),
                    static_cast<size_t>(n));
        pos += n;
    }
    return static_cast<int>(length);
}

std::optional<std::vector<uint8_t>> SessionBuffer::read(int64_t fromBytes,
                                                        int64_t toBytes) const {
    if (fromBytes >= toBytes) return std::nullopt;
    std::vector<uint8_t> out(static_cast<size_t>(toBytes - fromBytes));
    if (read(fromBytes, toBytes, out.data(), out.size()) < 0) return std::nullopt;
    return out;
}

bool SessionBuffer::contains(int64_t fromBytes, int64_t toBytes) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return held_.contains(fromBytes, toBytes);
}

void SessionBuffer::noteRead(int64_t offset) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        cursor_ = offset;
    }
    pump();
}

// ── Session side ───────────────────────────────────────────────────────────

void SessionBuffer::want(int64_t fromBytes, int64_t toBytes) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        const int64_t to = toBytes > fromBytes ? toBytes : std::numeric_limits<int64_t>::max();
        // A player extends its window from where the last one ended, which is
        // ahead of where it reads - by up to its own window, which may be
        // larger than ours. Anything else ahead of our window is a seek.
        const bool withinWindow = fromBytes <= cursor_ + windowBytes() + pieceBytes();
        const bool continuesWanted = std::abs(fromBytes - wantedTo_) <= pieceBytes();
        const bool extendsWindow =
            wanted_ && fromBytes >= cursor_ && (withinWindow || continuesWanted);
        if (extendsWindow) {
            wantedTo_ = std::max(wantedTo_, to);
        } else {
            cursor_ = std::max<int64_t>(fromBytes, 0);
            wantedTo_ = to;
        }
        wanted_ = true;
        paused_ = false;
    }
    pump();
}

void SessionBuffer::fetch(int64_t fromBytes, int64_t toBytes, DownloadPriority priority,
                          std::function<void(const DownloadResult&)> then) {
    std::vector<ByteRange> missing;
    int64_t total;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        missing = held_.getMissing(fromBytes, toBytes);
        total = totalSize_;
    }
    if (missing.empty()) {
        if (then) {
            DownloadResult held;
            held.cacheKey = cacheKey_;
            held.success = true;
            held.totalSize = total;
            then(held);
        }
        return;
    }

    struct Outcome {
        std::mutex mutex;
        size_t remaining;
        DownloadResult result;
    };
    auto outcome = std::make_shared<Outcome>();
    outcome->remaining = missing.size();
    outcome->result.cacheKey = cacheKey_;
    outcome->result.success = true;
    for (const auto& gap : missing) {
        enqueue({gap.fromBytes, gap.toBytes}, priority, /*windowPiece*/ false,
                [outcome, then](const DownloadResult& res) {
                    DownloadResult done;
                    {
                        std::lock_guard<std::mutex> lock(outcome->mutex);
                        auto& r = outcome->result;
                        r.bytesDownloaded += res.bytesDownloaded;
                        if (res.totalSize > 0) r.totalSize = res.totalSize;
                        if (!res.success) {
                            r.success = false;
                            r.httpStatus = res.httpStatus;
                            r.errorMessage = res.errorMessage;
                        }
                        if (--outcome->remaining > 0) return;
                        done = r;
                    }
                    if (then) then(done);
                });
    }
}

void SessionBuffer::pause() {
    std::lock_guard<std::mutex> lock(mutex_);
    paused_ = true;
}

int64_t SessionBuffer::totalSize() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return totalSize_;
}

void SessionBuffer::setTotalSize(int64_t totalSize) {
    if (totalSize <= 0) return;
    std::lock_guard<std::mutex> lock(mutex_);
    totalSize_ = totalSize;
}

std::vector<ByteRange> SessionBuffer::heldRanges() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return held_.getAll();
}

int64_t SessionBuffer::heldBytes() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return static_cast<int64_t>(blocks_.size()) * kBlockBytes;
}

// ── Filling ────────────────────────────────────────────────────────────────

void SessionBuffer::write(int64_t offset, const uint8_t* data, size_t length) {
    const int64_t end = offset + static_cast<int64_t>(length);
    std::lock_guard<std::mutex> lock(mutex_);
    for (int64_t pos = offset; pos < end;) {
        const int64_t index = pos / kBlockBytes;
        const int64_t blockStart = index * kBlockBytes;
        auto& block = blocks_[index];
        if (block.empty()) block.resize(static_cast<size_t>(kBlockBytes));
        const int64_t n = std::min(end, blockStart + kBlockBytes) - pos;
        std::memcpy(block.data() + (pos - blockStart), data + (pos - offset),
                    static_cast<size_t>(n));
        pos += n;
    }
    held_.add(offset, end);
    evictLocked();
}

void SessionBuffer::evictLocked() {
    // Whatever lies furthest behind the read position goes first: a player
    // rarely seeks back, and fetching that again is the cheaper mistake. Only
    // then whatever lies furthest ahead, which the window will fetch again.
    const int64_t cursorBlock = cursor_ / kBlockBytes;
    while (static_cast<int64_t>(blocks_.size()) * kBlockBytes > capacityBytes_ &&
           blocks_.size() > 1) {
        auto victim = blocks_.begin()->first < cursorBlock ? blocks_.begin()
                                                           : std::prev(blocks_.end());
        const int64_t from = victim->first * kBlockBytes;
        held_.remove(from, from + kBlockBytes);
        blocks_.erase(victim);
    }
}

std::vector<SessionBuffer::Piece> SessionBuffer::claimWindowLocked() {
    std::vector<Piece> claimed;
    if (!wanted_ || paused_) return claimed;
    int64_t limit = std::min(wantedTo_, cursor_ + windowBytes());
    if (totalSize_ > 0) limit = std::min(limit, totalSize_);
    // Until a response has said where the file ends, one piece at a time:
    // pieces sent past the end would only fail.
    const size_t maxInFlight = totalSize_ > 0 ? kMaxPiecesInFlight : 1;

    RangeMap covered = held_;
    for (const auto& piece : inFlight_) covered.add(piece.fromBytes, piece.toBytes);
    for (const auto& gap : covered.getMissing(cursor_, limit)) {
        for (int64_t from = gap.fromBytes;
             from < gap.toBytes && inFlight_.size() < maxInFlight;) {
            const Piece piece{from, std::min(gap.toBytes, from + pieceBytes())};
            inFlight_.push_back(piece);
            claimed.push_back(piece);
            from = piece.toBytes;
        }
    }
    return claimed;
}

void SessionBuffer::releasePiece(const Piece& piece) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = std::find_if(inFlight_.begin(), inFlight_.end(), [&](const Piece& p) {
        return p.fromBytes == piece.fromBytes && p.toBytes == piece.toBytes;
    });
    if (it != inFlight_.end()) inFlight_.erase(it);
}

void SessionBuffer::pump() {
    std::vector<Piece> pieces;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        pieces = claimWindowLocked();
    }
    for (const auto& piece : pieces) {
        enqueue(piece, DownloadPriority::Normal, /*windowPiece*/ true, nullptr);
    }
}

void SessionBuffer::enqueue(const Piece& piece, DownloadPriority priority, bool windowPiece,
                            std::function<void(const DownloadResult&)> then) {
    CacheEvent started;
    started.type = EventType::DownloadStarted;
    started.cacheKey = cacheKey_;
    started.fromBytes = piece.fromBytes;
    started.rangeLength = piece.toBytes - piece.fromBytes;
    events_.emit(started);

    DownloadRequest req;
    req.cacheKey = cacheKey_;
    req.url = source_.url;
    req.fromBytes = piece.fromBytes;
    req.toBytes = piece.toBytes;
    req.priority = priority;
    req.headers = source_.headers;
    req.retryOverride = source_.retry;
    req.timeouts = source_.timeouts;
    req.sink = std::make_shared<Sink>(weak_from_this());

    std::weak_ptr<SessionBuffer> weak = weak_from_this();
    EventEmitter* events = &events_;
    std::string cacheKey = cacheKey_;
    downloads_.enqueue(
        req, nullptr,
        [weak, events, cacheKey, piece, windowPiece, then](const DownloadResult& res) {
            CacheEvent done;
            done.cacheKey = cacheKey;
            done.type = res.success ? EventType::DownloadCompleted : EventType::DownloadFailed;
            done.sizeBytes = res.bytesDownloaded;
            done.latencyMs = res.latencyMs;
            if (!res.success) done.reason = res.errorMessage;
            events->emit(done);
            if (auto self = weak.lock()) {
                if (windowPiece) self->releasePiece(piece);
                // A failure is not retried here: the download manager already
                // did, and the player's next read or window asks again.
                if (res.success) self->pump();
            }
            if (then) then(res);
        });
}

// ── Registry ───────────────────────────────────────────────────────────────

std::shared_ptr<SessionBuffer> SessionBuffers::find(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = buffers_.find(cacheKey);
    if (it == buffers_.end()) return nullptr;
    auto buffer = it->second.lock();
    if (!buffer) buffers_.erase(it);
    return buffer;
}

std::shared_ptr<SessionBuffer> SessionBuffers::acquire(
    const std::string& cacheKey, const std::function<std::shared_ptr<SessionBuffer>()>& make) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (auto live = buffers_[cacheKey].lock()) return live;
    auto buffer = make();
    buffers_[cacheKey] = buffer;
    return buffer;
}

}  // namespace mediacache
