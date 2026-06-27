#include <mediacache/cache_index.h>
#include <nlohmann/json.hpp>
#include <fstream>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <filesystem>
#include <sys/stat.h>

namespace mediacache {

static bool mkdirs_ci(const std::string& path) {
    if (path.empty() || path[0] != '/') return false;
    std::string built;
    built.reserve(path.size());
    for (size_t i = 0; i < path.size(); ++i) {
        built += path[i];
        if (path[i] == '/' || i == path.size() - 1) {
            struct stat st;
            if (::stat(built.c_str(), &st) == 0) {
                if (!S_ISDIR(st.st_mode)) return false;
                continue;
            }
            if (::mkdir(built.c_str(), 0755) != 0 && errno != EEXIST) return false;
        }
    }
    return true;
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
    for (const auto& [code, sp] : r.perStatusCode) {
        psc[std::to_string(code)] = {
            {"retry", sp.retry},
            {"backoffMs", sp.backoffMs},
            {"maxRetries", sp.maxRetries},
        };
    }
    return {
        {"enabled", r.enabled},
        {"maxRetries", r.maxRetries},
        {"backoff", backoffToString(r.backoff)},
        {"backoffDelay", r.backoffDelayMs},
        {"maxBackoffDelay", r.maxBackoffDelayMs},
        {"backoffJitter", r.backoffJitter},
        {"retryOnReconnect", r.retryOnReconnect},
        {"reconnectWaitMs", r.reconnectWaitMs},
        {"maxReconnectRetries", r.maxReconnectRetries},
        {"perStatusCode", psc},
    };
}

static RetryPolicy retryFromJson(const nlohmann::json& j) {
    RetryPolicy r;
    if (j.contains("enabled") && j["enabled"].is_boolean()) r.enabled = j["enabled"].get<bool>();
    if (j.contains("maxRetries") && j["maxRetries"].is_number_integer()) r.maxRetries = j["maxRetries"].get<int>();
    if (j.contains("backoff") && j["backoff"].is_string()) r.backoff = backoffFromString(j["backoff"].get<std::string>());
    if (j.contains("backoffDelay") && j["backoffDelay"].is_number()) r.backoffDelayMs = j["backoffDelay"].get<int64_t>();
    if (j.contains("maxBackoffDelay") && j["maxBackoffDelay"].is_number()) r.maxBackoffDelayMs = j["maxBackoffDelay"].get<int64_t>();
    if (j.contains("backoffJitter") && j["backoffJitter"].is_number()) r.backoffJitter = j["backoffJitter"].get<double>();
    if (j.contains("retryOnReconnect") && j["retryOnReconnect"].is_boolean()) r.retryOnReconnect = j["retryOnReconnect"].get<bool>();
    if (j.contains("reconnectWaitMs") && j["reconnectWaitMs"].is_number()) r.reconnectWaitMs = j["reconnectWaitMs"].get<int64_t>();
    if (j.contains("maxReconnectRetries") && j["maxReconnectRetries"].is_number_integer()) r.maxReconnectRetries = j["maxReconnectRetries"].get<int>();
    if (j.contains("perStatusCode") && j["perStatusCode"].is_object()) {
        for (auto it = j["perStatusCode"].begin(); it != j["perStatusCode"].end(); ++it) {
            int code = 0;
            try { code = std::stoi(it.key()); } catch (...) { continue; }
            if (!it.value().is_object()) continue;
            StatusCodeRetryPolicy sp;
            if (it.value().contains("retry") && it.value()["retry"].is_boolean()) sp.retry = it.value()["retry"].get<bool>();
            if (it.value().contains("backoffMs") && it.value()["backoffMs"].is_number()) sp.backoffMs = it.value()["backoffMs"].get<int64_t>();
            if (it.value().contains("maxRetries") && it.value()["maxRetries"].is_number_integer()) sp.maxRetries = it.value()["maxRetries"].get<int>();
            r.perStatusCode[code] = sp;
        }
    }
    return r;
}

nlohmann::json entryToJson(const CacheEntry& e) {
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
    if (e.retry.has_value()) j["retry"] = retryToJson(*e.retry);
    if (!e.requestHeaders.empty()) j["requestHeaders"] = e.requestHeaders;
    // Packed chunk table (design §6). Compact keys; omit defaults to stay lean
    // and forward/backward compatible with readers that don't know "chunks".
    if (!e.chunks.empty()) {
        nlohmann::json ch = nlohmann::json::object();
        for (const auto& [id, c] : e.chunks) {
            nlohmann::json o = {
                {"o",  c.offset},
                {"l",  c.length},
                {"at", c.lastAccessedAt},
                {"n",  c.accessCount},
            };
            if (c.score != 0.0)   o["s"]   = c.score;
            if (c.ttl >= 0)       o["ttl"] = c.ttl;
            if (c.createdAt != 0) o["ct"]  = c.createdAt;
            ch[id] = std::move(o);
        }
        j["chunks"] = std::move(ch);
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
    if (j.contains("evictionGranularity")) e.evictionGranularity = j["evictionGranularity"].get<std::string>();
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
    if (j.contains("retry") && j["retry"].is_object()) e.retry = retryFromJson(j["retry"]);
    if (j.contains("requestHeaders") && j["requestHeaders"].is_object()) {
        e.requestHeaders = j["requestHeaders"].get<std::unordered_map<std::string, std::string>>();
    }
    if (j.contains("chunks") && j["chunks"].is_object()) {
        for (auto& [id, o] : j["chunks"].items()) {
            ChunkMeta c;
            if (o.contains("o"))   c.offset         = o["o"].get<int64_t>();
            if (o.contains("l"))   c.length         = o["l"].get<int64_t>();
            if (o.contains("at"))  c.lastAccessedAt = o["at"].get<int64_t>();
            if (o.contains("n"))   c.accessCount    = o["n"].get<int64_t>();
            if (o.contains("s"))   c.score          = o["s"].get<double>();
            if (o.contains("ttl")) c.ttl            = o["ttl"].get<int64_t>();
            if (o.contains("ct"))  c.createdAt      = o["ct"].get<int64_t>();
            e.chunks[id] = c;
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

}  // namespace

CacheIndex::CacheIndex(const std::string& indexFilePath)
    : indexFilePath_(indexFilePath) {}

void CacheIndex::put(const CacheEntry& entry) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(entry.key);
    if (it != entries_.end()) {
        bool wasPinned = it->second.pinned;
        it->second = entry;
        if (wasPinned) it->second.pinned = true;
    } else {
        entries_[entry.key] = entry;
    }
}

std::optional<CacheEntry> CacheIndex::get(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it == entries_.end()) return std::nullopt;
    return it->second;
}

void CacheIndex::remove(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    entries_.erase(key);
}

bool CacheIndex::has(const std::string& key) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return entries_.count(key) > 0;
}

void CacheIndex::touch(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        it->second.lastAccessedAt = nowMs();
        it->second.accessCount++;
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
    }
}

