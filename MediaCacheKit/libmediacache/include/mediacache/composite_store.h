#pragma once
#include "range_store.h"
#include <string>
#include <vector>
#include <optional>
#include <cstdint>
#include <memory>
#include <mutex>
#include <unordered_map>

namespace mediacache {

/**
 * Composite entries + members — the native mirror of the web `composite.ts`
 * "one cache entry, many parts" primitive that underpins HLS/DASH caching and
 * byte-range `get()`.
 *
 * Two layers, both built on the existing {@link RangeStore} (Layer 1), so every
 * storage shape (Sparse / Segmented) works unchanged:
 *
 * - **Layer 1 — offset-addressed chunks:** already `RangeStore`
 *   (`writeRange` / `readRange` / `getRangeMap` / `deleteRange`). Presence is the
 *   `RangeMap`. Nothing new here.
 * - **Layer 2 — members (id-addressed):** a thin allocator + member map
 *   (`id -> {offset,len,ttl?}`) on top of Layer 1. A member's first write
 *   appends at the parent's `nextOffset`; presence is **derived from Layer-1
 *   coverage** (no second source of truth) so evicting a member's bytes simply
 *   makes it `present:false`. The member map is the *only* new persisted
 *   structure (sidecar `name = "members"`, schema identical to the web
 *   `${parentKey}:members` entry).
 *
 * The member-map mutation (read -> allocate -> persist -> write bytes) is
 * serialised per parent by a per-parent mutex so concurrent/seeked fetches
 * can't collide on the append cursor — mirroring the JS `withLock`.
 */

/** One member's slot within the parent's synthetic offset space. */
struct MemberRecord {
    int64_t offset = 0;
    int64_t len = 0;
    int64_t ttl = -1;  ///< Per-member TTL in seconds; -1 = unset.
};

/** A member's listing entry — presence derived from the RangeMap. */
struct MemberInfo {
    std::string id;
    int64_t offset = 0;
    int64_t len = 0;
    bool present = false;
};

/** Per-parent member map, persisted at the `"members"` sidecar. */
struct MemberMap {
    int64_t nextOffset = 0;  ///< Atomic append cursor (reload-safe).
    std::unordered_map<std::string, MemberRecord> members;
};

/**
 * Layer-2 member manager over a shared {@link RangeStore}. One instance per
 * cache; the per-parent lock registry is shared across every call for the same
 * parent key so the offset allocator stays atomic regardless of concurrency.
 */
class CompositeStore {
public:
    explicit CompositeStore(RangeStore& store);

    /**
     * Append or re-write a member's bytes. First write of `memberId` (or a
     * size change) allocates a fresh appended slot at the parent's `nextOffset`;
     * re-writes of the same size reuse the slot. `ttlSec >= 0` records a
     * per-member TTL. Allocate + persist + byte write run under the per-parent
     * lock.
     */
    void writeMember(const std::string& parentKey, const std::string& memberId,
                     const uint8_t* data, size_t len, int64_t ttlSec = -1);

    /** Read a member's bytes, or nullopt if unknown or not fully present. */
    std::optional<std::vector<uint8_t>> readMember(const std::string& parentKey,
                                                   const std::string& memberId);

    /** True iff the member is known AND the RangeMap fully covers its slot. */
    bool hasMember(const std::string& parentKey, const std::string& memberId);

    /** All known members with presence derived from current Layer-1 coverage. */
    std::vector<MemberInfo> listMembers(const std::string& parentKey);

    /**
     * Drop a member's bytes (`deleteRange` of its slot). The slot record is
     * retained so the member simply becomes `present:false` (matching web); in
     * Segmented mode this reclaims real disk for the now-empty segments.
     */
    void evictMember(const std::string& parentKey, const std::string& memberId);

    /** Member-id convention shared with web: `"<url>#<start>-<end>"`. */
    static std::string byteRangeMemberId(const std::string& url, int64_t start,
                                         int64_t end);

private:
    RangeStore& store_;

    // Registry of per-parent locks, guarded by registryMutex_. Shared across
    // every call so the append cursor for a parent serialises globally.
    std::mutex registryMutex_;
    std::unordered_map<std::string, std::shared_ptr<std::mutex>> parentLocks_;

    std::shared_ptr<std::mutex> lockFor(const std::string& parentKey);

    MemberMap loadMemberMap(const std::string& parentKey);
    void saveMemberMap(const std::string& parentKey, const MemberMap& map);
};

}  // namespace mediacache
