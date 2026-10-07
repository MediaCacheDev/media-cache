import Foundation
import CMediaCache

/// Reference to a C++ `CachePlugin` registered via the factory registry.
///
/// MediaCache's plugin system is **pure C++ by design** - to avoid expensive
/// bridge crossings on every cache read/write, plugin hook logic (size limits,
/// checksums, signature checks, key rewriting, eviction vetoes) runs entirely
/// in the native layer and never copies file data across the Swift ↔ C++
/// boundary.
///
/// `cacheWillWrite` / `cacheWillRead` are handed the file path and **observe
/// or reject**: they must not modify the file, which is the caller's file and
/// often the stored entry itself. At-rest encryption belongs in a storage
/// adapter.
///
/// ## Registering a plugin (in your C++ code)
///
/// Drop a `.cpp` file with an auto-registering plugin factory into your app
/// target (or a static library that it links):
///
/// ```cpp
/// #include <mediacache/cache_plugin.h>
/// #include <stdexcept>
///
/// class SizeGuardPlugin : public mediacache::CachePlugin {
/// public:
///     explicit SizeGuardPlugin(int64_t maxBytes) : maxBytes_(maxBytes) {}
///     std::string name() const override { return "size-guard"; }
///
///     // Throwing rejects the download: the get fails and nothing is cached.
///     void cacheWillWrite(const mediacache::PluginContext& ctx,
///                         const std::string&) override {
///         if (ctx.sizeBytes > maxBytes_)
///             throw std::runtime_error("size-guard: body over maxBytes");
///     }
/// private:
///     int64_t maxBytes_;
/// };
///
/// __attribute__((constructor))
/// static void registerSizeGuardPlugin() {
///     mediacache::registerCachePluginFactory("size-guard",
///         [](const mediacache::ScalarConfig& cfg) -> std::shared_ptr<mediacache::CachePlugin> {
///             return std::make_shared<SizeGuardPlugin>(
///                 mediacache::configInt(cfg, "maxBytes", 1024 * 1024));
///         });
/// }
/// ```
///
/// ## Using a registered plugin from Swift
///
/// ```swift
/// let config = CacheConfig(
///     plugins: [NativeCustomCachePlugin(type: "size-guard", config: ["maxBytes": 5_000_000])]
/// )
/// let cache = MediaCache.create(config)
/// ```
///
/// Each time a `MediaCache` is constructed, a fresh C++ instance is created
/// via the factory - no stale pointers, no retained Swift state.
public final class NativeCustomCachePlugin: @unchecked Sendable {
    /// Required. The C++ factory name registered via `registerCachePluginFactory()`.
    public let type: String
    /// Config values may be `Int64` / `Int`, `Double`, `String`, or `Bool`.
    public let config: [String: Any]

    /// - Parameters:
    ///   - type: **Required.** The factory type name registered with
    ///     `registerCachePluginFactory()` in C++.
    ///   - config: Key-value parameters forwarded to the C++ factory.
    ///     Values can be `Int`, `Double`, `String`, or `Bool`.
    public init(type: String, config: [String: Any] = [:]) {
        self.type = type
        self.config = config
    }

    /// Creates a fresh native handle by invoking the registered C++ factory.
    /// Returns `nil` if no factory is registered for this type.
    internal func createNativeHandle() -> UnsafeMutableRawPointer? {
        if config.isEmpty {
            return mc_create_cache_plugin_from_factory(type)
        }
        let dict = config as NSDictionary
        let ptr = Unmanaged.passUnretained(dict).toOpaque()
        return mc_create_cache_plugin_from_factory_with_dict(type, ptr)
    }

    /// Returns `true` if a C++ factory is registered for this `type`.
    public static func isRegistered(type: String) -> Bool {
        return mc_has_cache_plugin_factory(type) != 0
    }
}
