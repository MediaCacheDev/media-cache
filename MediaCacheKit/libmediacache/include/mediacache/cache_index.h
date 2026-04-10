#pragma once
#include <string>
#include <vector>
#include <unordered_map>
#include <optional>
#include <cstdint>
#include <mutex>

namespace mediacache {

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
    std::string integrity;        // expected content hash (e.g. "sha256-abc...")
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
