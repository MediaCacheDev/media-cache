#include <mediacache/cache_key.h>
#include <cstdint>
#include <algorithm>
#include <optional>
#include <vector>

namespace mediacache {

// Step for step with `normalizeUrl` in js/core/src/cache-key.ts, less its
// platform-URL host canonicalization; conformance/cache-keys.json holds the
// cases both must agree on.

namespace {

// The URL standard's "special" schemes and their default ports.
const char* specialDefaultPort(const std::string& scheme) {
    if (scheme == "http" || scheme == "ws") return "80";
    if (scheme == "https" || scheme == "wss") return "443";
    if (scheme == "ftp") return "21";
    if (scheme == "file") return "";
    return nullptr;
}

// The URL standard's percent-encode sets, less the C0 controls and non-ASCII
// that every set encodes.
constexpr const char* kPathEncodeSet = " \"#<>?`{}";
constexpr const char* kQueryEncodeSet = " \"#<>";
constexpr const char* kSpecialQueryEncodeSet = " \"#<>'";

char asciiLower(char c) {
    return (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
}

std::string asciiLower(std::string s) {
    for (char& c : s) c = asciiLower(c);
    return s;
}

bool isAsciiAlpha(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
bool isAsciiDigit(char c) { return c >= '0' && c <= '9'; }

// Encodes C0 controls, bytes above 0x7E (the input is UTF-8), and `set`;
// existing `%XX` escapes are left alone.
std::string percentEncode(const std::string& s, const char* set) {
    static const char* kHex = "0123456789ABCDEF";
    std::string out;
    out.reserve(s.size());
    for (unsigned char c : s) {
        bool encode = c < 0x20 || c > 0x7E ||
                      (c != 0 && std::char_traits<char>::find(set, std::char_traits<char>::length(set),
                                                              static_cast<char>(c)) != nullptr);
        if (encode) {
            out += '%';
            out += kHex[c >> 4];
            out += kHex[c & 0x0F];
        } else {
            out += static_cast<char>(c);
        }
    }
    return out;
}

bool containsAny(const std::string& s, const std::string& chars) {
    return s.find_first_of(chars) != std::string::npos;
}

bool hasControlOrSpace(const std::string& s, bool includeDel) {
    for (unsigned char c : s) {
        if (c <= 0x20 || (includeDel && c == 0x7F)) return true;
    }
    return false;
}

// `host[:port]` for the key, or nullopt where the URL standard fails the parse.
std::optional<std::string> parseAuthority(const std::string& authority,
                                          const std::string& scheme, bool special) {
    auto at = authority.rfind('@');
    if (at != std::string::npos && scheme == "file") return std::nullopt;
    std::string hostPort = at != std::string::npos ? authority.substr(at + 1) : authority;

    std::string rawHost;
    std::optional<std::string> rawPort;
    if (!hostPort.empty() && hostPort[0] == '[') {
        auto close = hostPort.find(']');
        if (close == std::string::npos) return std::nullopt;
        rawHost = hostPort.substr(0, close + 1);
        std::string after = hostPort.substr(close + 1);
        if (!after.empty() && after[0] != ':') return std::nullopt;
        if (!after.empty()) rawPort = after.substr(1);
    } else {
        auto colon = hostPort.find(':');
        rawHost = hostPort.substr(0, colon);
        if (colon != std::string::npos) rawPort = hostPort.substr(colon + 1);
    }

    std::string port;
    if (rawPort && !rawPort->empty()) {
        if (scheme == "file") return std::nullopt;
        uint32_t n = 0;
        for (char c : *rawPort) {
            if (!isAsciiDigit(c)) return std::nullopt;
            n = n * 10 + static_cast<uint32_t>(c - '0');
            if (n > 65535) return std::nullopt;
        }
        port = std::to_string(n);
        const char* defaultPort = specialDefaultPort(scheme);
        if (defaultPort && port == defaultPort) port.clear();
    }

    std::string host;
    bool bracketed = !rawHost.empty() && rawHost[0] == '[';
    if (special) {
        // Non-ASCII and `%`-escaped hosts are kept as written, bar ASCII case:
        // the JS core runs those through the platform's full host parser.
        if (!bracketed && (hasControlOrSpace(rawHost, true) || containsAny(rawHost, "<>[]^|")))
            return std::nullopt;
        host = asciiLower(rawHost);
        if (scheme == "file" && host == "localhost") host.clear();
    } else {
        if (!bracketed && (rawHost.find('\0') != std::string::npos ||
                           containsAny(rawHost, " <>[]^|")))
            return std::nullopt;
        host = percentEncode(rawHost, "");
    }

    if (host.empty() && (!port.empty() || (special && scheme != "file"))) return std::nullopt;
    return port.empty() ? host : host + ":" + port;
}

std::string normalizePath(const std::string& path, bool special) {
    if (path.empty()) return special ? "/" : "";
    std::vector<std::string> segments;
    size_t start = 1;
    while (true) {
        size_t slash = path.find('/', start);
        segments.push_back(path.substr(start, slash == std::string::npos ? std::string::npos : slash - start));
        if (slash == std::string::npos) break;
        start = slash + 1;
    }

    std::vector<std::string> out;
    for (size_t i = 0; i < segments.size(); ++i) {
        bool last = i + 1 == segments.size();
        std::string lower = asciiLower(segments[i]);
        if (lower == ".." || lower == ".%2e" || lower == "%2e." || lower == "%2e%2e") {
            if (!out.empty()) out.pop_back();
            if (last) out.emplace_back();
        } else if (lower == "." || lower == "%2e") {
            if (last) out.emplace_back();
        } else {
            out.push_back(percentEncode(segments[i], kPathEncodeSet));
        }
    }

    std::string result = "/";
    for (size_t i = 0; i < out.size(); ++i) {
        if (i > 0) result += '/';
        result += out[i];
    }
    return result;
}

// Pieces sorted by name - the bytes before the first `=` - stably, so
// repeated names keep their order.
std::string normalizeQuery(const std::string& query, bool special) {
    std::string encoded = percentEncode(query, special ? kSpecialQueryEncodeSet : kQueryEncodeSet);
    std::vector<std::string> pieces;
    size_t start = 0;
    while (start <= encoded.size()) {
        size_t amp = encoded.find('&', start);
        size_t end = amp == std::string::npos ? encoded.size() : amp;
        if (end > start) pieces.push_back(encoded.substr(start, end - start));
        if (amp == std::string::npos) break;
        start = amp + 1;
    }
    auto nameOf = [](const std::string& piece) { return piece.substr(0, piece.find('=')); };
    std::stable_sort(pieces.begin(), pieces.end(),
                     [&](const std::string& a, const std::string& b) { return nameOf(a) < nameOf(b); });

    std::string result;
    for (size_t i = 0; i < pieces.size(); ++i) {
        if (i > 0) result += '&';
        result += pieces[i];
    }
    return result;
}

}  // namespace

std::string normalizeUrl(const std::string& url, bool includeQueryString) {
    std::string input;
    input.reserve(url.size());
    for (char c : url) {
        if (c != '\t' && c != '\n' && c != '\r') input += c;
    }
    size_t first = 0;
    while (first < input.size() && static_cast<unsigned char>(input[first]) <= 0x20) ++first;
    size_t last = input.size();
    while (last > first && static_cast<unsigned char>(input[last - 1]) <= 0x20) --last;
    input = input.substr(first, last - first);

    size_t colon = 0;
    if (input.empty() || !isAsciiAlpha(input[0])) return url;
    while (colon < input.size() && (isAsciiAlpha(input[colon]) || isAsciiDigit(input[colon]) ||
                                    input[colon] == '+' || input[colon] == '-' || input[colon] == '.'))
        ++colon;
    if (input.compare(colon, 3, "://") != 0) return url;
    std::string scheme = asciiLower(input.substr(0, colon));
    bool special = specialDefaultPort(scheme) != nullptr;

    size_t start = colon + 3;
    if (special && scheme != "file") {
        while (start < input.size() && (input[start] == '/' || input[start] == '\\')) ++start;
    }
    size_t end = start;
    while (end < input.size()) {
        char c = input[end];
        if (c == '/' || c == '?' || c == '#' || (special && c == '\\')) break;
        ++end;
    }
    auto authority = parseAuthority(input.substr(start, end - start), scheme, special);
    if (!authority) return url;

    std::string rest = input.substr(end);
    auto hashAt = rest.find('#');
    if (hashAt != std::string::npos) rest.resize(hashAt);
    auto queryAt = rest.find('?');
    std::string rawPath = rest.substr(0, queryAt);
    if (special) std::replace(rawPath.begin(), rawPath.end(), '\\', '/');

    std::string base = scheme + "://" + *authority + normalizePath(rawPath, special);
    if (!includeQueryString || queryAt == std::string::npos) return base;
    std::string query = normalizeQuery(rest.substr(queryAt + 1), special);
    return query.empty() ? base : base + "?" + query;
}

uint64_t fnv1a64(const std::string& str) {
    uint64_t hash = 14695981039346656037ULL;
    for (unsigned char c : str) {
        hash ^= c;
        hash *= 1099511628211ULL;
    }
    return hash;
}

}  // namespace mediacache
