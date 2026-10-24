import Foundation
import CMediaCache

/// How the cache chooses which entries to evict.
///
/// Eviction runs in the core, so the choices are the built-ins
/// (``LRUEvictionPolicy``, ``LFUEvictionPolicy``, ``DecayEvictionPolicy``) or a
/// native policy - C++ `IEvictionPolicy` or a C `mc_eviction_policy_vtable_t` -
/// named by ``NativeCustomEvictionPolicy``. The class is not `open`: a Swift
/// subclass would never be consulted.
public class EvictionPolicy: @unchecked Sendable {
    /// The policy's type name - `"lru"`, `"lfu"`, `"decay"`, or a registered
    /// C++ factory name.
    public let type: String

    internal init(type: String) {
        self.type = type
    }
}

// MARK: - Native Custom Policy

/// References an eviction policy registered by name in native code.
///
/// The app registers the policy in its C++ or C code (typically from a static
/// initializer), either a C++ factory:
///
/// ```cpp
/// __attribute__((constructor))
/// static void registerMyPolicy() {
///     mediacache::registerEvictionPolicyFactory("fifo", createFIFOPolicy);
/// }
/// ```
///
/// or a C vtable with `mc_register_eviction_policy("fifo", &vtable, create, NULL, NULL)`.
/// Then pass `NativeCustomEvictionPolicy(type: "fifo")` in `CacheConfig`.
/// For policies that accept parameters, pass a config dictionary:
///
///     NativeCustomEvictionPolicy(type: "priority", config: ["threshold": 0.5, "maxAge": 86400000])
///
/// The built-in names resolve here too. Registering over one (say `"lru"`)
/// replaces it here, while ``LRUEvictionPolicy`` and the other typed
/// built-ins keep meaning the built-in. Each time a `MediaCache` is
/// constructed (including from background sweeps), a fresh instance is created
/// through the registry - no stale pointers.
public final class NativeCustomEvictionPolicy: EvictionPolicy {
    /// Config values may be `Int64` / `Int`, `Double`, `String`, or `Bool`.
    public let config: [String: Any]

    /// - Parameters:
    ///   - type: **Required.** A registered policy name, or `"lru"`, `"lfu"`
    ///     or `"decay"`.
    ///   - config: Key-value parameters forwarded to the policy's factory as
    ///     JSON. Values can be Int, Double, String, or Bool.
    public init(type: String, config: [String: Any] = [:]) {
        self.config = config
        super.init(type: type)
    }

    /// Creates a fresh native handle through the registry. `nil` when nothing
    /// is registered as `type`, or `config` is not representable as JSON.
    internal func createNativeHandle() -> UnsafeMutableRawPointer? {
        guard JSONSerialization.isValidJSONObject(config),
              let data = try? JSONSerialization.data(withJSONObject: config),
              let json = String(data: data, encoding: .utf8),
              let handle = mc_eviction_policy_create(type, json)
        else { return nil }
        return UnsafeMutableRawPointer(handle)
    }

    /// Returns `true` iff `type` names a policy: a built-in, a C++ factory
    /// registered with `mediacache::registerEvictionPolicyFactory(...)`, or a
    /// C vtable registered with `mc_register_eviction_policy(...)`. Mirrors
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
