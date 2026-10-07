import Foundation

/// Rewrites URIs in HLS `.m3u8` playlists so they point to the local proxy.
///
/// Handles master playlists (variant streams), media playlists (segments),
/// `#EXT-X-KEY` encryption keys, and `#EXT-X-MAP` initialization segments.
enum HlsPlaylistRewriter {

    /// Rewrite all URIs in raw m3u8 text to route through the local proxy.
    ///
    /// - Parameters:
    ///   - text:       Raw m3u8 playlist content.
    ///   - baseURL:    The original URL of this playlist (used to resolve relative URIs).
    ///   - proxyBase:  `http://127.0.0.1:PORT/<secret>` - the proxy's origin and secret.
    ///   - extraQuery: Additional query string appended to every rewritten URL (e.g. `"strategy=0"`).
    /// - Returns: Rewritten m3u8 text ready to serve to AVPlayer.
    static func rewrite(_ text: String, baseURL: URL, proxyBase: String, extraQuery: String? = nil) -> String {
        var lines = text.components(separatedBy: .newlines)
        var rewrittenIndices = Set<Int>()
        var i = 0
        while i < lines.count {
            let trimmed = lines[i].trimmingCharacters(in: .whitespaces)

            if trimmed.hasPrefix("#EXT-X-KEY:") || trimmed.hasPrefix("#EXT-X-SESSION-KEY:") {
                lines[i] = rewriteTagAttribute(lines[i], attribute: "URI",
                                                baseURL: baseURL, proxyBase: proxyBase, route: "key", extraQuery: extraQuery)
            } else if trimmed.hasPrefix("#EXT-X-MAP:") {
                lines[i] = rewriteTagAttribute(lines[i], attribute: "URI",
                                                baseURL: baseURL, proxyBase: proxyBase, route: "segment", extraQuery: extraQuery)
            } else if trimmed.hasPrefix("#EXT-X-STREAM-INF:") || trimmed.hasPrefix("#EXT-X-I-FRAME-STREAM-INF:") {
                if trimmed.hasPrefix("#EXT-X-I-FRAME-STREAM-INF:") {
                    lines[i] = rewriteTagAttribute(lines[i], attribute: "URI",
                                                    baseURL: baseURL, proxyBase: proxyBase, route: "playlist", extraQuery: extraQuery)
                } else {
                    let nextIdx = i + 1
                    if nextIdx < lines.count {
                        let uri = lines[nextIdx].trimmingCharacters(in: .whitespaces)
                        if !uri.isEmpty && !uri.hasPrefix("#") {
                            lines[nextIdx] = rewriteURI(uri, baseURL: baseURL, proxyBase: proxyBase, route: "playlist", extraQuery: extraQuery)
                            rewrittenIndices.insert(nextIdx)
                        }
                    }
                }
            } else if trimmed.hasPrefix("#EXTINF:") || trimmed.hasPrefix("#EXT-X-BYTERANGE:") {
                let nextIdx = i + 1
                if nextIdx < lines.count {
                    let uri = lines[nextIdx].trimmingCharacters(in: .whitespaces)
                    if !uri.isEmpty && !uri.hasPrefix("#") {
                        lines[nextIdx] = rewriteURI(uri, baseURL: baseURL, proxyBase: proxyBase, route: "segment", extraQuery: extraQuery)
                        rewrittenIndices.insert(nextIdx)
                    }
                }
            } else if !trimmed.isEmpty && !trimmed.hasPrefix("#") && !rewrittenIndices.contains(i) {
                if isLikelyURI(trimmed) {
                    let route = trimmed.hasSuffix(".m3u8") ? "playlist" : "segment"
                    lines[i] = rewriteURI(trimmed, baseURL: baseURL, proxyBase: proxyBase, route: route, extraQuery: extraQuery)
                }
            }

            i += 1
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Internal

    /// Resolve a URI string relative to a base URL, then build the proxy URL.
    static func rewriteURI(_ uri: String, baseURL: URL, proxyBase: String, route: String, extraQuery: String? = nil) -> String {
        let resolved = resolveURI(uri, against: baseURL)
        let encoded = resolved.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? resolved
        let baseEncoded = baseURL.absoluteString.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? baseURL.absoluteString
        let suffix = extraQuery.map { "&\($0)" } ?? ""
        if route == "playlist" {
            return "\(proxyBase)/playlist?url=\(encoded)&base=\(baseEncoded)\(suffix)"
        }
        return "\(proxyBase)/\(route)?url=\(encoded)\(suffix)"
    }

    /// Rewrite a quoted `attribute="value"` inside a tag line.
    static func rewriteTagAttribute(_ line: String, attribute: String,
                                     baseURL: URL, proxyBase: String, route: String, extraQuery: String? = nil) -> String {
        let pattern = "\(attribute)=\"([^\"]+)\""
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []),
              let match = regex.firstMatch(in: line, options: [],
                                            range: NSRange(line.startIndex..., in: line)),
              let uriRange = Range(match.range(at: 1), in: line) else {
            return line
        }
        let originalURI = String(line[uriRange])
        let proxyURL = rewriteURI(originalURI, baseURL: baseURL, proxyBase: proxyBase, route: route, extraQuery: extraQuery)
        let fullAttrRange = Range(match.range(at: 0), in: line)!
        return line.replacingCharacters(in: fullAttrRange, with: "\(attribute)=\"\(proxyURL)\"")
    }

    /// Resolve a possibly-relative URI against a base URL.
    static func resolveURI(_ uri: String, against base: URL) -> String {
        if uri.hasPrefix("http://") || uri.hasPrefix("https://") {
            return uri
        }
        if let resolved = URL(string: uri, relativeTo: base) {
            return resolved.absoluteURL.absoluteString
        }
        let baseDir = base.deletingLastPathComponent()
        return baseDir.appendingPathComponent(uri).standardized.absoluteString
    }

    private static func isLikelyURI(_ string: String) -> Bool {
        let lower = string.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") { return true }
        let pathExtensions = [".ts", ".m4s", ".aac", ".mp4", ".m3u8", ".vtt", ".webvtt", ".key"]
        return pathExtensions.contains(where: { lower.hasSuffix($0) })
    }
}
