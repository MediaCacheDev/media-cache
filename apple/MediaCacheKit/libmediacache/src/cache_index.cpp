#include <mediacache/cache_index.h>
#include <functional>
#include <cstdint>
#include <mediacache/cache_key.h>
#include <mediacache/retry_policy_json.h>
#include <nlohmann/json.hpp>
#include <fstream>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <sstream>
#include <iomanip>
#include <unordered_set>
#include <sys/stat.h>

namespace mediacache {

bool isCompositeEntry(const CacheEntry& entry) {
    return !entry.chunkType.empty() || !entry.chunks.empty() ||
           !entry.parentCacheKey.empty();
}

bool isProvisionalEntry(const CacheEntry& entry) {
    // All three have to hold. A `put` from a local file has no URL either, but
    // it lands complete and sized, so the conjunction leaves it alone.
    return entry.url.empty() && !entry.complete && entry.totalSize <= 0;
}

bool isKnownIncomplete(const CacheEntry& entry, int64_t cachedBytes) {
    if (isCompositeEntry(entry)) return false;
    return entry.totalSize > 0 && cachedBytes < entry.totalSize;
}

namespace {

static BackoffStrategy backoffFromString(const std::string& s) {
    if (s == "fixed") return BackoffStrategy::Fixed;
    if (s == "linear") return BackoffStrategy::Linear;
    return BackoffStrategy::Exponential;
}

// The one serializer, in retry_policy_json.cpp - this used to be a third
// copy of it. Parsed back into a subobject because the shared function keeps
// nlohmann out of the public header that external plugins include; index
// persistence is debounced write-back, and only entries carrying an explicit
// policy reach here at all.
static nlohmann::json retryToJson(const RetryPolicy& r) {
    return nlohmann::json::parse(retryPolicyToJsonString(r));
}

static RetryPolicy retryFromJson(const nlohmann::json& j) {
    RetryPolicy r;
    if (j.contains("http") && j["http"].is_object()) {
        const auto& h = j["http"];
        if (h.contains("enabled") && h["enabled"].is_boolean()) r.http.enabled = h["enabled"].get<bool>();
        if (h.contains("maxRetries") && h["maxRetries"].is_number_integer()) r.http.maxRetries = h["maxRetries"].get<int>();
        if (h.contains("backoff") && h["backoff"].is_string()) r.http.backoff = backoffFromString(h["backoff"].get<std::string>());
        if (h.contains("backoffDelayMs") && h["backoffDelayMs"].is_number()) r.http.backoffDelayMs = h["backoffDelayMs"].get<int64_t>();
        if (h.contains("maxBackoffDelayMs") && h["maxBackoffDelayMs"].is_number()) r.http.maxBackoffDelayMs = h["maxBackoffDelayMs"].get<int64_t>();
        if (h.contains("backoffJitter") && h["backoffJitter"].is_number()) r.http.backoffJitter = h["backoffJitter"].get<double>();
        if (h.contains("perStatusCode") && h["perStatusCode"].is_object()) {
            for (auto it = h["perStatusCode"].begin(); it != h["perStatusCode"].end(); ++it) {
                int code = 0;
                try { code = std::stoi(it.key()); } catch (...) { continue; }
                if (!it.value().is_object()) continue;
                StatusCodeRetryPolicy sp;
                if (it.value().contains("retry") && it.value()["retry"].is_boolean()) sp.retry = it.value()["retry"].get<bool>();
                if (it.value().contains("backoffMs") && it.value()["backoffMs"].is_number()) sp.backoffMs = it.value()["backoffMs"].get<int64_t>();
                if (it.value().contains("maxRetries") && it.value()["maxRetries"].is_number_integer()) sp.maxRetries = it.value()["maxRetries"].get<int>();
                r.http.perStatusCode[code] = sp;
            }
        }
    }
    if (j.contains("transport") && j["transport"].is_object()) {
        const auto& t = j["transport"];
        if (t.contains("enabled") && t["enabled"].is_boolean()) r.transport.enabled = t["enabled"].get<bool>();
        if (t.contains("maxRetries") && t["maxRetries"].is_number_integer()) r.transport.maxRetries = t["maxRetries"].get<int>();
        if (t.contains("waitForReconnect") && t["waitForReconnect"].is_boolean()) r.transport.waitForReconnect = t["waitForReconnect"].get<bool>();
        if (t.contains("reconnectWaitMs") && t["reconnectWaitMs"].is_number()) r.transport.reconnectWaitMs = t["reconnectWaitMs"].get<int64_t>();
        if (t.contains("backoff") && t["backoff"].is_string()) r.transport.backoff = backoffFromString(t["backoff"].get<std::string>());
        if (t.contains("backoffDelayMs") && t["backoffDelayMs"].is_number()) r.transport.backoffDelayMs = t["backoffDelayMs"].get<int64_t>();
        if (t.contains("maxBackoffDelayMs") && t["maxBackoffDelayMs"].is_number()) r.transport.maxBackoffDelayMs = t["maxBackoffDelayMs"].get<int64_t>();
        if (t.contains("backoffJitter") && t["backoffJitter"].is_number()) r.transport.backoffJitter = t["backoffJitter"].get<double>();
    }
    return r;
}

// Negative-cache failure record. Every field is written: unlike the request
// defaults above, none of these has a "same as the default" meaning that would
// make omitting it lossless - a record with `consecutive` missing is a record
// that has lost the count its escalation depends on.
static nlohmann::json failureToJson(const FailureRecord& f) {
    return nlohmann::json{
        {"status", f.status},
        {"errorCode", f.errorCode},
        {"reason", f.reason},
        {"firstFailedAt", f.firstFailedAt},
        {"lastFailedAt", f.lastFailedAt},
        {"consecutive", f.consecutive},
        {"suppressUntil", f.suppressUntil},
        {"suppressedHits", f.suppressedHits},
    };
}

static FailureRecord failureFromJson(const nlohmann::json& j) {
    FailureRecord f;
    if (j.contains("status") && j["status"].is_number_integer()) f.status = j["status"].get<int>();
    if (j.contains("errorCode") && j["errorCode"].is_string()) f.errorCode = j["errorCode"].get<std::string>();
    if (j.contains("reason") && j["reason"].is_string()) f.reason = j["reason"].get<std::string>();
    if (j.contains("firstFailedAt") && j["firstFailedAt"].is_number()) f.firstFailedAt = j["firstFailedAt"].get<int64_t>();
    if (j.contains("lastFailedAt") && j["lastFailedAt"].is_number()) f.lastFailedAt = j["lastFailedAt"].get<int64_t>();
    if (j.contains("consecutive") && j["consecutive"].is_number_integer()) f.consecutive = j["consecutive"].get<int>();
    if (j.contains("suppressUntil") && j["suppressUntil"].is_number()) f.suppressUntil = j["suppressUntil"].get<int64_t>();
    if (j.contains("suppressedHits") && j["suppressedHits"].is_number()) f.suppressedHits = j["suppressedHits"].get<int64_t>();
    return f;
}

// Compact per-chunk encoding (design §6). Shared by the packed-in-record path
// (entryToJson/jsonToEntry) and the tier-2 per-chunk-row path (writeToDisk/load)
// so both on-disk shapes stay byte-identical for a given ChunkMeta.
static nlohmann::json chunkMetaToJson(const ChunkMeta& c) {
    nlohmann::json o = {
        {"o",  c.offset},
        {"l",  c.length},
        {"at", c.lastAccessedAt},
        {"n",  c.accessCount},
    };
    if (c.score != 0.0)   o["s"]   = c.score;
    if (c.ttl >= 0)       o["ttl"] = c.ttl;
    if (c.createdAt != 0) o["ct"]  = c.createdAt;
    return o;
}

static ChunkMeta chunkMetaFromJson(const nlohmann::json& o) {
    ChunkMeta c;
    if (o.contains("o"))   c.offset         = o["o"].get<int64_t>();
    if (o.contains("l"))   c.length         = o["l"].get<int64_t>();
    if (o.contains("at"))  c.lastAccessedAt = o["at"].get<int64_t>();
    if (o.contains("n"))   c.accessCount    = o["n"].get<int64_t>();
    if (o.contains("s"))   c.score          = o["s"].get<double>();
    if (o.contains("ttl")) c.ttl            = o["ttl"].get<int64_t>();
    if (o.contains("ct"))  c.createdAt      = o["ct"].get<int64_t>();
    return c;
}

// Cheap 64-bit fingerprint over a chunk's persisted fields. The tier-2 flush
// compares this against the last-persisted value (chunkShadow_) to skip
// rewriting chunk rows whose metadata is unchanged.
static uint64_t chunkFingerprint(const ChunkMeta& c) {
    auto mix = [](uint64_t h, uint64_t v) {
        h ^= v + 0x9e3779b97f4a7c15ULL + (h << 6) + (h >> 2);
        return h;
    };
    uint64_t h = 1469598103934665603ULL;
    h = mix(h, static_cast<uint64_t>(c.offset));
    h = mix(h, static_cast<uint64_t>(c.length));
    h = mix(h, static_cast<uint64_t>(c.lastAccessedAt));
    h = mix(h, static_cast<uint64_t>(c.accessCount));
    uint64_t scoreBits;
    std::memcpy(&scoreBits, &c.score, sizeof(scoreBits));
    h = mix(h, scoreBits);
    h = mix(h, static_cast<uint64_t>(c.ttl));
    h = mix(h, static_cast<uint64_t>(c.createdAt));
    return h;
}

// `includeChunks=false` omits the packed chunk table - used when the backing
// adapter is tier-2 (granularChunks), where chunks live in their own rows.
nlohmann::json entryToJson(const CacheEntry& e, bool includeChunks = true) {
    nlohmann::json j = {
        {"cacheKey",       e.cacheKey},
        {"url",            e.url},
        {"totalSize",      e.totalSize},
        {"cachedBytes",    e.cachedBytes},
        {"createdAt",      e.createdAt},
        {"lastAccessedAt", e.lastAccessedAt},
        {"expiresAt",      e.expiresAt},
        {"tags",           e.tags},
        {"complete",       e.complete},
        {"score",          e.score},
        {"accessCount",    e.accessCount},
        {"pinned",         e.pinned},
        {"parentCacheKey",      e.parentCacheKey},
        {"chunkIndex",          e.chunkIndex},
        {"chunkStart",          e.chunkStart},
        {"chunkEnd",            e.chunkEnd},
        {"evictionGranularity", e.evictionGranularity},
        {"chunkType",           e.chunkType},
        {"filename",            e.filename},
        {"etag",                e.etag},
        {"lastModified",        e.lastModified},
        {"stale",               e.stale},
        {"swrExpiresAt",        e.swrExpiresAt}
    };
    // Persisted request defaults - only include non-default values to keep
    // the index lean and stay backward-compatible with older readers.
    if (!e.strategy.empty()) j["strategy"] = e.strategy;
    if (e.priority != -1) j["priority"] = e.priority;
    if (!e.credentials.empty()) j["credentials"] = e.credentials;
    if (e.ignoreServerHeaders != -1) j["ignoreServerHeaders"] = e.ignoreServerHeaders;
    if (e.includeQueryString != -1) j["includeQueryString"] = e.includeQueryString;
    if (!e.naming.empty()) j["naming"] = e.naming;
    if (!e.version.empty()) j["version"] = e.version;
    if (e.retry.has_value()) j["retry"] = retryToJson(*e.retry);
    if (e.failure.has_value()) j["failure"] = failureToJson(*e.failure);
    if (!e.requestHeaders.empty()) j["requestHeaders"] = e.requestHeaders;
    // Packed chunk table (design §6). Compact keys; omit defaults to stay lean
    // and forward/backward compatible with readers that don't know "chunks".
    // Skipped entirely on tier-2 backends (chunks persisted as their own rows).
    if (includeChunks && !e.chunks.empty()) {
        nlohmann::json ch = nlohmann::json::object();
        for (const auto& [id, c] : e.chunks) ch[id] = chunkMetaToJson(c);
        j["chunks"] = std::move(ch);
    }
    // Folded RangeStore coverage (design §6.5). Stored as nested JSON (readable),
    // omitted when absent so non-composite/uncached entries stay lean.
    if (!e.coverage.empty()) {
        auto cov = nlohmann::json::parse(e.coverage, nullptr, false);
        if (!cov.is_discarded()) j["coverage"] = std::move(cov);
    }
    if (e.segmentSize > 0) j["segmentSize"] = e.segmentSize;
    // Folded composite sidecars (design §6.5). Each value is opaque JSON; store
    // nested (readable) and omit when there are none.
    if (!e.sidecars.empty()) {
        nlohmann::json sc = nlohmann::json::object();
        for (const auto& [name, blob] : e.sidecars) {
            auto parsed = nlohmann::json::parse(blob, nullptr, false);
            sc[name] = parsed.is_discarded() ? nlohmann::json(blob)
                                             : std::move(parsed);
        }
        j["sidecars"] = std::move(sc);
    }
    return j;
}

CacheEntry jsonToEntry(const nlohmann::json& j) {
    CacheEntry e;
    e.cacheKey       = j.at("cacheKey").get<std::string>();
    e.url            = j.at("url").get<std::string>();
    e.totalSize      = j.at("totalSize").get<int64_t>();
    e.cachedBytes    = j.at("cachedBytes").get<int64_t>();
    e.createdAt      = j.at("createdAt").get<int64_t>();
    e.lastAccessedAt = j.at("lastAccessedAt").get<int64_t>();
    e.expiresAt      = j.at("expiresAt").get<int64_t>();
    e.tags           = j.at("tags").get<std::vector<std::string>>();
    e.complete       = j.at("complete").get<bool>();
    // Backward compatible: older indexes lack score/accessCount
    if (j.contains("score")) e.score = j["score"].get<double>();
    if (j.contains("accessCount")) e.accessCount = j["accessCount"].get<int64_t>();
    if (j.contains("pinned")) e.pinned = j["pinned"].get<bool>();
    if (j.contains("parentCacheKey")) e.parentCacheKey = j["parentCacheKey"].get<std::string>();
    if (j.contains("chunkIndex")) e.chunkIndex = j["chunkIndex"].get<int64_t>();
    if (j.contains("chunkStart")) e.chunkStart = j["chunkStart"].get<int64_t>();
    if (j.contains("chunkEnd")) e.chunkEnd = j["chunkEnd"].get<int64_t>();
    if (j.contains("evictionGranularity")) {
        e.evictionGranularity = j["evictionGranularity"].get<std::string>();
        // Indexes written before the whole/chunk vocabulary spelled the
        // non-chunk unit "video". Normalise on read so every binding above
        // only ever sees the two current values.
        if (e.evictionGranularity == "video") e.evictionGranularity = "whole";
    }
    if (j.contains("chunkType")) e.chunkType = j["chunkType"].get<std::string>();
    if (j.contains("filename")) e.filename = j["filename"].get<std::string>();
    if (j.contains("etag")) e.etag = j["etag"].get<std::string>();
    if (j.contains("lastModified")) e.lastModified = j["lastModified"].get<std::string>();
    if (j.contains("stale")) e.stale = j["stale"].get<bool>();
    if (j.contains("swrExpiresAt")) e.swrExpiresAt = j["swrExpiresAt"].get<int64_t>();
    // Persisted request defaults (introduced with cross-SDK put). Older entries
    // omit these - leave at the struct's default (sentinel "unset" values).
    // A pre-release index stored an int here; it reads as unset, so the entry
    // falls through to the cache-level strategy rather than failing to load.
    if (j.contains("strategy") && j["strategy"].is_string()) e.strategy = j["strategy"].get<std::string>();
    if (j.contains("priority") && j["priority"].is_number_integer()) e.priority = j["priority"].get<int>();
    if (j.contains("credentials") && j["credentials"].is_string()) e.credentials = j["credentials"].get<std::string>();
    if (j.contains("ignoreServerHeaders") && j["ignoreServerHeaders"].is_number_integer()) e.ignoreServerHeaders = j["ignoreServerHeaders"].get<int>();
    if (j.contains("includeQueryString") && j["includeQueryString"].is_number_integer()) e.includeQueryString = j["includeQueryString"].get<int>();
    if (j.contains("naming") && j["naming"].is_string()) e.naming = j["naming"].get<std::string>();
    if (j.contains("version") && j["version"].is_string()) e.version = j["version"].get<std::string>();
    if (j.contains("retry") && j["retry"].is_object()) e.retry = retryFromJson(j["retry"]);
    if (j.contains("failure") && j["failure"].is_object()) e.failure = failureFromJson(j["failure"]);
    if (j.contains("requestHeaders") && j["requestHeaders"].is_object()) {
        e.requestHeaders = j["requestHeaders"].get<std::unordered_map<std::string, std::string>>();
    }
    if (j.contains("chunks") && j["chunks"].is_object()) {
        for (auto& [id, o] : j["chunks"].items()) e.chunks[id] = chunkMetaFromJson(o);
    }
    // Folded RangeStore coverage (design §6.5). Re-serialize the nested JSON
    // back to the RangeMap JSON string the RangeStore expects.
    if (j.contains("coverage") && !j["coverage"].is_null()) {
        e.coverage = j["coverage"].dump();
    }
    if (j.contains("segmentSize") && j["segmentSize"].is_number_integer()) {
        e.segmentSize = j["segmentSize"].get<int64_t>();
    }
    // Folded composite sidecars (design §6.5). Re-serialize each nested value
    // back to the opaque JSON string its owner (CompositeStore/VideoMemberStore)
    // expects.
    if (j.contains("sidecars") && j["sidecars"].is_object()) {
        for (auto& [name, val] : j["sidecars"].items()) {
            e.sidecars[name] = val.is_string() ? val.get<std::string>()
                                               : val.dump();
        }
    }
    return e;
}

int64_t nowMs() {
    auto tp = std::chrono::system_clock::now();
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               tp.time_since_epoch())
        .count();
}

// NOTE: the granular per-entry on-disk layout (one JSON file per entry under
// `<indexDir>/entries/`, hashed filenames, meta doc) now lives in
// FilesystemIndexAdapter (index_adapter.cpp). CacheIndex routes ALL persistence
// through its IIndexAdapter and owns only serialization + the in-memory state.

/**
 * The default backend, resolved by name through the same registry a host's own
 * adapter goes through - so the core holds no reference to a particular
 * implementation and the filesystem is not privileged over anything else. A
 * host that registers its own `"filesystem"` factory replaces this.
 */
std::shared_ptr<IIndexAdapter> defaultIndexAdapter(const std::string& indexFilePath) {
    ScalarConfig cfg;
    cfg["indexFilePath"] = indexFilePath;
    return createIndexAdapterFromFactory(FilesystemIndexAdapter::kTypeName, cfg);
}

}  // namespace

