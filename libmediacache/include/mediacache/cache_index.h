#pragma once
#include "retry_policy.h"
#include <string>
#include <vector>
#include <unordered_map>
#include <optional>
#include <cstdint>
#include <mutex>

namespace mediacache {

// Forward-declared in strategy_engine.h; mirror it here as an int so we can
// persist on CacheEntry without pulling the header (avoids a circular include).
// 0 = CacheFirst, 1 = NetworkFirst, 2 = SWR, 3 = CacheOnly, 4 = NetworkOnly,
// -1 = unset (fall through to cache-config defaultStrategy).
constexpr int kCacheStrategyUnset = -1;

/**
 * One chunk/member's metadata inside a parent's packed chunk table (design §6).
 * Keyed by member id (HLS/DASH) or byte-window "from-to" (progressive/range).
 * Carries the full eviction-relevant stat set so the configured policy can rank
 * chunks the same way it ranks top-level entries (§6.4) — without exploding the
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
    std::string key;
    std::string url;
    int64_t totalSize = -1;       // -1 if unknown
    int64_t cachedBytes = 0;
    double cachedPercent = 0;
    int64_t createdAt = 0;        // unix timestamp ms
    int64_t lastAccessedAt = 0;
    int64_t expiresAt = 0;        // 0 = no expiry
    std::vector<std::string> tags;
    bool complete = false;
    std::string etag;             // ETag from response, for conditional revalidation
    std::string lastModified;     // Last-Modified from response, for conditional revalidation
    int64_t signedUrlExpiresAt = 0; // epoch ms, 0 = not a signed URL
    double score = 0.0;           // decay score — updated on every access
    int64_t accessCount = 0;      // total cache hits
    bool pinned = false;          // pinned entries survive eviction (only TTL removes them)
    bool stale = false;            // requires revalidation before serving (no-cache / must-revalidate)
    int64_t swrExpiresAt = 0;       // 0 = no SWR window; epoch ms when stale-while-revalidate window ends

    // Chunk-level video support
    std::string parentKey;              // non-empty for chunk entries; references the parent video key
    int64_t chunkIndex = -1;            // -1 = not a chunk; >= 0 = chunk index within parent
    int64_t chunkStart = 0;             // byte offset start in parent file (progressive only)
    int64_t chunkEnd = 0;               // byte offset end, exclusive (progressive only)
    std::string evictionGranularity;    // "video" or "chunk" (set on parent entries only)
    std::string chunkType;              // "progressive", "hls", or "dash" (set on parent entries only)
    std::string filename;               // actual filename for storage (e.g., "video.mp4", "segment_003.ts")

    // ── Persisted request defaults ─────────────────────────────────────
    // Mirrors the persistable subset of `GetOptions`. Populated last-write-
    // wins by every successful `put()` and `get()` and replayed on subsequent
    // refetches by the strategy engine via `resolveFetchContext()` (call >
    // entry > cache config). Older on-disk entries lack these fields — the
    // resolver's "first non-default-wins" walk treats them as unset.

    /** -1 = unset; otherwise an int cast of `enum class CacheStrategy`. */
    int strategy = kCacheStrategyUnset;
    /** -1 = unset; otherwise int cast of `enum class DownloadPriority`. */
    int priority = -1;
    /** Empty = unset; otherwise the credentials mode ("include" | "omit" | "same-origin"). */
    std::string credentials;
    /** -1 = unset, 0 = false, 1 = true. */
    int ignoreServerHeaders = -1;
    /** -1 = unset, 0 = false, 1 = true. */
    int includeQueryString = -1;
    /** Empty = unset; otherwise "original" | "uuid" | "custom". */
    std::string naming;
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
};

class CacheIndex {
public:
    explicit CacheIndex(const std::string& indexFilePath);

    void put(const CacheEntry& entry);
    std::optional<CacheEntry> get(const std::string& key) const;
    void remove(const std::string& key);
    bool has(const std::string& key) const;
    void touch(const std::string& key);  // update lastAccessedAt to now
    void touchWithDecay(const std::string& key, double lambda);  // update score + accessCount

    void pin(const std::string& key);
    void unpin(const std::string& key);

    // Chunk-level helpers
    std::vector<CacheEntry> getChunks(const std::string& parentKey) const;
    void removeChunks(const std::string& parentKey);
    std::vector<CacheEntry> getAllTopLevel() const;  // excludes chunk entries
    int getEntryCountTopLevel() const;               // excludes chunk entries
    CacheEntry aggregateParent(const std::string& parentKey) const;  // recompute parent stats from chunks
    bool isChunkEntry(const std::string& key) const;

    std::vector<CacheEntry> getAll() const;
    std::vector<CacheEntry> getByTag(const std::string& tag) const;
    std::vector<std::string> getExpired(int64_t now) const;
    std::vector<std::string> getLRUKeys(int count) const;  // sorted by lastAccessedAt ascending
    std::vector<std::string> getLFUKeys(int count) const;  // sorted by accessCount ascending
    std::vector<std::string> getDecayKeys(int count, double lambda,
                                          double sizeWeight, double ageWeight) const;

    int64_t getTotalCachedSize() const;
    int getEntryCount() const;

    const std::unordered_map<std::string, CacheEntry>& entries() const;
    std::unordered_map<std::string, CacheEntry>& entriesMut();

    int64_t lastActiveAt() const;
    void setLastActiveAt(int64_t ms);

    void persist();  // write to disk as JSON
    void load();     // read from disk JSON

private:
    std::string indexFilePath_;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, CacheEntry> entries_;
    int64_t lastActiveAt_ = 0;
};

}  // namespace mediacache
