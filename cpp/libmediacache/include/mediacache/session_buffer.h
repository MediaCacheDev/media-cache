#pragma once
#include "download_manager.h"
#include "event_emitter.h"
#include "logging.h"
#include "range_map.h"
#include "retry_policy.h"
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

namespace mediacache {

/**
 * The bytes of a network-only video, held in memory instead of the cache.
 *
 * A network-only streaming session must write nothing, but the players read by
 * key through `BlockingReader`, not through the session. So the session's bytes
 * live here, registered under the key in `SessionBuffers`, and the reader takes
 * a key that has a buffer to mean "read this, never the store".
 *
 * Bounded: it fetches a window ahead of the player's read position, in pieces,
 * and drops what lies furthest behind it to stay under `capacityBytes`. Every
 * network-only session on a key shares one buffer, since a player opens a new
 * session per seek, and the bytes it already fetched should survive that.
 */
class SessionBuffer : public std::enable_shared_from_this<SessionBuffer> {
public:
    /** How to reach the origin, fixed by the first session on the key. */
    struct Source {
        std::string url;
        std::unordered_map<std::string, std::string> headers;
        std::optional<RetryPolicy> retry;
        TransportTimeouts timeouts;
    };

    SessionBuffer(std::string cacheKey, Source source, int64_t capacityBytes,
                  DownloadManager& downloads, EventEmitter& events);

    void setLog(log::Logger log) { log_ = std::move(log); }

    // ── Player side ────────────────────────────────────────────────────────
    /** Copies `[fromBytes, toBytes)` into `dest`. -1 unless all of it is held. */
    int read(int64_t fromBytes, int64_t toBytes, uint8_t* dest, size_t destSize) const;
    std::optional<std::vector<uint8_t>> read(int64_t fromBytes, int64_t toBytes) const;
    bool contains(int64_t fromBytes, int64_t toBytes) const;
    /** The player is reading at `offset`: slide the fetch window there. */
    void noteRead(int64_t offset);

    // ── Session side ───────────────────────────────────────────────────────
    /**
     * The player wants `[fromBytes, toBytes)` (`toBytes <= 0`: to the end).
     * Fetched as the read position reaches it, never more than the window
     * ahead. A start outside the current window is a seek.
     */
    void want(int64_t fromBytes, int64_t toBytes);
    /**
     * Fetch `[fromBytes, toBytes)` now, whatever the read position - the probe
     * and moov reads that locate a window before anything plays. `then` runs
     * once every missing piece has finished.
     */
    void fetch(int64_t fromBytes, int64_t toBytes, DownloadPriority priority,
               std::function<void(const DownloadResult&)> then);
    /** Stop fetching until the next `want` - the player has enough buffered. */
    void pause();

    int64_t totalSize() const;
    void setTotalSize(int64_t totalSize);
    std::vector<ByteRange> heldRanges() const;
    /** Bytes of memory the buffer holds, for tests and diagnostics. */
    int64_t heldBytes() const;

    /** Largest piece one request fetches. */
    static constexpr int64_t kPieceBytes = 1024 * 1024;

private:
    class Sink;
    friend class Sink;

    struct Piece {
        int64_t fromBytes;
        int64_t toBytes;
    };

    void write(int64_t offset, const uint8_t* data, size_t length);
    /** Pieces to request for the window, claimed as in flight. Caller holds `mutex_`. */
    std::vector<Piece> claimWindowLocked();
    /** `windowPiece`: claimed by `claimWindowLocked`, released when it ends. */
    void enqueue(const Piece& piece, DownloadPriority priority, bool windowPiece,
                 std::function<void(const DownloadResult&)> then);
    void releasePiece(const Piece& piece);
    void pump();
    void evictLocked();
    int64_t windowBytes() const { return capacityBytes_ / 2; }
    int64_t pieceBytes() const;

    const std::string cacheKey_;
    const Source source_;
    const int64_t capacityBytes_;
    DownloadManager& downloads_;
    EventEmitter& events_;
    log::Logger log_;

    mutable std::mutex mutex_;
    /** Fixed-size blocks by index. */
    std::map<int64_t, std::vector<uint8_t>> blocks_;
    RangeMap held_;
    std::vector<Piece> inFlight_;
    int64_t cursor_ = 0;
    /** Nothing is fetched for the window until something is wanted. */
    bool wanted_ = false;
    int64_t wantedTo_ = 0;
    int64_t totalSize_ = -1;
    bool paused_ = false;
};

/**
 * The live `SessionBuffer`s of one cache, by key. Holds them weakly: a buffer
 * lives as long as a session holds it, and its key reads from the store again
 * once it is gone.
 */
class SessionBuffers {
public:
    std::shared_ptr<SessionBuffer> find(const std::string& cacheKey) const;
    /** The live buffer for `cacheKey`, or a new one from `make`. */
    std::shared_ptr<SessionBuffer> acquire(
        const std::string& cacheKey, const std::function<std::shared_ptr<SessionBuffer>()>& make);

private:
    mutable std::mutex mutex_;
    mutable std::unordered_map<std::string, std::weak_ptr<SessionBuffer>> buffers_;
};

}  // namespace mediacache
