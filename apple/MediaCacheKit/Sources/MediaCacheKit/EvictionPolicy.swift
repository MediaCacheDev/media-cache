import Foundation
import CMediaCache

/// Pluggable eviction policy protocol.
///
/// Implement this to create a custom eviction strategy:
///
/// ```swift
/// class FIFOEvictionPolicy: EvictionPolicyProtocol {
///     var type: String { "fifo" }
///     func onAccess(entry: inout EvictionEntry, now: Int64) {
///         entry.lastAccessedAt = now
///     }
///     func getEvictionCandidates(entries: [EvictionEntry], count: Int) -> [String] {
///         entries.sorted { $0.createdAt < $1.createdAt }
///                .prefix(count).map(\.key)
///     }
/// }
/// ```
public protocol EvictionPolicyProtocol: AnyObject, Sendable {
    var type: String { get }
    func onAccess(entry: inout EvictionEntry, now: Int64)
    func getEvictionCandidates(entries: [EvictionEntry], count: Int) -> [String]
}

public struct EvictionEntry: Sendable {
    public let key: String
    public var score: Double
    public var accessCount: Int64
    public var lastAccessedAt: Int64
    public let size: Int64
    public let createdAt: Int64
}

// MARK: - Native Custom Policy

/// References a C++ `IEvictionPolicy` registered via the factory registry.
///
/// The app registers a factory in its C++ code (typically via a static initializer):
///
/// ```cpp
/// __attribute__((constructor))
/// static void registerMyPolicy() {
///     mc_register_eviction_policy_factory("fifo", createFIFOPolicy);
/// }
/// ```
///
/// Then pass `NativeCustomEvictionPolicy(type: "fifo")` in `CacheConfig`.
/// For policies that accept parameters, pass a config dictionary:
///
///     NativeCustomEvictionPolicy(type: "priority", config: ["threshold": 0.5, "maxAge": 86400000])
///
/// Each time a `MediaCache` is constructed (including from background sweeps),
/// a fresh C++ instance is created via the factory - no stale pointers.
public final class NativeCustomEvictionPolicy: EvictionPolicyProtocol, @unchecked Sendable {
    /// Required. The C++ factory name registered via `registerEvictionPolicyFactory()`.
    public let type: String
    /// Config values may be `Int64` / `Int`, `Double`, `String`, or `Bool`.
    public let config: [String: Any]

    /// - Parameters:
    ///   - type: **Required.** The factory type name registered with
    ///     `registerEvictionPolicyFactory()` in C++.
    ///   - config: Key-value parameters forwarded to the C++ factory.
    ///     Values can be Int, Double, String, or Bool.
    public init(type: String, config: [String: Any] = [:]) {
        self.type = type
        self.config = config
    }

    /// Creates a fresh native handle by calling the registered factory.
    /// Returns `nil` if no factory is registered for this type.
    internal func createNativeHandle() -> UnsafeMutableRawPointer? {
        if config.isEmpty {
            return mc_create_eviction_policy_from_factory(type)
        }
        let dict = config as NSDictionary
        let ptr = Unmanaged.passUnretained(dict).toOpaque()
        return mc_create_eviction_policy_from_factory_with_dict(type, ptr)
    }

    public func onAccess(entry: inout EvictionEntry, now: Int64) {}
    public func getEvictionCandidates(entries: [EvictionEntry], count: Int) -> [String] { [] }

    /// Returns `true` iff a C++ factory for `type` has been registered via
    /// `mediacache::registerEvictionPolicyFactory(...)`. Mirrors
    /// ``NativeCustomCachePlugin/isRegistered(type:)`` and lets apps (and
    /// end-to-end tests) assert that the static constructor in their
    /// plugin .cpp has actually fired before they try to build a
    /// `CacheConfig` that depends on it.
    public static func isRegistered(type: String) -> Bool {
        return mc_has_eviction_policy_factory(type) != 0
    }
}

/// Marker protocol for built-in policies that map directly to C++ implementations.
internal protocol BuiltInEvictionPolicyProtocol: EvictionPolicyProtocol {
    var nativeType: Int32 { get }
    var decayHalfLifeMs: Int64 { get }
    var sizeWeight: Double { get }
    var ageWeight: Double { get }
}