void CacheIndex::pin(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        it->second.pinned = true;
    }
}

void CacheIndex::unpin(const std::string& key) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = entries_.find(key);
    if (it != entries_.end()) {
        it->second.pinned = false;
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
}

int64_t CacheIndex::getTotalCachedSize() const {
    std::lock_guard<std::mutex> lock(mutex_);
    int64_t total = 0;
    for (const auto& [k, v] : entries_) {
        total += v.cachedBytes;
    }
    return total;
}

int CacheIndex::getEntryCount() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return static_cast<int>(entries_.size());
}

void CacheIndex::persist() {
    std::lock_guard<std::mutex> lock(mutex_);

    auto parentDir = std::filesystem::path(indexFilePath_).parent_path();
    if (!parentDir.empty()) {
        mkdirs_ci(parentDir.string());
    }

    nlohmann::json entriesArr = nlohmann::json::array();
    for (const auto& [k, v] : entries_) {
        entriesArr.push_back(entryToJson(v));
    }

    nlohmann::json j = {
        {"lastActiveAt", lastActiveAt_},
        {"entries", entriesArr},
    };

    std::ofstream out(indexFilePath_);
    out << j.dump(2);
}

void CacheIndex::load() {
    std::lock_guard<std::mutex> lock(mutex_);

    if (!std::filesystem::exists(indexFilePath_)) return;

    std::ifstream in(indexFilePath_);
    if (!in.good()) return;

    nlohmann::json j;
    in >> j;

    entries_.clear();

    if (j.is_array()) {
        // Legacy format: plain array of entries
        for (const auto& item : j) {
            CacheEntry e = jsonToEntry(item);
            entries_[e.key] = std::move(e);
        }
    } else if (j.is_object()) {
        if (j.contains("lastActiveAt")) {
            lastActiveAt_ = j["lastActiveAt"].get<int64_t>();
        }
        if (j.contains("entries") && j["entries"].is_array()) {
            for (const auto& item : j["entries"]) {
                CacheEntry e = jsonToEntry(item);
                entries_[e.key] = std::move(e);
            }
        }
    }
}

}  // namespace mediacache
