import Foundation
import CMediaCache

/// How the cache chooses which entries to evict.
///
/// Eviction runs in the C++ core, so the choices are the built-ins
/// (``LRUEvictionPolicy``, ``LFUEvictionPolicy``, ``DecayEvictionPolicy``) or a
/// C++ `IEvictionPolicy` named by ``NativeCustomEvictionPolicy``. The class is
/// not `open`: a Swift subclass would never be consulted.
public class EvictionPolicy: @unchecked Sendable {
    /// The policy's type name - `"lru"`, `"lfu"`, `"decay"`, or a registered
    /// C++ factory name.
    public let type: String

    internal init(type: String) {
        self.type = type
    }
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
public final class NativeCustomEvictionPolicy: EvictionPolicy {
    /// Config values may be `Int64` / `Int`, `Double`, `String`, or `Bool`.
    public let config: [String: Any]

    /// - Parameters:
    ///   - type: **Required.** The factory type name registered with
    ///     `registerEvictionPolicyFactory()` in C++.
    ///   - config: Key-value parameters forwarded to the C++ factory.
    ///     Values can be Int, Double, String, or Bool.
    public init(type: String, config: [String: Any] = [:]) {
        self.config = config
        super.init(type: type)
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

/// Built-in policies that map directly to C++ implementations.
internal protocol BuiltInEvictionPolicyProtocol {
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

public final class LRUEvictionPolicy: EvictionPolicy, BuiltInEvictionPolicyProtocol {
    internal var nativeType: Int32 { 0 }

    public init() {
        super.init(type: "lru")
    }
}

// MARK: - LFU

public final class LFUEvictionPolicy: EvictionPolicy, BuiltInEvictionPolicyProtocol {
    internal var nativeType: Int32 { 1 }

    public init() {
        super.init(type: "lfu")
    }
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

public final class DecayEvictionPolicy: EvictionPolicy, BuiltInEvictionPolicyProtocol {
    internal var nativeType: Int32 { 2 }
    internal var decayHalfLifeMs: Int64 { config.decayHalfLifeMs }
    internal var sizeWeight: Double { config.sizeWeight }
    internal var ageWeight: Double { config.ageWeight }

    private let config: DecayEvictionConfig

    public init(_ config: DecayEvictionConfig = DecayEvictionConfig()) {
        self.config = config
        super.init(type: "decay")
    }
}