CacheIndex::CacheIndex(const std::string& indexFilePath)
    : adapter_(defaultIndexAdapter(indexFilePath)) {
    granularChunks_ = adapter_->caps().granularChunks;
}

CacheIndex::CacheIndex(std::shared_ptr<IIndexAdapter> adapter)
    : adapter_(adapter ? std::move(adapter) : defaultIndexAdapter("index.json")) {
    granularChunks_ = adapter_->caps().granularChunks;
}

CacheIndex::~CacheIndex() {
    dispose();
}

void CacheIndex::markDirty(const std::string& cacheKey) {
    chunkParentsStale_ = true;
    removedCacheKeys_.erase(cacheKey);
    dirtyCacheKeys_.insert(cacheKey);
}

void CacheIndex::markRemoved(const std::string& cacheKey) {
    chunkParentsStale_ = true;
    dirtyCacheKeys_.erase(cacheKey);
    removedCacheKeys_.insert(cacheKey);
}

bool CacheIndex::update(const std::string& cacheKey,
                        const std::function<void(CacheEntry&)>& fn) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(cacheKey);
    if (it == entries_.end()) return false;
    fn(it->second);
    markDirty(cacheKey);
    return true;
}

void CacheIndex::put(const CacheEntry& entry) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(entry.cacheKey);
    if (it != entries_.end()) {
        bool wasPinned = it->second.pinned;
        // Coverage/segmentSize are owned by the RangeStore-side coverage store
        // (design §6.5), not by metadata writers. Preserve them across an
        // ordinary put() that doesn't carry coverage so a metadata refresh
        // never clobbers the folded byte coverage.
        std::string prevCoverage = it->second.coverage;
        int64_t prevSegmentSize = it->second.segmentSize;
        std::unordered_map<std::string, std::string> prevSidecars =
            std::move(it->second.sidecars);
        it->second = entry;
        if (wasPinned) it->second.pinned = true;
        if (it->second.coverage.empty() && !prevCoverage.empty()) {
            it->second.coverage = std::move(prevCoverage);
        }
        if (it->second.segmentSize == 0 && prevSegmentSize > 0) {
            it->second.segmentSize = prevSegmentSize;
        }
        if (it->second.sidecars.empty() && !prevSidecars.empty()) {
            it->second.sidecars = std::move(prevSidecars);
        }
    } else {
        entries_[entry.cacheKey] = entry;
    }
    markDirty(entry.cacheKey);
}

