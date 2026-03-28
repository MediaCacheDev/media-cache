import Foundation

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
