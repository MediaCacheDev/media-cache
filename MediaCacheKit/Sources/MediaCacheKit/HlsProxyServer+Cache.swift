import Foundation

/// Cache integration helpers for the HLS proxy. All reads and writes go through
/// `MediaCache`, so eviction policies, strategies, metrics, and events all apply
/// to HLS segments automatically.
///
/// All helpers are `async throws` since `MediaCache.get(_:)` returns a
/// ``Handle`` that is awaited via `handle.value` — the underlying fetch
/// runs off-thread and surfaces failures through Swift's structured
/// concurrency rather than a return-`nil` path.
extension HlsProxyServer {

    /// Read a cached segment from `MediaCache` by its original URL.
    /// Returns the raw bytes, or `nil` if not cached.
    func cachedSegmentRead(key: String) async -> Data? {
        guard cache.has(key) else { return nil }
        guard let entry = try? await cache.get(key, strategy: .cacheOnly).value else {
            return nil
        }
        return try? Data(contentsOf: URL(fileURLWithPath: entry.src))
    }

    /// Fetch a resource from the network through `MediaCache`, which automatically
    /// stores it on disk. Returns `(data, fromCache)`.
    func fetchAndCache(url: String, strategy: CacheStrategy = .cacheFirst) async throws -> (data: Data, fromCache: Bool) {
        guard let entry = try await cache.get(url, strategy: strategy).value else {
            throw NSError(domain: "MediaCache", code: -1, userInfo: [NSLocalizedDescriptionKey: "Cache returned nil for \(url)"])
        }
        let data = try Data(contentsOf: URL(fileURLWithPath: entry.src))
        return (data, entry.fromCache)
    }

    /// Fetch and cache, returning only the raw data. Throws on failure.
    func fetchSegmentData(url: String, strategy: CacheStrategy = .cacheFirst) async throws -> Data {
        try await fetchAndCache(url: url, strategy: strategy).data
    }

    /// The underlying `MediaCache` instance. Exposed so callers (e.g. tests)
    /// can inspect cache state.
    var mediaCache: MediaCache { cache }
}
