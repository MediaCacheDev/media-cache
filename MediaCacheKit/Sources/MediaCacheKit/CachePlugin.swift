import Foundation
import CMediaCache

/// Reference to a C++ `CachePlugin` registered via the factory registry.
///
/// MediaCache's plugin system is **pure C++ by design** — to avoid expensive
/// bridge crossings on every cache read/write, plugin hook logic (encryption,
/// hashing, signing, compression, etc.) runs entirely in the native layer and
/// never copies file data across the Swift ↔ C++ boundary.
///
/// ## Registering a plugin (in your C++ code)
///
/// Drop a `.cpp` file with an auto-registering plugin factory into your app
/// target (or a static library that it links):
///
/// ```cpp
/// #include <mediacache/cache_plugin.h>
/// #include <fstream>
///
/// class XorEncryptionPlugin : public mediacache::CachePlugin {
/// public:
///     explicit XorEncryptionPlugin(uint8_t key) : key_(key) {}
///     std::string name() const override { return "xor-encryption"; }
///
///     void cacheWillWrite(const mediacache::PluginContext&,
///                         const std::string& filePath) override {
///         xorFile(filePath, key_);
///     }
///     void cacheWillRead(const mediacache::PluginContext&,
///                        const std::string& filePath) override {
///         xorFile(filePath, key_);
///     }
/// private:
///     uint8_t key_;
///     static void xorFile(const std::string& path, uint8_t k) { /* ... */ }
/// };
///
/// __attribute__((constructor))
/// static void registerXorPlugin() {
///     mediacache::registerCachePluginFactory("xor-encryption",
///         [](const mediacache::CachePluginConfig& cfg) -> std::shared_ptr<mediacache::CachePlugin> {
///             uint8_t k = 0x5A;
///             auto it = cfg.find("key");
///             if (it != cfg.end()) {
///                 if (auto* n = std::get_if<int64_t>(&it->second)) k = static_cast<uint8_t>(*n);
///             }
///             return std::make_shared<XorEncryptionPlugin>(k);
///         });
/// }
/// ```
///
/// ## Using a registered plugin from Swift
///
/// ```swift
/// let config = CacheConfig(
///     plugins: [NativeCustomCachePlugin(type: "xor-encryption", config: ["key": 0x5A])]
/// )
/// let cache = MediaCache(config: config)
/// ```
///
/// Each time a `MediaCache` is constructed, a fresh C++ instance is created
/// via the factory — no stale pointers, no retained Swift state.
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