void CacheIndex::setCoherenceConfig(const IndexCoherenceConfig& cfg) {
    std::lock_guard<std::mutex> lock(mutex_);
    coherence_ = cfg;
    // Either flag means this realm expects company on the store, which is the
    // adapter's cue to stop trusting anything it cached about the layout.
    if (adapter_) adapter_->setFollowsExternalWrites(cfg.shared || cfg.readThrough);
}

void CacheIndex::refreshFromBackendLocked(const std::string& cacheKey) const {
    if (!coherence_.readThrough) return;
    const int64_t now = nowMs();
    if (coherence_.staleMs > 0) {
        auto lit = lastReadAt_.find(cacheKey);
        if (lit != lastReadAt_.end() && now - lit->second < coherence_.staleMs) return;
    }
    // A locally-dirty (un-flushed) key wins - our write is newer than the store.
    if (dirtyCacheKeys_.count(cacheKey) > 0 || removedCacheKeys_.count(cacheKey) > 0) return;

    auto record = adapter_->getEntry(cacheKey);
    lastReadAt_[cacheKey] = now;
    if (!record) {
        // Cross-realm delete: drop the local copy without re-persisting the
        // removal - the other realm already deleted the record.
        entries_.erase(cacheKey);
        chunkParentsStale_ = true;
        return;
    }
    auto j = nlohmann::json::parse(*record, nullptr, false);
    if (j.is_discarded()) {
        // The other realm wrote something this build cannot read. We keep our
        // local copy and go on believing it, so the two realms quietly diverge.
        MC_WARN(log_, MC_LOG_EVENT_INDEX_REFRESH_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::reason("unparseable-record"));
        return;
    }
    try {
        CacheEntry fresh = jsonToEntry(j);
        // Per-chunk coherence is deferred (persistence doc §4): keep the LOCAL
        // packed chunk table. On tier-2 the parent record is persisted
        // chunks-stripped, so the backend copy never carries one anyway.
        auto lit = entries_.find(cacheKey);
        if (lit != entries_.end() && !lit->second.chunks.empty() && fresh.chunks.empty()) {
            fresh.chunks = lit->second.chunks;
        }
        entries_[cacheKey] = std::move(fresh);
        chunkParentsStale_ = true;
    } catch (const std::exception& e) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_REFRESH_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::str(MC_LOG_FIELD_ERROR, e.what()), log::reason("record-rejected"));
    } catch (...) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_REFRESH_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, cacheKey),
                log::reason("record-rejected"));
    }
}

