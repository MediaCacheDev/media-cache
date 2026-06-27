#include <mediacache/composite_store.h>
#include <nlohmann/json.hpp>
#include <fstream>
#include <sstream>

namespace mediacache {

namespace {
/** Sidecar name for the persisted member map (web suffix `:members`). */
constexpr const char* kMembersSidecar = "members";
}  // namespace

CompositeStore::CompositeStore(RangeStore& store) : store_(store) {}

std::string CompositeStore::byteRangeMemberId(const std::string& url,
                                              int64_t start, int64_t end) {
    return url + "#" + std::to_string(start) + "-" + std::to_string(end);
}

std::shared_ptr<std::mutex> CompositeStore::lockFor(const std::string& parentKey) {
    std::lock_guard<std::mutex> guard(registryMutex_);
    auto it = parentLocks_.find(parentKey);
    if (it != parentLocks_.end()) return it->second;
    auto m = std::make_shared<std::mutex>();
    parentLocks_[parentKey] = m;
    return m;
}

MemberMap CompositeStore::loadMemberMap(const std::string& parentKey) {
    MemberMap map;
    auto path = store_.metadataPath(parentKey, kMembersSidecar);
    std::ifstream file(path);
    if (!file) return map;

    std::string content((std::istreambuf_iterator<char>(file)),
                        std::istreambuf_iterator<char>());
    auto j = nlohmann::json::parse(content, nullptr, false);
    if (j.is_discarded()) return map;  // corrupt -> start fresh, like web

    if (j.contains("nextOffset") && j["nextOffset"].is_number_integer()) {
        map.nextOffset = j["nextOffset"].get<int64_t>();
    }
    if (j.contains("members") && j["members"].is_object()) {
        for (auto& [id, rec] : j["members"].items()) {
            MemberRecord r;
            if (rec.contains("offset") && rec["offset"].is_number_integer())
                r.offset = rec["offset"].get<int64_t>();
            if (rec.contains("len") && rec["len"].is_number_integer())
                r.len = rec["len"].get<int64_t>();
            if (rec.contains("ttl") && rec["ttl"].is_number_integer())
                r.ttl = rec["ttl"].get<int64_t>();
            map.members[id] = r;
        }
    }
    return map;
}

void CompositeStore::saveMemberMap(const std::string& parentKey,
                                   const MemberMap& map) {
    nlohmann::json j;
    j["nextOffset"] = map.nextOffset;
    nlohmann::json members = nlohmann::json::object();
    for (const auto& [id, rec] : map.members) {
        nlohmann::json r;
        r["offset"] = rec.offset;
        r["len"] = rec.len;
        // Omit ttl when unset so the schema matches the web optional `ttl?`.
        if (rec.ttl >= 0) r["ttl"] = rec.ttl;
        members[id] = r;
    }
    j["members"] = members;

    auto path = store_.metadataPath(parentKey, kMembersSidecar);
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    std::ofstream file(path);
    file << j.dump(2);
}

void CompositeStore::writeMember(const std::string& parentKey,
                                 const std::string& memberId,
                                 const uint8_t* data, size_t len,
                                 int64_t ttlSec) {
    auto lock = lockFor(parentKey);
    std::lock_guard<std::mutex> guard(*lock);

    MemberMap map = loadMemberMap(parentKey);
    auto it = map.members.find(memberId);
    int64_t signedLen = static_cast<int64_t>(len);

    // First write (or a size change) allocates a fresh appended slot.
    if (it == map.members.end() || it->second.len != signedLen) {
        MemberRecord r;
        r.offset = map.nextOffset;
        r.len = signedLen;
        map.nextOffset += signedLen;
        map.members[memberId] = r;
        it = map.members.find(memberId);
    }
    if (ttlSec >= 0) it->second.ttl = ttlSec;

    MemberRecord rec = it->second;
    saveMemberMap(parentKey, map);

    // Byte write + index persist inside the same critical section: the member
    // cursor and the RangeStore manifest are both read-modify-write, so
    // concurrent/seeked writes to the same parent must serialise on both.
    store_.writeRange(parentKey, rec.offset, data, len);
    store_.persistIndex(parentKey);

    // Keep the parent CacheEntry's cachedBytes + packed chunk table in step with
    // Layer-1 coverage so the composite is visible to the eviction budget (§8.1).
    // A no-op until the parent entry is registered (first member seeds the table
    // via onParentEstablished → applyVideoParentEntry).
    if (onCoverageChanged_)
        onCoverageChanged_(parentKey, {memberId, rec.offset, rec.len, false});
}

std::optional<std::vector<uint8_t>> CompositeStore::readMember(
    const std::string& parentKey, const std::string& memberId) {
    MemberMap map = loadMemberMap(parentKey);
    auto it = map.members.find(memberId);
    if (it == map.members.end()) return std::nullopt;
    const MemberRecord& rec = it->second;
    return store_.readRange(parentKey, rec.offset, rec.offset + rec.len);
}

bool CompositeStore::hasMember(const std::string& parentKey,
                               const std::string& memberId) {
    MemberMap map = loadMemberMap(parentKey);
    auto it = map.members.find(memberId);
    if (it == map.members.end()) return false;
    const MemberRecord& rec = it->second;
    return store_.getRangeMap(parentKey).contains(rec.offset, rec.offset + rec.len);
}

std::vector<MemberInfo> CompositeStore::listMembers(const std::string& parentKey) {
    MemberMap map = loadMemberMap(parentKey);
    RangeMap coverage = store_.getRangeMap(parentKey);
    std::vector<MemberInfo> out;
    out.reserve(map.members.size());
    for (const auto& [id, rec] : map.members) {
        MemberInfo info;
        info.id = id;
        info.offset = rec.offset;
        info.len = rec.len;
        info.present = coverage.contains(rec.offset, rec.offset + rec.len);
        out.push_back(std::move(info));
    }
    return out;
}

void CompositeStore::evictMember(const std::string& parentKey,
                                 const std::string& memberId) {
    auto lock = lockFor(parentKey);
    std::lock_guard<std::mutex> guard(*lock);

    MemberMap map = loadMemberMap(parentKey);
    auto it = map.members.find(memberId);
    if (it == map.members.end()) return;
    const MemberRecord& rec = it->second;
    // Drop the bytes only; keep the slot so the member becomes present:false
    // (matching web). deleteRange reclaims real disk in Segmented mode.
    CoverageChange change{memberId, rec.offset, rec.len, true};
    store_.deleteRange(parentKey, rec.offset, rec.offset + rec.len);
    store_.persistIndex(parentKey);

    if (onCoverageChanged_) onCoverageChanged_(parentKey, change);
}

}  // namespace mediacache
