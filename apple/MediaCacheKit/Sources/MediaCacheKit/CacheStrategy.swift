import Foundation
import CMediaCache

/// A scalar strategy option. These are the only values that reach a native
/// strategy factory; literals convert, so `["cellularMaxBytes": 5_000_000]`
/// reads as written.
public enum StrategyOption: Sendable, Hashable {
    case int(Int64)
    case double(Double)
    case string(String)
    case bool(Bool)

    fileprivate var jsonValue: Any {
        switch self {
        case .int(let v): return v
        case .double(let v): return v
        case .string(let v): return v
        case .bool(let v): return v
        }
    }

    /// `nil` for anything that isn't a JSON scalar.
    fileprivate init?(jsonValue: Any) {
        switch jsonValue {
        case let n as NSNumber where CFGetTypeID(n) == CFBooleanGetTypeID():
            self = .bool(n.boolValue)
        case let n as NSNumber where CFNumberIsFloatType(n):
            self = .double(n.doubleValue)
        case let n as NSNumber:
            self = .int(n.int64Value)
        case let s as String:
            self = .string(s)
        default:
            return nil
        }
    }
}

extension StrategyOption: ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral,
                          ExpressibleByStringLiteral, ExpressibleByBooleanLiteral {
    public init(integerLiteral value: Int64) { self = .int(value) }
    public init(floatLiteral value: Double) { self = .double(value) }
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
}

/// How a request chooses between the cache and the network, named by type.
///
/// The built-ins are static members, so `.cacheFirst` reads as it always has.
/// ``custom(_:config:)`` selects a strategy an app registered from its own C++
/// with `registerCacheStrategyFactory()`. Options travel with the value and are
/// never persisted: an entry stores only its ``type``, and a later request for
/// that entry gets the instance ``CacheConfig/strategies`` configured.
public struct CacheStrategy: Sendable, Hashable {
    /// `"cache-first"`, `"network-first"`, `"stale-while-revalidate"`,
    /// `"cache-only"`, `"network-only"`, or a registered custom type.
    public let type: String
    /// Options handed to the strategy's factory.
    public let config: [String: StrategyOption]

    public init(type: String, config: [String: StrategyOption] = [:]) {
        self.type = type
        self.config = config
    }

    public static let cacheFirst = CacheStrategy(type: "cache-first")
    public static let networkFirst = CacheStrategy(type: "network-first")
    public static let staleWhileRevalidate = CacheStrategy(type: "stale-while-revalidate")
    public static let cacheOnly = CacheStrategy(type: "cache-only")
    public static let networkOnly = CacheStrategy(type: "network-only")

    /// Network-first that answers from the cache once the network has gone
    /// `fallbackAfterMs` without answering. The download keeps going and
    /// refreshes the cache; with nothing cached, the request waits for it.
    public static func networkFirst(fallbackAfterMs: Int64) -> CacheStrategy {
        CacheStrategy(type: "network-first", config: ["fallbackAfterMs": .int(fallbackAfterMs)])
    }

    /// A strategy registered in C++ under `type`.
    public static func custom(_ type: String, config: [String: StrategyOption] = [:]) -> CacheStrategy {
        CacheStrategy(type: type, config: config)
    }

    /// Whether `type` is a built-in or has a registered C++ factory. A request
    /// naming an unknown type fails with `UNKNOWN_STRATEGY`.
    public static func isKnown(type: String) -> Bool {
        mc_is_known_strategy_type(type) != 0
    }

    /// ``config`` as a JSON object; `nil` when there are no options.
    var configJson: String? {
        guard !config.isEmpty else { return nil }
        return Self.jsonString(config.mapValues(\.jsonValue))
    }

    /// The `{"type": …, …options}` descriptor the core's `strategies` list takes.
    var descriptorJsonObject: [String: Any] {
        var object = config.mapValues(\.jsonValue)
        object["type"] = type
        return object
    }

    /// Inverse of ``configJson``; non-scalar values are dropped.
    init(type: String, configJson: String?) {
        var config: [String: StrategyOption] = [:]
        if let data = configJson?.data(using: .utf8),
           let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            for (key, value) in object {
                if let option = StrategyOption(jsonValue: value) { config[key] = option }
            }
        }
        self.init(type: type, config: config)
    }

    static func jsonString(_ object: Any) -> String? {
        (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
            .flatMap { String(data: $0, encoding: .utf8) }
    }
}