std::optional<CacheEntry> CacheIndex::get(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    refreshFromBackendLocked(cacheKey);
    auto it = entries_.find(cacheKey);
    if (it == entries_.end()) return std::nullopt;
    return it->second;
}

void CacheIndex::remove(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (entries_.erase(cacheKey) > 0) markRemoved(cacheKey);
}

int CacheIndex::removeMany(const std::vector<std::string>& cacheKeys) {
    std::lock_guard<std::mutex> lock(mutex_);
    int removed = 0;
    for (const auto& cacheKey : cacheKeys) {
        if (entries_.erase(cacheKey) > 0) {
            markRemoved(cacheKey);
            removed++;
        }
    }
    return removed;
}

bool CacheIndex::has(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    refreshFromBackendLocked(cacheKey);
    return entries_.count(cacheKey) > 0;
}

void CacheIndex::touch(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(cacheKey);
    if (it != entries_.end()) {
        it->second.lastAccessedAt = nowMs();
        it->second.accessCount++;
        markDirty(cacheKey);
    }
}

void CacheIndex::touchWithDecay(const std::string& cacheKey, double lambda) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(cacheKey);
    if (it != entries_.end()) {
        auto& e = it->second;
        int64_t now = nowMs();
        double timeDelta = static_cast<double>(now - e.lastAccessedAt);
        double decayFactor = std::exp(-lambda * timeDelta);
        e.score = e.score * decayFactor + 1.0;
        e.accessCount++;
        e.lastAccessedAt = now;
        markDirty(cacheKey);
    }
}

void CacheIndex::pin(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(cacheKey);
    if (it != entries_.end()) {
        it->second.pinned = true;
        markDirty(cacheKey);
    }
}

void CacheIndex::unpin(const std::string& cacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(cacheKey);
    if (it != entries_.end()) {
        it->second.pinned = false;
        markDirty(cacheKey);
    }
}

std::vector<CacheEntry> CacheIndex::getChunks(const std::string& parentCacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CacheEntry> result;
    for (const auto& [k, v] : entries_) {
        if (v.parentCacheKey == parentCacheKey) {
            result.push_back(v);
        }
    }
    std::sort(result.begin(), result.end(),
              [](const CacheEntry& a, const CacheEntry& b) {
                  return a.chunkIndex < b.chunkIndex;
              });
    return result;
}

void CacheIndex::removeChunks(const std::string& parentCacheKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<std::string> toRemove;
    for (const auto& [k, v] : entries_) {
        if (v.parentCacheKey == parentCacheKey) {
            toRemove.push_back(k);
        }
    }
    for (const auto& k : toRemove) {
        entries_.erase(k);
        markRemoved(k);
    }
}

std::vector<CacheEntry> CacheIndex::getAllTopLevel() const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CacheEntry> result;
    for (const auto& [k, v] : entries_) {
        if (v.parentCacheKey.empty()) {
            result.push_back(v);
        }
    }
    return result;
}

int CacheIndex::getEntryCountTopLevel() const {
    std::lock_guard<std::mutex> lock(mutex_);
    int count = 0;
    for (const auto& [k, v] : entries_) {
        if (v.parentCacheKey.empty()) count++;
    }
    return count;
}

