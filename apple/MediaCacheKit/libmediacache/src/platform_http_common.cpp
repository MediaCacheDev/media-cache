// Platform-agnostic helpers shared by every PlatformHttp implementation
// (URLSession on Apple, OkHttp on Android, libcurl on POSIX, the in-memory
// mock under test). Kept in its own translation unit so it's linked into
// every build flavour — production xcframework, AAR, gtest binary — even
// the ones that exclude `platform_http_mock.cpp` (test-only code) and
// `platform_http_curl.cpp` (`MC_HAS_CURL`-gated).
//
// The functions perform case-insensitive lookups against a header map
// returned by the platform layer. HTTP/1.1 (RFC 7230 §3.2) defines field
// names as case-insensitive but real adapters disagree on canonical
// casing — CFNetwork lowercases, OkHttp/H2 lowercases, NSURLSession
// preserves whatever the server sent. Doing a single `headers.find(k)`
// in caller code therefore loses headers depending on the stack. These
// helpers paper over that with a three-tier fast path.

#include <mediacache/platform_http.h>
#include <algorithm>
#include <cctype>

namespace mediacache {

namespace {
inline std::string toLowerAscii(const std::string& s) {
    std::string out;
    out.resize(s.size());
    std::transform(s.begin(), s.end(), out.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return out;
}
}  // namespace

std::optional<std::string> findHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name) {
    // Fast path: exact match (free O(1) hit when the caller's casing
    // already matches what the adapter put in the map).
    auto it = headers.find(name);
    if (it != headers.end()) return it->second;

    // Second-fastest path: lowercase (CFNetwork, OkHttp/H2 often lowercase).
    std::string lower = toLowerAscii(name);
    if (lower != name) {
        it = headers.find(lower);
        if (it != headers.end()) return it->second;
    }

    // Slow path: scan + per-key tolower. O(N) but `headers` is tiny in
    // practice (≲ 20 entries on a typical response).
    for (const auto& [k, v] : headers) {
        if (k.size() != lower.size()) continue;
        bool match = true;
        for (size_t i = 0; i < k.size(); ++i) {
            if (std::tolower(static_cast<unsigned char>(k[i])) != static_cast<unsigned char>(lower[i])) {
                match = false;
                break;
            }
        }
        if (match) return v;
    }
    return std::nullopt;
}

std::string getHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name) {
    auto v = findHeader(headers, name);
    return v ? *v : std::string{};
}

bool hasHeader(
    const std::unordered_map<std::string, std::string>& headers,
    const std::string& name) {
    return findHeader(headers, name).has_value();
}

}  // namespace mediacache
