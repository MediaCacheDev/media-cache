#include <mediacache/cache_index.h>
#include <functional>
#include <cstdint>
#include <mediacache/cache_key.h>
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
           !entry.parentKey.empty();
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

static const char* backoffToString(BackoffStrategy b) {
    switch (b) {
        case BackoffStrategy::Fixed: return "fixed";
        case BackoffStrategy::Linear: return "linear";
        case BackoffStrategy::Exponential: return "exponential";
    }
    return "exponential";
}

static BackoffStrategy backoffFromString(const std::string& s) {
    if (s == "fixed") return BackoffStrategy::Fixed;
    if (s == "linear") return BackoffStrategy::Linear;
    return BackoffStrategy::Exponential;
}

static nlohmann::json retryToJson(const RetryPolicy& r) {
    nlohmann::json psc = nlohmann::json::object();
    for (const auto& [code, sp] : r.http.perStatusCode) {
        psc[std::to_string(code)] = {
            {"retry", sp.retry},
            {"backoffMs", sp.backoffMs},
            {"maxRetries", sp.maxRetries},
        };
    }
    return {
        {"http", {
            {"enabled", r.http.enabled},
            {"maxRetries", r.http.maxRetries},
            {"backoff", backoffToString(r.http.backoff)},
            {"backoffDelayMs", r.http.backoffDelayMs},
            {"maxBackoffDelayMs", r.http.maxBackoffDelayMs},
            {"backoffJitter", r.http.backoffJitter},
            {"perStatusCode", psc},
        }},
        {"transport", {
            {"enabled", r.transport.enabled},
            {"maxRetries", r.transport.maxRetries},
            {"waitForReconnect", r.transport.waitForReconnect},
            {"reconnectWaitMs", r.transport.reconnectWaitMs},
            {"backoff", backoffToString(r.transport.backoff)},
            {"backoffDelayMs", r.transport.backoffDelayMs},
            {"maxBackoffDelayMs", r.transport.maxBackoffDelayMs},
            {"backoffJitter", r.transport.backoffJitter},
        }},
    };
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

// `includeChunks=false` omits the packed chunk table — used when the backing
// adapter is tier-2 (granularChunks), where chunks live in their own rows.
nlohmann::json entryToJson(const CacheEntry& e, bool includeChunks = true) {
    nlohmann::json j = {
        {"key",            e.key},
        {"url",            e.url},
        {"totalSize",      e.totalSize},
        {"cachedBytes",    e.cachedBytes},
        {"cachedPercent",  e.cachedPercent},
        {"createdAt",      e.createdAt},
        {"lastAccessedAt", e.lastAccessedAt},
        {"expiresAt",      e.expiresAt},
        {"tags",           e.tags},
        {"complete",       e.complete},
        {"score",          e.score},
        {"accessCount",    e.accessCount},
        {"pinned",         e.pinned},
        {"parentKey",           e.parentKey},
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
    // Persisted request defaults — only include non-default values to keep
    // the index lean and stay backward-compatible with older readers.
    if (e.strategy != kCacheStrategyUnset) j["strategy"] = e.strategy;
    if (e.priority != -1) j["priority"] = e.priority;
    if (!e.credentials.empty()) j["credentials"] = e.credentials;
    if (e.ignoreServerHeaders != -1) j["ignoreServerHeaders"] = e.ignoreServerHeaders;
    if (e.includeQueryString != -1) j["includeQueryString"] = e.includeQueryString;
    if (!e.naming.empty()) j["naming"] = e.naming;
    if (!e.version.empty()) j["version"] = e.version;
    if (e.retry.has_value()) j["retry"] = retryToJson(*e.retry);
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
    e.key            = j.at("key").get<std::string>();
    e.url            = j.at("url").get<std::string>();
    e.totalSize      = j.at("totalSize").get<int64_t>();
    e.cachedBytes    = j.at("cachedBytes").get<int64_t>();
    e.cachedPercent  = j.at("cachedPercent").get<double>();
    e.createdAt      = j.at("createdAt").get<int64_t>();
    e.lastAccessedAt = j.at("lastAccessedAt").get<int64_t>();
    e.expiresAt      = j.at("expiresAt").get<int64_t>();
    e.tags           = j.at("tags").get<std::vector<std::string>>();
    e.complete       = j.at("complete").get<bool>();
    // Backward compatible: older indexes lack score/accessCount
    if (j.contains("score")) e.score = j["score"].get<double>();
    if (j.contains("accessCount")) e.accessCount = j["accessCount"].get<int64_t>();
    if (j.contains("pinned")) e.pinned = j["pinned"].get<bool>();
    if (j.contains("parentKey")) e.parentKey = j["parentKey"].get<std::string>();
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
    // omit these — leave at the struct's default (sentinel "unset" values).
    if (j.contains("strategy") && j["strategy"].is_number_integer()) e.strategy = j["strategy"].get<int>();
    if (j.contains("priority") && j["priority"].is_number_integer()) e.priority = j["priority"].get<int>();
    if (j.contains("credentials") && j["credentials"].is_string()) e.credentials = j["credentials"].get<std::string>();
    if (j.contains("ignoreServerHeaders") && j["ignoreServerHeaders"].is_number_integer()) e.ignoreServerHeaders = j["ignoreServerHeaders"].get<int>();
    if (j.contains("includeQueryString") && j["includeQueryString"].is_number_integer()) e.includeQueryString = j["includeQueryString"].get<int>();
    if (j.contains("naming") && j["naming"].is_string()) e.naming = j["naming"].get<std::string>();
    if (j.contains("version") && j["version"].is_string()) e.version = j["version"].get<std::string>();
    if (j.contains("retry") && j["retry"].is_object()) e.retry = retryFromJson(j["retry"]);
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

}  // namespace

CacheIndex::CacheIndex(const std::string& indexFilePath)
    : adapter_(std::make_shared<FilesystemIndexAdapter>(indexFilePath)) {
    granularChunks_ = adapter_->caps().granularChunks;
}

CacheIndex::CacheIndex(std::shared_ptr<IIndexAdapter> adapter)
    : adapter_(adapter ? std::move(adapter)
                       : std::make_shared<FilesystemIndexAdapter>("index.json")) {
    granularChunks_ = adapter_->caps().granularChunks;
}

CacheIndex::~CacheIndex() {
    dispose();
}

void CacheIndex::markDirty(const std::string& key) {
    chunkParentsStale_ = true;
    removedKeys_.erase(key);
    dirtyKeys_.insert(key);
}

void CacheIndex::markRemoved(const std::string& key) {
    chunkParentsStale_ = true;
    dirtyKeys_.erase(key);
    removedKeys_.insert(key);
}

bool CacheIndex::update(const std::string& key,
                        const std::function<void(CacheEntry&)>& fn) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it == entries_.end()) return false;
    fn(it->second);
    markDirty(key);
    return true;
}

