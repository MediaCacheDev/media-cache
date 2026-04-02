import Foundation

/// Cache integration helpers for the HLS proxy. All reads and writes go through
/// `MediaCache`, so eviction policies, strategies, metrics, and events all apply
/// to HLS segments automatically.
extension HlsProxyServer {

    /// Read a cached segment from `MediaCache` by its original URL.
    /// Returns the raw bytes, or `nil` if not cached.
    func cachedSegmentRead(key: String) -> Data? {
        guard cache.has(key) else { return nil }
        do {
            let result = try cache.get(key, strategy: .cacheOnly)
            return try Data(contentsOf: URL(fileURLWithPath: result.uri))
        } catch {
            return nil
        }
    }

    /// Fetch a resource from the network through `MediaCache`, which automatically
    /// stores it on disk. Returns `(data, fromCache)`.
    ///
    /// Uses `cacheFirst` strategy: if the segment is already cached, the network
    /// is not hit; otherwise the C++ core downloads and stores it.
    func fetchAndCache(url: String) throws -> (data: Data, fromCache: Bool) {
        let result = try cache.get(url, strategy: .cacheFirst)
        let data = try Data(contentsOf: URL(fileURLWithPath: result.uri))
        return (data, result.fromCache)
    }

    /// Fetch and cache, returning only the raw data. Throws on failure.
    func fetchSegmentData(url: String) throws -> Data {
        try fetchAndCache(url: url).data
    }

    /// The underlying `MediaCache` instance. Exposed so callers (e.g. tests)
    /// can inspect cache state.
    var mediaCache: MediaCache { cache }
}
