#pragma once
#include <mediacache/strategy_engine.h>
#include <string>
#include <cstdint>

namespace mediacache {

constexpr int64_t SIGNED_URL_REFRESH_BUFFER_MS = 30'000;

// Extract expiry (epoch ms) from known signed URL query string formats.
// Supports AWS S3, GCS, Azure Blob SAS, Cloudflare/generic.
// Returns 0 if no recognizable expiry params are found.
int64_t parseSignedUrlExpiry(const std::string& url);

// If resolved.expiresAt is non-zero, uses it directly.
// Otherwise falls back to parseSignedUrlExpiry(resolved.url).
SignedUrlResult normalizeSignedUrlResult(const SignedUrlResult& resolved);

// True if the signed URL has expired or is within the 30s refresh buffer.
bool isSignedUrlExpired(int64_t expiresAtMs);

}  // namespace mediacache