void CacheIndex::put(const CacheEntry& entry) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(entry.key);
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
        entries_[entry.key] = entry;
    }
    markDirty(entry.key);
}

void CacheIndex::setCoherenceConfig(const IndexCoherenceConfig& cfg) {
    std::lock_guard<std::mutex> lock(mutex_);
    coherence_ = cfg;
}

void CacheIndex::refreshFromBackendLocked(const std::string& key) const {
    if (!coherence_.readThrough) return;
    const int64_t now = nowMs();
    if (coherence_.staleMs > 0) {
        auto lit = lastReadAt_.find(key);
        if (lit != lastReadAt_.end() && now - lit->second < coherence_.staleMs) return;
    }
    // A locally-dirty (un-flushed) key wins — our write is newer than the store.
    if (dirtyKeys_.count(key) > 0 || removedKeys_.count(key) > 0) return;

    auto record = adapter_->getEntry(key);
    lastReadAt_[key] = now;
    if (!record) {
        // Cross-realm delete: drop the local copy without re-persisting the
        // removal — the other realm already deleted the record.
        entries_.erase(key);
        chunkParentsStale_ = true;
        return;
    }
    auto j = nlohmann::json::parse(*record, nullptr, false);
    if (j.is_discarded()) {
        // The other realm wrote something this build cannot read. We keep our
        // local copy and go on believing it, so the two realms quietly diverge.
        MC_WARN(log_, MC_LOG_EVENT_INDEX_REFRESH_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, key),
                log::reason("unparseable-record"));
        return;
    }
    try {
        CacheEntry fresh = jsonToEntry(j);
        // Per-chunk coherence is deferred (persistence doc §4): keep the LOCAL
        // packed chunk table. On tier-2 the parent record is persisted
        // chunks-stripped, so the backend copy never carries one anyway.
        auto lit = entries_.find(key);
        if (lit != entries_.end() && !lit->second.chunks.empty() && fresh.chunks.empty()) {
            fresh.chunks = lit->second.chunks;
        }
        entries_[key] = std::move(fresh);
        chunkParentsStale_ = true;
    } catch (const std::exception& e) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_REFRESH_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, key),
                log::str(MC_LOG_FIELD_ERROR, e.what()), log::reason("record-rejected"));
    } catch (...) {
        MC_WARN(log_, MC_LOG_EVENT_INDEX_REFRESH_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, key),
                log::reason("record-rejected"));
    }
}