CacheEntry CacheIndex::aggregateParent(const std::string& parentCacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(parentCacheKey);
    if (it == entries_.end()) return {};

    CacheEntry parent = it->second;
    int64_t totalCached = 0;
    int cachedChunks = 0;
    int64_t maxAccess = parent.lastAccessedAt;
    int64_t totalAccessCount = 0;
    double totalScore = 0.0;

    // Composite parents (HLS/DASH/byte-range) carry a packed chunk table rather
    // than child rows - aggregate from it so cachedBytes/recency/score reflect
    // the cached members (design §6.4). Falls through to the child-row scan for
    // legacy progressive entries that still materialize one row per chunk.
    if (!parent.chunks.empty()) {
        for (const auto& [id, c] : parent.chunks) {
            totalCached += c.length;
            cachedChunks++;
            if (c.lastAccessedAt > maxAccess) maxAccess = c.lastAccessedAt;
            totalAccessCount += c.accessCount;
            totalScore += c.score;
        }
        parent.cachedBytes = totalCached;
        parent.lastAccessedAt = maxAccess;
        parent.accessCount = totalAccessCount;
        parent.score = totalScore;
        parent.complete = (parent.totalSize > 0 && totalCached >= parent.totalSize);
        return parent;
    }

    for (const auto& [k, v] : entries_) {
        if (v.parentCacheKey == parentCacheKey) {
            totalCached += v.cachedBytes;
            cachedChunks++;
            if (v.lastAccessedAt > maxAccess) maxAccess = v.lastAccessedAt;
            totalAccessCount += v.accessCount;
            totalScore += v.score;
        }
    }

    parent.cachedBytes = totalCached;
    parent.lastAccessedAt = maxAccess;
    parent.accessCount = totalAccessCount;
    parent.score = totalScore;
    parent.complete = (parent.totalSize > 0 && totalCached >= parent.totalSize);
    return parent;
}

bool CacheIndex::isChunkEntry(const std::string& cacheKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(cacheKey);
    if (it == entries_.end()) return false;
    return !it->second.parentCacheKey.empty();
}

std::vector<CacheEntry> CacheIndex::getAll() const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CacheEntry> result;
    result.reserve(entries_.size());
    for (const auto& [k, v] : entries_) {
        result.push_back(v);
    }
    return result;
}

std::vector<CacheEntry> CacheIndex::getByTag(const std::string& tag) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CacheEntry> result;
    for (const auto& [k, v] : entries_) {
        if (std::find(v.tags.begin(), v.tags.end(), tag) != v.tags.end()) {
            result.push_back(v);
        }
    }
    return result;
}

std::vector<std::string> CacheIndex::getExpired(int64_t now) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<std::string> result;
    for (const auto& [k, v] : entries_) {
        if (v.expiresAt > 0 && v.expiresAt < now) {
            result.push_back(k);
        }
    }
    return result;
}

std::vector<std::string> CacheIndex::getLRUCacheKeys(int count) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<const CacheEntry*> sorted;
    sorted.reserve(entries_.size());
    for (const auto& [k, v] : entries_) {
        sorted.push_back(&v);
    }
    std::sort(sorted.begin(), sorted.end(),
              [](const CacheEntry* a, const CacheEntry* b) {
                  return a->lastAccessedAt < b->lastAccessedAt;
              });

    std::vector<std::string> result;
    int n = std::min(count, static_cast<int>(sorted.size()));
    for (int i = 0; i < n; ++i) {
        result.push_back(sorted[i]->cacheKey);
    }
    return result;
}

std::vector<std::string> CacheIndex::getLFUCacheKeys(int count) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<const CacheEntry*> sorted;
    sorted.reserve(entries_.size());
    for (const auto& [k, v] : entries_) {
        sorted.push_back(&v);
    }
    std::sort(sorted.begin(), sorted.end(),
              [](const CacheEntry* a, const CacheEntry* b) {
                  return a->accessCount < b->accessCount;
              });

    std::vector<std::string> result;
    int n = std::min(count, static_cast<int>(sorted.size()));
    for (int i = 0; i < n; ++i) {
        result.push_back(sorted[i]->cacheKey);
    }
    return result;
}

std::vector<std::string> CacheIndex::getDecayCacheKeys(int count, double lambda,
                                                   double sizeWeight, double ageWeight) const {
    std::lock_guard<std::mutex> lock(mutex_);
    int64_t now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    struct Scored { std::string cacheKey; double score; };
    std::vector<Scored> scored;
    scored.reserve(entries_.size());

    for (const auto& [k, v] : entries_) {
        double timeDelta = static_cast<double>(now - v.lastAccessedAt);
        double currentScore = v.score * std::exp(-lambda * timeDelta);

        if (sizeWeight != 0.0) {
            double sizeMB = static_cast<double>(v.cachedBytes) / (1024.0 * 1024.0);
            currentScore *= std::exp(sizeWeight * sizeMB);
        }
        if (ageWeight != 0.0) {
            double ageDays = static_cast<double>(now - v.createdAt) / 86400000.0;
            currentScore *= std::exp(ageWeight * ageDays);
        }

        scored.push_back({k, currentScore});
    }

    std::sort(scored.begin(), scored.end(),
              [](const Scored& a, const Scored& b) { return a.score < b.score; });

    std::vector<std::string> result;
    int n = std::min(count, static_cast<int>(scored.size()));
    for (int i = 0; i < n; ++i) {
        result.push_back(scored[i].cacheKey);
    }
    return result;
}

const std::unordered_map<std::string, CacheEntry>& CacheIndex::entries() const {
    return entries_;
}

std::unordered_map<std::string, CacheEntry>& CacheIndex::entriesMut() {
    return entries_;
}

int64_t CacheIndex::lastActiveAt() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return lastActiveAt_;
}

void CacheIndex::setLastActiveAt(int64_t ms) {
    std::lock_guard<std::mutex> lock(mutex_);
    lastActiveAt_ = ms;
    metaDirty_ = true;
}

int64_t CacheIndex::getTotalCachedSize() const {
    std::lock_guard<std::mutex> lock(mutex_);
    // Progressive video stores its bytes twice in the index: once on the parent
    // row (cachedBytes == full coverage, set by the download-complete / range
    // paths) and once across the `#chunk:N` child rows. Summing every row would
    // count those bytes twice and inflate the budget check (the sweep could
    // then never drive stats().totalSizeBytes below maxSizeBytes). Mirror
    // aggregateParent(): when a parent has child rows, its bytes are already
    // represented by the children, so skip the parent. Composite parents
    // (HLS/DASH/byte-range) carry a packed chunk table and NO child rows, so
    // they fall through and are counted directly - as are plain leaf entries.
    std::unordered_set<std::string> parentsWithChildRows;
    for (const auto& [k, v] : entries_) {
        if (!v.parentCacheKey.empty()) parentsWithChildRows.insert(v.parentCacheKey);
    }
    int64_t total = 0;
    for (const auto& [k, v] : entries_) {
        if (v.parentCacheKey.empty() && parentsWithChildRows.count(k)) continue;
        total += v.cachedBytes;
    }
    return total;
}

