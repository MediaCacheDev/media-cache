#pragma once
#include <string>
#include <cstdint>
#include <vector>

namespace mediacache {

/// Compute SHA-256 hash of a byte buffer.
/// Returns raw 32-byte hash.
std::vector<uint8_t> sha256(const uint8_t* data, size_t len);

/// Compute SHA-256 hash of a file at the given path.
/// Returns raw 32-byte hash, or empty on error.
std::vector<uint8_t> sha256File(const std::string& path);

/// Encode raw bytes as base64.
std::string base64Encode(const std::vector<uint8_t>& data);

/// Verify a Subresource Integrity hash (e.g. "sha256-BASE64HASH") against file data.
/// Returns true if the hash matches, false otherwise.
/// Returns true if expectedSRI is empty (no verification requested).
bool verifyIntegrity(const std::string& filePath, const std::string& expectedSRI);

}  // namespace mediacache