std::optional<CacheEntry> CacheIndex::get(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    refreshFromBackendLocked(key);
    auto it = entries_.find(key);
    if (it == entries_.end()) return std::nullopt;
    return it->second;
}

void CacheIndex::remove(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (entries_.erase(key) > 0) markRemoved(key);
}

bool CacheIndex::has(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    refreshFromBackendLocked(key);
    return entries_.count(key) > 0;
}

void CacheIndex::touch(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        it->second.lastAccessedAt = nowMs();
        it->second.accessCount++;
        markDirty(key);
    }
}

void CacheIndex::touchWithDecay(const std::string& key, double lambda) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        auto& e = it->second;
        int64_t now = nowMs();
        double timeDelta = static_cast<double>(now - e.lastAccessedAt);
        double decayFactor = std::exp(-lambda * timeDelta);
        e.score = e.score * decayFactor + 1.0;
        e.accessCount++;
        e.lastAccessedAt = now;
        markDirty(key);
    }
}

void CacheIndex::pin(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        it->second.pinned = true;
        markDirty(key);
    }
}

void CacheIndex::unpin(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        it->second.pinned = false;
        markDirty(key);
    }
}

std::vector<CacheEntry> CacheIndex::getChunks(const std::string& parentKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<CacheEntry> result;
    for (const auto& [k, v] : entries_) {
        if (v.parentKey == parentKey) {
            result.push_back(v);
        }
    }
    std::sort(result.begin(), result.end(),
              [](const CacheEntry& a, const CacheEntry& b) {
                  return a.chunkIndex < b.chunkIndex;
              });
    return result;
}

void CacheIndex::removeChunks(const std::string& parentKey) {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<std::string> toRemove;
    for (const auto& [k, v] : entries_) {
        if (v.parentKey == parentKey) {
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
        if (v.parentKey.empty()) {
            result.push_back(v);
        }
    }
    return result;
}

int CacheIndex::getEntryCountTopLevel() const {
    std::lock_guard<std::mutex> lock(mutex_);
    int count = 0;
    for (const auto& [k, v] : entries_) {
        if (v.parentKey.empty()) count++;
    }
    return count;
}

CacheEntry CacheIndex::aggregateParent(const std::string& parentKey) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(parentKey);
    if (it == entries_.end()) return {};

    CacheEntry parent = it->second;
    int64_t totalCached = 0;
    int cachedChunks = 0;
    int64_t maxAccess = parent.lastAccessedAt;
    int64_t totalAccessCount = 0;
    double totalScore = 0.0;

    // Composite parents (HLS/DASH/byte-range) carry a packed chunk table rather
    // than child rows — aggregate from it so cachedBytes/recency/score reflect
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
        parent.cachedPercent = (parent.totalSize > 0)
            ? static_cast<double>(totalCached) / parent.totalSize * 100.0
            : 0.0;
        parent.lastAccessedAt = maxAccess;
        parent.accessCount = totalAccessCount;
        parent.score = totalScore;
        parent.complete = (parent.totalSize > 0 && totalCached >= parent.totalSize);
        return parent;
    }

    for (const auto& [k, v] : entries_) {
        if (v.parentKey == parentKey) {
            totalCached += v.cachedBytes;
            cachedChunks++;
            if (v.lastAccessedAt > maxAccess) maxAccess = v.lastAccessedAt;
            totalAccessCount += v.accessCount;
            totalScore += v.score;
        }
    }

    parent.cachedBytes = totalCached;
    parent.cachedPercent = (parent.totalSize > 0)
        ? static_cast<double>(totalCached) / parent.totalSize * 100.0
        : 0.0;
    parent.lastAccessedAt = maxAccess;
    parent.accessCount = totalAccessCount;
    parent.score = totalScore;
    parent.complete = (parent.totalSize > 0 && totalCached >= parent.totalSize);
    return parent;
}