int CacheIndex::getEntryCount() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return static_cast<int>(entries_.size());
}

void CacheIndex::persist() {
    // Immediate synchronous full-snapshot flush. Cancel any coalesced flush
    // since this write already captures the current in-memory state.
    {
        std::lock_guard<std::mutex> lk(schedMutex_);
        flushPending_ = false;
        pendingCount_ = 0;
    }
    try {
        writeToDisk(/*fullSnapshot=*/true);
    } catch (...) {
        // The caller hears about it; the background flush retries it.
        schedulePersist();
        throw;
    }
}

bool CacheIndex::hasChunkGranularityParents() const {
    std::lock_guard<std::mutex> lock(mutex_);
    if (chunkParentsStale_) {
        chunkParentsCached_ = false;
        for (const auto& [k, v] : entries_) {
            (void)k;
            if (v.parentCacheKey.empty() && v.evictionGranularity == "chunk") {
                chunkParentsCached_ = true;
                break;
            }
        }
        chunkParentsStale_ = false;
    }
    return chunkParentsCached_;
}

std::vector<std::string> CacheIndex::queryEvictionCandidates(
    const IndexQueryDescriptor& descriptor, int count,
    const IndexEvictionFilters& filters) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (!adapter_->caps().query) return {};
        if (queryPushdownRetryAt_ > 0) {
            if (steadyNowMs() < queryPushdownRetryAt_) return {};
            // Cooldown elapsed - try the backend again. If it throws, the catch
            // below suspends it for longer.
            queryPushdownRetryAt_ = 0;
            MC_DEBUG(log_, MC_LOG_EVENT_INDEX_PUSHDOWN_RETRY,
                     log::i64(MC_LOG_FIELD_COUNT, queryPushdownFailures_));
        }
    }
    // Freshness contract (§2.4): the backend must reflect every pending
    // mutation before it ranks. Delta flush - O(changed), no-op when clean.
    // A backend that cannot take the writes is not current enough to rank,
    // so the caller ranks in memory this round.
    if (!tryWriteToDisk(/*fullSnapshot=*/false, "pushdown-freshness")) return {};
    try {
        // No index lock held around the backend query (it may be slow); raced
        // mutations are post-filtered by the caller against the live index.
        auto candidates = adapter_->evictionCandidates(descriptor, count, filters);
        {
            std::lock_guard<std::mutex> lock(mutex_);
            queryPushdownFailures_ = 0;  // recovered - next fault starts from the base delay
        }
        return candidates;
    } catch (const std::exception& e) {
        // Eviction still works while suspended, by ranking in memory over the
        // whole index - slower, and on a large cache noticeably so.
        std::lock_guard<std::mutex> lock(mutex_);
        const int64_t forMs = suspendPushdownLocked();
        MC_WARN(log_, MC_LOG_EVENT_INDEX_PUSHDOWN_DISABLED, log::reason("adapter-threw"),
                log::str(MC_LOG_FIELD_ERROR, e.what()), log::i64(MC_LOG_FIELD_DURATION_MS, forMs));
        return {};
    } catch (...) {
        std::lock_guard<std::mutex> lock(mutex_);
        const int64_t forMs = suspendPushdownLocked();
        MC_WARN(log_, MC_LOG_EVENT_INDEX_PUSHDOWN_DISABLED, log::reason("adapter-threw"),
                log::i64(MC_LOG_FIELD_DURATION_MS, forMs));
        return {};
    }
}

int64_t CacheIndex::steadyNowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

int64_t CacheIndex::suspendPushdownLocked() {
    if (queryPushdownFailures_ < 30) ++queryPushdownFailures_;  // no overflow on a long outage
    int64_t delay = kPushdownCooldownMs;
    for (int i = 1; i < queryPushdownFailures_ && delay < kPushdownCooldownMaxMs; ++i) delay *= 2;
    if (delay > kPushdownCooldownMaxMs) delay = kPushdownCooldownMaxMs;
    queryPushdownRetryAt_ = steadyNowMs() + delay;
    return delay;
}

void CacheIndex::reconcileChunksLocked(const std::string& parentCacheKey) {
    if (!granularChunks_) return;
    auto it = entries_.find(parentCacheKey);
    if (it == entries_.end() || it->second.chunks.empty()) {
        // Parent removed, or no longer a composite - drop any chunk rows we own.
        auto sit = chunkShadow_.find(parentCacheKey);
        if (sit != chunkShadow_.end()) {
            adapter_->removeChunks(parentCacheKey);
            chunkShadow_.erase(sit);
        }
        return;
    }
    const auto& chunks = it->second.chunks;
    auto& shadow = chunkShadow_[parentCacheKey];
    std::unordered_map<std::string, uint64_t> next;
    next.reserve(chunks.size());
    // Upsert added/changed chunk rows only (O(changed), not O(all)).
    for (const auto& [id, cm] : chunks) {
        uint64_t fp = chunkFingerprint(cm);
        auto sit = shadow.find(id);
        if (sit == shadow.end() || sit->second != fp)
            adapter_->putChunk(parentCacheKey, id, chunkMetaToJson(cm).dump());
        next[id] = fp;
    }
    // Delete chunk rows whose member disappeared since the last flush.
    for (const auto& [id, fp] : shadow) {
        (void)fp;
        if (chunks.find(id) == chunks.end()) adapter_->removeChunk(parentCacheKey, id);
    }
    shadow = std::move(next);
}

bool CacheIndex::canClaimWholeSetLocked() const {
    // On a shared or read-through index another realm writes the same records,
    // so "these are all of them" is not something this realm can say - and the
    // backend would be entitled to drop everything it holds that we did not
    // list, including their entries.
    return !coherence_.shared && !coherence_.readThrough;
}

void CacheIndex::writeMetaLocked() {
    // Two scalars, indented: one tiny file, and the first thing worth reading by
    // hand when an index looks wrong. It describes the index, not its contents -
    // entries live wherever the adapter chooses to put them.
    nlohmann::json meta = {
        {"lastActiveAt", lastActiveAt_},
        {"format", "granular-v1"},
    };
    adapter_->putMeta(meta.dump(2));
    metaDirty_ = false;
}

