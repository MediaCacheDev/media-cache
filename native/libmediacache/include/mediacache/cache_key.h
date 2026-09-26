#pragma once
#include <string>
#include <cstdint>

namespace mediacache {

// Normalizes a URL for use as a cache key.
// By default strips query parameters and fragments to avoid leaking signed tokens.
// When includeQueryString is true, preserves query params (sorted for stability).
// The key is the URL as a browser would send it (scheme and host lowercased,
// default port and userinfo dropped, dot segments resolved, only what the URL
// standard encodes percent-encoded), with the query pieces sorted by name and
// otherwise left alone. Anything that isn't scheme://..., or that the standard
// rejects, comes back unchanged. Kept step for step with normalizeUrl() in
// js/core/src/cache-key.ts and dart/media_cache/lib/src/cache_key.dart;
// conformance/cache-keys.json holds the cases all three must agree on.
std::string normalizeUrl(const std::string& url, bool includeQueryString = false);

// FNV-1a 64-bit hash - deterministic across all platforms/compilers.
uint64_t fnv1a64(const std::string& str);

}  // namespace mediacache
