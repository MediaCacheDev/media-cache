#pragma once

// `mc_policy_entry_t`, the C view of a `CacheEntry`, for the shims that hand
// entries to a host: eviction policies and cache strategies.

#include <mediacache/cache_index.h>
#include <mediacache/mediacache_ext.h>

#include <string>
#include <string_view>
#include <vector>

namespace mediacache::ext {

inline mc_str_t borrowed(std::string_view s) { return mc_str_t{s.data(), s.size()}; }

// The entry as a host sees it. `str` decides whether its strings are
// borrowed or copied into a call.
template <typename Str>
mc_policy_entry_t viewOf(std::string_view key, const CacheEntry& entry, const mc_str_t* tags,
                         Str&& str) {
    mc_policy_entry_t view{};
    view.key = str(key);
    view.url = str(entry.url);
    view.parent_key = str(entry.parentCacheKey);
    view.tags = tags;
    view.tag_count = entry.tags.size();
    view.total_size = entry.totalSize;
    view.cached_bytes = entry.cachedBytes;
    view.created_at = entry.createdAt;
    view.last_accessed_at = entry.lastAccessedAt;
    view.expires_at = entry.expiresAt;
    view.access_count = entry.accessCount;
    view.score = entry.score;
    view.pinned = entry.pinned ? 1 : 0;
    view.complete = entry.complete ? 1 : 0;
    view.stale = entry.stale ? 1 : 0;
    return view;
}

inline std::vector<mc_str_t> tagsOf(const CacheEntry& entry) {
    std::vector<mc_str_t> tags;
    tags.reserve(entry.tags.size());
    for (const std::string& tag : entry.tags) tags.push_back(borrowed(tag));
    return tags;
}

}  // namespace mediacache::ext