void CacheIndex::writeToDisk(bool fullSnapshot) {
    std::lock_guard<std::mutex> lock(mutex_);

    // On a tier-2 (granularChunks) adapter the parent record is stored WITHOUT
    // its packed chunk table; chunks are reconciled into their own rows below.
    const bool packChunks = !granularChunks_;

    // Entry records serialize compact (`dump()`, not `dump(2)`): nothing reads
    // them by eye, and indentation is paid on every write and every parse of
    // every record - worst on a packed chunk table, which is the largest and
    // most-rewritten payload here. The chunk rows below were already compact,
    // so this makes the two agree. Whitespace-only, so an index written by an
    // older build still loads and vice versa; no migration, no format bump.

    if (fullSnapshot && canClaimWholeSetLocked()) {
        // Hand the backend the whole authoritative set and let it decide how to
        // land it. That is all the core knows and all it should: consolidating,
        // reclaiming, staying crash-safe while doing so are properties of a
        // particular store, and the filesystem's answer is not the same as a
        // SQL store's or a network KV's.
        std::vector<std::pair<std::string, std::string>> all;
        all.reserve(entries_.size());
        for (const auto& [k, v] : entries_) {
            all.emplace_back(k, entryToJson(v, packChunks).dump());
            if (granularChunks_) reconcileChunksLocked(k);
        }
        adapter_->replaceAll(all);
        sweepChunkOrphansLocked();
        dirtyCacheKeys_.clear();
        removedCacheKeys_.clear();
        if (fullSnapshot || metaDirty_) writeMetaLocked();
        return;
    }

    if (fullSnapshot) {
        // Shared or read-through, so `replaceAll` is off the table (see
        // `canClaimWholeSetLocked`). Mirror entries_ the long way instead: write
        // every entry, then prune any record still held that is no longer
        // present in memory.
        std::unordered_set<std::string> valid;
        valid.reserve(entries_.size());
        for (const auto& [k, v] : entries_) {
            adapter_->putEntry(k, entryToJson(v, packChunks).dump());
            if (granularChunks_) reconcileChunksLocked(k);
            valid.insert(k);
        }
        std::vector<std::string> orphans;
        adapter_->iterate([&](std::string_view, std::string_view recordJson) {
            auto j = nlohmann::json::parse(recordJson, nullptr, false);
            if (j.is_discarded()) return;
            try {
                CacheEntry e = jsonToEntry(j);
                if (valid.count(e.cacheKey) == 0) orphans.push_back(e.cacheKey);
            } catch (...) {
                // Left in place - a future put with the same key overwrites it.
                // Until then it is a row nothing can read and nothing reclaims.
                MC_WARN(log_, MC_LOG_EVENT_INDEX_RECORD_SKIPPED, log::reason("unparseable-on-snapshot"));
            }
        });
        for (const auto& k : orphans) {
            adapter_->removeEntry(k);
            if (granularChunks_) reconcileChunksLocked(k);  // drops orphaned chunk rows
        }
        sweepChunkOrphansLocked();
    } else {
        // Coalesced delta: write only what changed since the last flush.
        for (const auto& k : dirtyCacheKeys_) {
            auto it = entries_.find(k);
            if (it != entries_.end()) {
                adapter_->putEntry(k, entryToJson(it->second, packChunks).dump());
                if (granularChunks_) reconcileChunksLocked(k);
            }
        }
        for (const auto& k : removedCacheKeys_) {
            adapter_->removeEntry(k);
            if (granularChunks_) reconcileChunksLocked(k);
        }
    }

    dirtyCacheKeys_.clear();
    removedCacheKeys_.clear();

    if (fullSnapshot || metaDirty_) writeMetaLocked();
}

bool CacheIndex::tryWriteToDisk(bool fullSnapshot, const char* reason) noexcept {
    try {
        writeToDisk(fullSnapshot);
        return true;
    } catch (const std::exception& e) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason(reason),
                log::str(MC_LOG_FIELD_ERROR, e.what()));
    } catch (...) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_FLUSH_FAILED, log::reason(reason),
                log::str(MC_LOG_FIELD_ERROR, "unknown exception"));
    }
    return false;
}

int64_t CacheIndex::flushRetryDelayLocked() const {
    int64_t delay = flushRetryBaseMs_;
    for (int i = 1; i < flushFailures_ && delay < kFlushRetryMaxMs; ++i) delay *= 2;
    return std::min(delay, kFlushRetryMaxMs);
}

void CacheIndex::sweepChunkOrphansLocked() {
    // Stray chunk rows whose parent/member is gone (e.g. left by a crash before
    // the shadow caught up). O(chunk rows), full-snapshot only.
    if (!granularChunks_) return;
    std::vector<std::pair<std::string, std::string>> chunkOrphans;
    adapter_->iterateChunks([&](std::string_view p, std::string_view id, std::string_view) {
        auto pit = entries_.find(std::string(p));
        if (pit == entries_.end() ||
            pit->second.chunks.find(std::string(id)) == pit->second.chunks.end())
            chunkOrphans.emplace_back(std::string(p), std::string(id));
    });
    for (const auto& [p, id] : chunkOrphans) adapter_->removeChunk(p, id);
}

void CacheIndex::setPersistConfig(const IndexPersistConfig& cfg) {
    std::lock_guard<std::mutex> lk(schedMutex_);
    persistConfig_ = cfg;
}

void CacheIndex::schedulePersist() {
    // Through mode (design §9.6 / persistence doc §5): every mutation writes
    // its dirty record(s) immediately - O(changed) on the caller thread, no
    // debounce window to lose in a crash. Granular is guaranteed on native.
    bool through = false;
    {
        std::lock_guard<std::mutex> lk(schedMutex_);
        if (disposed_) return;
        through = persistConfig_.mode == IndexPersistMode::Through;
        if (through) {
            flushPending_ = false;
            pendingCount_ = 0;
        }
    }
    // A failed write-through falls back to the coalesced path below, so the
    // flush thread retries it with backoff instead of waiting for the next
    // mutation to happen along.
    if (through && tryWriteToDisk(/*fullSnapshot=*/false, "write-through")) return;
    {
        std::lock_guard<std::mutex> lk(schedMutex_);
        if (disposed_) return;
        auto now = std::chrono::steady_clock::now();
        if (!flushPending_) {
            flushPending_ = true;
            firstDirtyAt_ = now;
            pendingCount_ = 0;
        }
        lastDirtyAt_ = now;
        ++pendingCount_;
        if (!flushThreadStarted_) {
            flushThreadStarted_ = true;
            flushThread_ = std::thread(&CacheIndex::flushLoop, this);
        }
    }
    schedCv_.notify_all();
}

