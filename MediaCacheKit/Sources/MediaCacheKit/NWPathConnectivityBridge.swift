import Foundation
import Network
import CMediaCache

/// Bridges `NWPathMonitor` to the C media-cache connectivity observer,
/// automatically calling `mc_set_online` whenever network reachability changes.
public final class NWPathConnectivityBridge: @unchecked Sendable {
    private let monitor: NWPathMonitor
    private let queue: DispatchQueue
    private let observer: UnsafeMutableRawPointer

    /// - Parameters:
    ///   - observer: Pointer returned by `mc_create_connectivity_observer()`,
    ///     typically obtained via `MediaCache`'s internal connectivity observer.
    ///   - queue: Dispatch queue for path updates. Defaults to a dedicated serial queue.
    public init(observer: UnsafeMutableRawPointer,
                queue: DispatchQueue = DispatchQueue(label: "com.mediacache.connectivity")) {
        self.observer = observer
        self.queue = queue
        self.monitor = NWPathMonitor()

        monitor.pathUpdateHandler = { [observer] path in
            let online: Int32 = (path.status == .satisfied) ? 1 : 0
            mc_set_online(observer, online)
        }
    }

    /// Convenience initializer that pulls the connectivity observer directly from a `MediaCache`.
    /// Returns `nil` if the cache was created without retry/connectivity support.
    public convenience init?(cache: MediaCache,
                             queue: DispatchQueue = DispatchQueue(label: "com.mediacache.connectivity")) {
        guard let obs = cache.connectivityObserverPointer else { return nil }
        self.init(observer: obs, queue: queue)
    }

    public func start() {
        monitor.start(queue: queue)
    }

    public func stop() {
        monitor.cancel()
    }
}
