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

nlohmann::json entryToJson(const CacheEntry& e) {
    return {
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