void CacheIndex::flushLoop() {
    std::unique_lock<std::mutex> lk(schedMutex_);
    while (true) {
        schedCv_.wait(lk, [this] { return stopFlush_ || flushPending_; });
        if (stopFlush_) break;

        // Coalesce: hold off until the write stream goes quiet for `debounceMs`,
        // but never longer than `maxDelayMs` after the first pending change, and
        // flush early once `maxBatch` changes have accumulated.
        while (!stopFlush_ && flushPending_) {
            if (pendingCount_ >= persistConfig_.maxBatch) break;
            auto now = std::chrono::steady_clock::now();
            auto debounceDeadline =
                lastDirtyAt_ + std::chrono::milliseconds(persistConfig_.debounceMs);
            auto maxDeadline =
                firstDirtyAt_ + std::chrono::milliseconds(persistConfig_.maxDelayMs);
            auto deadline = std::min(debounceDeadline, maxDeadline);
            if (now >= deadline) break;
            schedCv_.wait_until(lk, deadline);
        }
        if (stopFlush_) break;
        if (!flushPending_) continue;  // persist() raced in and already wrote

        flushPending_ = false;
        pendingCount_ = 0;
        lk.unlock();
        const bool written = tryWriteToDisk(/*fullSnapshot=*/false, "coalesced");
        lk.lock();
        if (written) {
            flushFailures_ = 0;
            continue;
        }

        // The unwritten keys are still dirty. Re-arm, back off, and let the
        // coalescing loop above pick them up - together with anything that
        // changed meanwhile - once the delay is over.
        ++flushFailures_;
        const auto delay = std::chrono::milliseconds(flushRetryDelayLocked());
        flushPending_ = true;
        firstDirtyAt_ = lastDirtyAt_ = std::chrono::steady_clock::now();
        schedCv_.wait_for(lk, delay, [this] { return stopFlush_; });
    }
}

void CacheIndex::dispose() {
    {
        std::lock_guard<std::mutex> lk(schedMutex_);
        if (disposed_) return;
        disposed_ = true;
        stopFlush_ = true;
    }
    schedCv_.notify_all();
    if (flushThread_.joinable()) flushThread_.join();

    // Final flush of any coalesced-but-unwritten changes.
    bool pending;
    {
        std::lock_guard<std::mutex> lk(schedMutex_);
        pending = flushPending_;
        flushPending_ = false;
        pendingCount_ = 0;
    }
    if (pending) tryWriteToDisk(/*fullSnapshot=*/false, "dispose");
}

void CacheIndex::load() {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto startedAt = std::chrono::steady_clock::now();
    int skipped = 0;

    entries_.clear();
    dirtyCacheKeys_.clear();
    removedCacheKeys_.clear();
    chunkShadow_.clear();
    lastReadAt_.clear();
    chunkParentsStale_ = true;

    // Meta doc (lastActiveAt). It may also carry an `entries` array, which is
    // purely a migration path: that is how the monolithic layout written by
    // builds predating per-entry records stored everything, and how a build
    // between it and this one stored its consolidated snapshot. Neither is
    // written any more - how records are laid out on the backing store is the
    // adapter's business now - but both must still load.
    //
    // The array is a *base* the records below overlay, which is correct for
    // either producer: such a doc says nothing about whether records exist
    // alongside it, and where they do they are the newer of the two.
    if (auto meta = adapter_->getMeta()) {
        try {
            auto j = nlohmann::json::parse(*meta, nullptr, false);
            // Staged, then committed only once the whole array has parsed. An
            // item that throws half way through would otherwise leave the
            // entries before it in memory, which the walk below overlays but
            // cannot know to *remove* - phantom entries describing bytes no
            // payload backs, counted against the budget forever.
            std::vector<CacheEntry> staged;
            if (j.is_array()) {
                for (const auto& item : j) staged.push_back(jsonToEntry(item));
            } else if (j.is_object()) {
                if (j.contains("lastActiveAt")) {
                    lastActiveAt_ = j["lastActiveAt"].get<int64_t>();
                }
                if (j.contains("entries") && j["entries"].is_array()) {
                    for (const auto& item : j["entries"]) staged.push_back(jsonToEntry(item));
                }
            }
            for (auto& e : staged) {
                std::string cacheKey = e.cacheKey;
                entries_[std::move(cacheKey)] = std::move(e);
            }
        } catch (const std::exception& e) {
            // Starting fresh here loses `lastActiveAt`, which is what the idle
            // decay sweep reads - so a corrupt meta doc silently changes
            // eviction behaviour on the next run.
            MC_WARN(log_, MC_LOG_EVENT_STORAGE_CORRUPT, log::reason("index-meta"),
                    log::str(MC_LOG_FIELD_ERROR, e.what()));
        }
    }

    // Every entry the adapter holds, overlaid on whatever the meta doc supplied.
    // The adapter yields opaque record JSON and may or may not name it; the core
    // owns parsing and falls back to the key inside the record.
    //
    // Whether that is one file per entry, a packed file plus a tail of changes,
    // or a table scan is not visible here and must not be: the cost of the walk
    // is the backend's to manage.
    adapter_->iterate([&](std::string_view, std::string_view recordJson) {
        auto j = nlohmann::json::parse(recordJson, nullptr, false);
        if (j.is_discarded()) {
            // Skipping is right - one bad record must not cost the whole index
            // - but the bytes it described are now unreachable and unaccounted,
            // so the cache is over budget by an amount nothing can see.
            ++skipped;
            return;
        }
        try {
            CacheEntry e = jsonToEntry(j);
            entries_[e.cacheKey] = std::move(e);
        } catch (...) {
            ++skipped;
        }
    });
    if (skipped > 0) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_RECORD_SKIPPED, log::reason("unparseable-on-load"),
                log::i64(MC_LOG_FIELD_COUNT, skipped));
    }

    // Tier-2: reattach per-chunk rows to their parents and seed the shadow so
    // the first flush doesn't needlessly rewrite unchanged rows. A parent that
    // still carries a legacy packed chunk table in its record (pre-tier-2 data)
    // keeps those chunks with an empty shadow → the first flush migrates them
    // to rows once, then future loads take the row path.
    if (granularChunks_) {
        adapter_->iterateChunks([&](std::string_view p, std::string_view id,
                                    std::string_view chunkJson) {
            auto it = entries_.find(std::string(p));
            if (it == entries_.end()) return;  // orphan row; swept on next full snapshot
            auto j = nlohmann::json::parse(chunkJson, nullptr, false);
            if (j.is_discarded()) return;
            ChunkMeta cm = chunkMetaFromJson(j);
            chunkShadow_[std::string(p)][std::string(id)] = chunkFingerprint(cm);
            it->second.chunks[std::string(id)] = cm;
        });
    }

    metaDirty_ = false;

    MC_INFO(log_, MC_LOG_EVENT_INDEX_LOADED,
            log::i64(MC_LOG_FIELD_ENTRY_COUNT, static_cast<int64_t>(entries_.size())),
            log::i64(MC_LOG_FIELD_DURATION_MS,
                     std::chrono::duration_cast<std::chrono::milliseconds>(
                         std::chrono::steady_clock::now() - startedAt)
                         .count()));
}

}  // namespace mediacache
