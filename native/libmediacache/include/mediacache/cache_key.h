#pragma once
#include <string>
#include <cstdint>

namespace mediacache {

// Normalizes a URL for use as a cache key.
// By default strips query parameters and fragments to avoid leaking signed tokens.
// When includeQueryString is true, preserves query params (sorted for stability).
// Matches the JS normalizeUrl() in packages/media-cache/src/cache-key.ts.
std::string normalizeUrl(const std::string& url, bool includeQueryString = false);

// FNV-1a 64-bit hash — deterministic across all platforms/compilers.
uint64_t fnv1a64(const std::string& str);

}  // namespace mediacache