extension BuiltInEvictionPolicyProtocol {
    var decayHalfLifeMs: Int64 { 604_800_000 }
    var sizeWeight: Double { 0.0 }
    var ageWeight: Double { 0.0 }
}

// MARK: - LRU

public final class LRUEvictionPolicy: BuiltInEvictionPolicyProtocol, @unchecked Sendable {
    public var type: String { "lru" }
    internal var nativeType: Int32 { 0 }

    public init() {}

    public func onAccess(entry: inout EvictionEntry, now: Int64) {
        let timeDelta = Double(now - entry.lastAccessedAt)
        entry.score = entry.score * exp(-LRUEvictionPolicy.ln2OverDefault * timeDelta) + 1.0
        entry.accessCount += 1
        entry.lastAccessedAt = now
    }

    public func getEvictionCandidates(entries: [EvictionEntry], count: Int) -> [String] {
        entries.sorted { $0.lastAccessedAt < $1.lastAccessedAt }
               .prefix(count).map(\.key)
    }

    private static let ln2OverDefault = log(2.0) / 604_800_000.0
}

// MARK: - LFU

public final class LFUEvictionPolicy: BuiltInEvictionPolicyProtocol, @unchecked Sendable {
    public var type: String { "lfu" }
    internal var nativeType: Int32 { 1 }

    public init() {}

    public func onAccess(entry: inout EvictionEntry, now: Int64) {
        let timeDelta = Double(now - entry.lastAccessedAt)
        entry.score = entry.score * exp(-LFUEvictionPolicy.ln2OverDefault * timeDelta) + 1.0
        entry.accessCount += 1
        entry.lastAccessedAt = now
    }

    public func getEvictionCandidates(entries: [EvictionEntry], count: Int) -> [String] {
        entries.sorted { $0.accessCount < $1.accessCount }
               .prefix(count).map(\.key)
    }

    private static let ln2OverDefault = log(2.0) / 604_800_000.0
}

// MARK: - Decay

public struct DecayEvictionConfig: Sendable {
    public let decayHalfLifeMs: Int64
    public let sizeWeight: Double
    public let ageWeight: Double

    public init(
        decayHalfLifeMs: Int64 = 604_800_000,
        sizeWeight: Double = 0.0,
        ageWeight: Double = 0.0
    ) {
        self.decayHalfLifeMs = decayHalfLifeMs
        self.sizeWeight = sizeWeight
        self.ageWeight = ageWeight
    }
}

public final class DecayEvictionPolicy: BuiltInEvictionPolicyProtocol, @unchecked Sendable {
    public var type: String { "decay" }
    internal var nativeType: Int32 { 2 }
    internal var decayHalfLifeMs: Int64 { config.decayHalfLifeMs }
    internal var sizeWeight: Double { config.sizeWeight }
    internal var ageWeight: Double { config.ageWeight }

    private let config: DecayEvictionConfig
    private let lambda: Double

    public init(_ config: DecayEvictionConfig = DecayEvictionConfig()) {
        self.config = config
        self.lambda = config.decayHalfLifeMs > 0
            ? log(2.0) / Double(config.decayHalfLifeMs)
            : 0.0
    }

    public func onAccess(entry: inout EvictionEntry, now: Int64) {
        let timeDelta = Double(now - entry.lastAccessedAt)
        entry.score = entry.score * exp(-lambda * timeDelta) + 1.0
        entry.accessCount += 1
        entry.lastAccessedAt = now
    }

    public func getEvictionCandidates(entries: [EvictionEntry], count: Int) -> [String] {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        return entries.sorted { effectiveScore($0, now: now) < effectiveScore($1, now: now) }
                      .prefix(count).map(\.key)
    }

    private func effectiveScore(_ entry: EvictionEntry, now: Int64) -> Double {
        let timeDelta = Double(now - entry.lastAccessedAt)
        var score = entry.score * exp(-lambda * timeDelta)
        if config.sizeWeight != 0.0 {
            let sizeMB = Double(entry.size) / (1024.0 * 1024.0)
            score *= exp(config.sizeWeight * sizeMB)
        }
        if config.ageWeight != 0.0 {
            let ageDays = Double(now - entry.createdAt) / 86_400_000.0
            score *= exp(config.ageWeight * ageDays)
        }
        return score
    }
}