bool CacheIndex::isChunkEntry(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it == entries_.end()) return false;
    return !it->second.parentKey.empty();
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

std::vector<std::string> CacheIndex::getLRUKeys(int count) const {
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
        result.push_back(sorted[i]->key);
    }
    return result;
}

std::vector<std::string> CacheIndex::getLFUKeys(int count) const {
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
        result.push_back(sorted[i]->key);
    }
    return result;
}

std::vector<std::string> CacheIndex::getDecayKeys(int count, double lambda,
                                                   double sizeWeight, double ageWeight) const {
    std::lock_guard<std::mutex> lock(mutex_);
    int64_t now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();

    struct Scored { std::string key; double score; };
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
        result.push_back(scored[i].key);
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
    // they fall through and are counted directly — as are plain leaf entries.
    std::unordered_set<std::string> parentsWithChildRows;
    for (const auto& [k, v] : entries_) {
        if (!v.parentKey.empty()) parentsWithChildRows.insert(v.parentKey);
    }
    int64_t total = 0;
    for (const auto& [k, v] : entries_) {
        if (v.parentKey.empty() && parentsWithChildRows.count(k)) continue;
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
    writeToDisk(/*fullSnapshot=*/true);
}

bool CacheIndex::hasChunkGranularityParents() const {
    std::lock_guard<std::mutex> lock(mutex_);
    if (chunkParentsStale_) {
        chunkParentsCached_ = false;
        for (const auto& [k, v] : entries_) {
            (void)k;
            if (v.parentKey.empty() && v.evictionGranularity == "chunk") {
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
            // Cooldown elapsed — try the backend again. If it throws, the catch
            // below suspends it for longer.
            queryPushdownRetryAt_ = 0;
            MC_DEBUG(log_, MC_LOG_EVENT_INDEX_PUSHDOWN_RETRY,
                     log::i64(MC_LOG_FIELD_COUNT, queryPushdownFailures_));
        }
    }
    // Freshness contract (§2.4): the backend must reflect every pending
    // mutation before it ranks. Delta flush — O(changed), no-op when clean.
    writeToDisk(/*fullSnapshot=*/false);
    try {
        // No index lock held around the backend query (it may be slow); raced
        // mutations are post-filtered by the caller against the live index.
        auto candidates = adapter_->evictionCandidates(descriptor, count, filters);
        {
            std::lock_guard<std::mutex> lock(mutex_);
            queryPushdownFailures_ = 0;  // recovered — next fault starts from the base delay
        }
        return candidates;
    } catch (const std::exception& e) {
        // Eviction still works while suspended, by ranking in memory over the
        // whole index — slower, and on a large cache noticeably so.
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

void CacheIndex::reconcileChunksLocked(const std::string& parentKey) {
    if (!granularChunks_) return;
    auto it = entries_.find(parentKey);
    if (it == entries_.end() || it->second.chunks.empty()) {
        // Parent removed, or no longer a composite — drop any chunk rows we own.
        auto sit = chunkShadow_.find(parentKey);
        if (sit != chunkShadow_.end()) {
            adapter_->removeChunks(parentKey);
            chunkShadow_.erase(sit);
        }
        return;
    }
    const auto& chunks = it->second.chunks;
    auto& shadow = chunkShadow_[parentKey];
    std::unordered_map<std::string, uint64_t> next;
    next.reserve(chunks.size());
    // Upsert added/changed chunk rows only (O(changed), not O(all)).
    for (const auto& [id, cm] : chunks) {
        uint64_t fp = chunkFingerprint(cm);
        auto sit = shadow.find(id);
        if (sit == shadow.end() || sit->second != fp)
            adapter_->putChunk(parentKey, id, chunkMetaToJson(cm).dump());
        next[id] = fp;
    }
    // Delete chunk rows whose member disappeared since the last flush.
    for (const auto& [id, fp] : shadow) {
        (void)fp;
        if (chunks.find(id) == chunks.end()) adapter_->removeChunk(parentKey, id);
    }
    shadow = std::move(next);
}

bool CacheIndex::snapshotEligibleLocked() const {
    // Tier-2 parents persist chunks-stripped (`entryToJson(v, false)`), so a
    // snapshot built from those records would silently lose every chunk table.
    if (granularChunks_) return false;
    // On a shared index another realm writes the same records; a snapshot we
    // trust on load would mask their creates, updates and deletes.
    if (coherence_.shared || coherence_.readThrough) return false;
    return true;
}

void CacheIndex::writeMetaLocked(bool withSnapshot) {
    nlohmann::json meta = {
        {"lastActiveAt", lastActiveAt_},
        {"format", "granular-v1"},
    };
    if (withSnapshot) {
        nlohmann::json arr = nlohmann::json::array();
        // `includeChunks=true` unconditionally: a snapshot has to round-trip on
        // its own, and snapshotEligibleLocked() has already excluded the
        // granular-chunk adapters whose records omit the table.
        for (const auto& [k, v] : entries_) {
            (void)k;
            arr.push_back(entryToJson(v, /*includeChunks=*/true));
        }
        meta["entries"] = std::move(arr);
        meta["snapshotValid"] = true;
        meta["snapshotAt"] = nowMs();
    }
    // Indented while it is just the two scalars — one tiny file, and the first
    // thing worth reading by hand when an index looks wrong. Carrying a
    // snapshot it is no longer tiny, so it serializes compact like the entry
    // records do, for the same reason.
    adapter_->putMeta(withSnapshot ? meta.dump() : meta.dump(2));
    snapshotValid_ = withSnapshot;
    metaDirty_ = false;
}

void CacheIndex::pruneRecordsLocked() {
    if (adapter_->clearEntries()) return;
    // No wholesale path: recover each key to remove it. The adapter hands back
    // opaque record JSON and (for the filesystem layout) an empty key, since the
    // filename is a hash — so the key comes from the record, as everywhere else.
    // A record too damaged to name is left behind; `load()` skips it anyway, and
    // the next checkpoint tries again.
    std::vector<std::string> keys;
    adapter_->iterate([&](std::string_view key, std::string_view recordJson) {
        if (!key.empty()) {
            keys.emplace_back(key);
            return;
        }
        auto j = nlohmann::json::parse(recordJson, nullptr, false);
        if (j.is_discarded() || !j.contains("key") || !j["key"].is_string()) return;
        keys.push_back(j["key"].get<std::string>());
    });
    for (const auto& k : keys) adapter_->removeEntry(k);
}

void CacheIndex::writeToDisk(bool fullSnapshot) {
    std::lock_guard<std::mutex> lock(mutex_);

    // On a tier-2 (granularChunks) adapter the parent record is stored WITHOUT
    // its packed chunk table; chunks are reconciled into their own rows below.
    const bool packChunks = !granularChunks_;
    const bool checkpointing = snapshotEligibleLocked();

    // A removal cannot be expressed as a delta once the snapshot is the base
    // store: deleting the record leaves nothing on disk to say "gone", so the
    // key would come back from the snapshot on the next load. Promoting the
    // flush rewrites the snapshot without it, which is the alternative to
    // inventing tombstones. Deciding it here rather than at the call sites makes
    // it impossible to miss one — every removal reaches `removedKeys_` through
    // `markRemoved`, and every flush passes through this line.
    if (!fullSnapshot && checkpointing && !removedKeys_.empty()) fullSnapshot = true;

    // Not checkpointing (shared realm, read-through, or a tier-2 adapter) but a
    // snapshot is on disk from a run that was: retract it. Nothing will maintain
    // it now, and leaving it would offer a stale base to some later eligible
    // reader. Dropping `entries` rather than only clearing the flag reclaims the
    // space too, for the same single write.
    if (!fullSnapshot && !checkpointing && snapshotValid_) {
        writeMetaLocked(/*withSnapshot=*/false);
    }

    // Entry records serialize compact (`dump()`, not `dump(2)`): nothing reads
    // them by eye, and indentation is paid on every write and every parse of
    // every record — worst on a packed chunk table, which is the largest and
    // most-rewritten payload here. The chunk rows below were already compact,
    // so this makes the two agree. Whitespace-only, so an index written by an
    // older build still loads and vice versa; no migration, no format bump.
    // The meta doc keeps its indentation — one tiny file, and the first thing
    // worth reading by hand when an index looks wrong.

    if (fullSnapshot && checkpointing) {
        // ── Checkpoint ──────────────────────────────────────────────────────
        // Three steps, in this order for crash-safety.
        //
        // 1. Settle the tail. Every record still on disk was written by an
        //    earlier flush, so it matches entries_ EXCEPT for keys dirtied
        //    since; writing those makes the whole on-disk set agree with
        //    memory. Removals go too, so nothing survives that the snapshot
        //    will not describe. O(changed), not O(all) — after the previous
        //    checkpoint there is nothing else there.
        for (const auto& k : dirtyKeys_) {
            auto it = entries_.find(k);
            if (it != entries_.end()) adapter_->putEntry(k, entryToJson(it->second, true).dump());
        }
        for (const auto& k : removedKeys_) adapter_->removeEntry(k);

        // 2. Publish the snapshot. It is a superset of everything on disk, so
        //    from here the records are redundant rather than authoritative.
        writeMetaLocked(/*withSnapshot=*/true);

        // 3. Reclaim. Deliberately last: an interruption here leaves records
        //    that step 1 made identical to the snapshot they would be overlaid
        //    on, so the load result is the same either way. That is what makes
        //    dropping the authoritative copy safe — this step can fail, be
        //    interrupted, or be skipped entirely and only cost disk.
        pruneRecordsLocked();

        dirtyKeys_.clear();
        removedKeys_.clear();
        return;
    }

    if (fullSnapshot) {
        // Author the store to exactly mirror entries_ (old whole-blob
        // semantics): write every entry, then prune any record the adapter
        // still holds that is no longer present in memory.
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
                if (valid.count(e.key) == 0) orphans.push_back(e.key);
            } catch (...) {
                // Left in place — a future put with the same key overwrites it.
                // Until then it is a row nothing can read and nothing reclaims.
                MC_WARN(log_, MC_LOG_EVENT_INDEX_RECORD_SKIPPED, log::reason("unparseable-on-snapshot"));
            }
        });
        for (const auto& k : orphans) {
            adapter_->removeEntry(k);
            if (granularChunks_) reconcileChunksLocked(k);  // drops orphaned chunk rows
        }
        // Sweep any stray chunk rows whose parent/member is gone (e.g. left by a
        // crash before the shadow caught up). O(chunk rows), full-snapshot only.
        if (granularChunks_) {
            std::vector<std::pair<std::string, std::string>> chunkOrphans;
            adapter_->iterateChunks([&](std::string_view p, std::string_view id,
                                        std::string_view) {
                auto pit = entries_.find(std::string(p));
                if (pit == entries_.end() ||
                    pit->second.chunks.find(std::string(id)) == pit->second.chunks.end())
                    chunkOrphans.emplace_back(std::string(p), std::string(id));
            });
            for (const auto& [p, id] : chunkOrphans) adapter_->removeChunk(p, id);
        }
    } else {
        // Coalesced delta: write only what changed since the last flush.
        for (const auto& k : dirtyKeys_) {
            auto it = entries_.find(k);
            if (it != entries_.end()) {
                adapter_->putEntry(k, entryToJson(it->second, packChunks).dump());
                if (granularChunks_) reconcileChunksLocked(k);
            }
        }
        for (const auto& k : removedKeys_) {
            adapter_->removeEntry(k);
            if (granularChunks_) reconcileChunksLocked(k);
        }
    }

    dirtyKeys_.clear();
    removedKeys_.clear();

    // Reached only when NOT checkpointing (the checkpoint returned above), so
    // the records are authoritative and no snapshot is written.
    if (fullSnapshot || metaDirty_) writeMetaLocked(/*withSnapshot=*/false);
}

void CacheIndex::setPersistConfig(const IndexPersistConfig& cfg) {
    std::lock_guard<std::mutex> lk(schedMutex_);
    persistConfig_ = cfg;
}

void CacheIndex::schedulePersist() {
    // Through mode (design §9.6 / persistence doc §5): every mutation writes
    // its dirty record(s) immediately — O(changed) on the caller thread, no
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
    if (through) {
        writeToDisk(/*fullSnapshot=*/false);
        return;
    }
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
        writeToDisk(/*fullSnapshot=*/false);
        lk.lock();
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
    if (pending) writeToDisk(/*fullSnapshot=*/false);
}

void CacheIndex::load() {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto startedAt = std::chrono::steady_clock::now();
    int skipped = 0;

    entries_.clear();
    dirtyKeys_.clear();
    removedKeys_.clear();
    chunkShadow_.clear();
    lastReadAt_.clear();
    chunkParentsStale_ = true;

    // Meta doc (lastActiveAt). The `entries` array it may carry is read for two
    // different reasons that happen to share a format: our own checkpoint
    // snapshot (§A of the design), and the legacy monolithic layout written by
    // builds predating per-entry records. Only the former sets `snapshotValid`.
    //
    // Both are a *base* that the per-entry records overlay, so the array is read
    // first and the walk below writes over it. For a checkpoint that ordering is
    // the design — the records are the tail of changes since it was written. For
    // the legacy layout it is simply correct: such a doc says nothing about
    // whether per-entry records exist alongside it.
    //
    // A snapshot is ignored outright when we are not eligible to checkpoint. It
    // would then be unmaintained, and a key another realm deleted would have no
    // record to contradict it and so resurrect from the base.
    const bool eligible = snapshotEligibleLocked();
    bool snapshotOnDisk = false;
    if (auto meta = adapter_->getMeta()) {
        try {
            auto j = nlohmann::json::parse(*meta, nullptr, false);
            // Staged, then committed only once the whole array has parsed. A
            // record that throws half way through would otherwise leave the
            // entries before it in memory: with `snapshotValid` then unusable we
            // fall through to the walk, which overlays what it finds but cannot
            // know to *remove* the strays — phantom entries describing bytes no
            // payload backs, counted against the budget forever.
            std::vector<CacheEntry> staged;
            if (j.is_array()) {
                for (const auto& item : j) staged.push_back(jsonToEntry(item));
            } else if (j.is_object()) {
                if (j.contains("lastActiveAt")) {
                    lastActiveAt_ = j["lastActiveAt"].get<int64_t>();
                }
                if (j.contains("entries") && j["entries"].is_array()) {
                    // Tracked even when unusable, so the next flush still
                    // retracts the stale array from disk.
                    snapshotOnDisk = j.value("snapshotValid", false);
                    if (!snapshotOnDisk || eligible) {
                        for (const auto& item : j["entries"]) staged.push_back(jsonToEntry(item));
                    }
                }
            }
            for (auto& e : staged) {
                std::string key = e.key;
                entries_[std::move(key)] = std::move(e);
            }
        } catch (const std::exception& e) {
            snapshotOnDisk = false;
            // Starting fresh here loses `lastActiveAt`, which is what the idle
            // decay sweep reads — so a corrupt meta doc silently changes
            // eviction behaviour on the next run.
            MC_WARN(log_, MC_LOG_EVENT_STORAGE_CORRUPT, log::reason("index-meta"),
                    log::str(MC_LOG_FIELD_ERROR, e.what()));
        }
    }

    // Per-entry records, overlaid on whatever the meta doc supplied. The adapter
    // yields opaque record JSON; the core owns parsing and derives the key from
    // the parsed record.
    //
    // After a checkpoint this is the tail of changes since it was written, and
    // right after one it is empty — so the walk costs a directory listing and no
    // file opens. Records left behind by an interrupted prune are re-read here
    // and overlay values identical to the snapshot's, which is why interrupting
    // it is harmless.
    const bool fromSnapshot = snapshotOnDisk && eligible;
    snapshotValid_ = snapshotOnDisk;
    adapter_->iterate([&](std::string_view, std::string_view recordJson) {
        auto j = nlohmann::json::parse(recordJson, nullptr, false);
        if (j.is_discarded()) {
            // Skipping is right — one bad record must not cost the whole index
            // — but the bytes it described are now unreachable and unaccounted,
            // so the cache is over budget by an amount nothing can see.
            ++skipped;
            return;
        }
        try {
            CacheEntry e = jsonToEntry(j);
            entries_[e.key] = std::move(e);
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

    // `mode` distinguishes the one-read snapshot path from the per-entry walk,
    // so the thing this optimisation exists for is visible in the field rather
    // than inferred from a duration.
    MC_INFO(log_, MC_LOG_EVENT_INDEX_LOADED,
            log::i64(MC_LOG_FIELD_ENTRY_COUNT, static_cast<int64_t>(entries_.size())),
            log::str(MC_LOG_FIELD_MODE, fromSnapshot ? "snapshot" : "scan"),
            log::i64(MC_LOG_FIELD_DURATION_MS,
                     std::chrono::duration_cast<std::chrono::milliseconds>(
                         std::chrono::steady_clock::now() - startedAt)
                         .count()));
}

}  // namespace mediacache
