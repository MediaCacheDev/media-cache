import Foundation
import Network
import CMediaCache

/// Bridges `NWPathMonitor` to the media cache's internal connectivity observer,
/// automatically calling `setOnline` whenever network reachability changes.
public final class NWPathConnectivityBridge: @unchecked Sendable {
    private let monitor: NWPathMonitor
    private let queue: DispatchQueue
    private let nativeCache: MCNativeCache

    /// - Parameters:
    ///   - nativeCache: The `MCNativeCache` instance whose connectivity state should be updated.
    ///   - queue: Dispatch queue for path updates. Defaults to a dedicated serial queue.
    public init(nativeCache: MCNativeCache,
                queue: DispatchQueue = DispatchQueue(label: "dev.mediacache.connectivity")) {
        self.nativeCache = nativeCache
        self.queue = queue
        self.monitor = NWPathMonitor()

        monitor.pathUpdateHandler = { [weak nativeCache] path in
            nativeCache?.setOnline(path.status == .satisfied)
        }
    }

    /// Convenience initializer that pulls the native wrapper directly from a `MediaCache`.
    /// Returns `nil` if the cache was created without retry/connectivity support.
    public convenience init?(cache: MediaCache,
                             queue: DispatchQueue = DispatchQueue(label: "dev.mediacache.connectivity")) {
        guard cache.hasConnectivityObserver else { return nil }
        self.init(nativeCache: cache.nativeWrapper, queue: queue)
    }

    public func start() {
        monitor.start(queue: queue)
    }

    public func stop() {
        monitor.cancel()
    }
}
