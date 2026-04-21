package com.mediacache

/**
 * Reference to a C++ `CachePlugin` registered via the factory registry.
 *
 * MediaCache's plugin system is **pure C++ by design** — to avoid expensive
 * JNI crossings on every cache read/write, plugin hook logic (encryption,
 * hashing, signing, compression, etc.) runs entirely in the native layer
 * and never copies file data across the Kotlin ↔ C++ boundary.
 *
 * ## Registering a plugin (in your C++ code)
 *
 * Drop a `.cpp` file with an auto-registering plugin factory into your
 * app's CMakeLists (or a static library it links):
 *
 * ```cpp
 * #include <mediacache/cache_plugin.h>
 *
 * class XorEncryptionPlugin : public mediacache::CachePlugin {
 * public:
 *     explicit XorEncryptionPlugin(uint8_t key) : key_(key) {}
 *     std::string name() const override { return "xor-encryption"; }
 *
 *     void cacheWillWrite(const mediacache::PluginContext&,
 *                         const std::string& filePath) override {
 *         xorFile(filePath, key_);
 *     }
 *     void cacheWillRead(const mediacache::PluginContext&,
 *                        const std::string& filePath) override {
 *         xorFile(filePath, key_);
 *     }
 * private:
 *     uint8_t key_;
 *     static void xorFile(const std::string& path, uint8_t k) { /* ... */ }
 * };
 *
 * __attribute__((constructor))
 * static void registerXorPlugin() {
 *     mediacache::registerCachePluginFactory("xor-encryption",
 *         [](const mediacache::CachePluginConfig& cfg)
 *             -> std::shared_ptr<mediacache::CachePlugin> {
 *             uint8_t k = 0x5A;
 *             auto it = cfg.find("key");
 *             if (it != cfg.end()) {
 *                 if (auto* n = std::get_if<int64_t>(&it->second))
 *                     k = static_cast<uint8_t>(*n);
 *             }
 *             return std::make_shared<XorEncryptionPlugin>(k);
 *         });
 * }
 * ```
 *
 * ## Using a registered plugin from Kotlin
 *
 * ```kotlin
 * val config = CacheConfig(
 *     basePath = ctx.cacheDir.path,
 *     plugins = listOf(
 *         NativeCustomCachePlugin("xor-encryption", mapOf("key" to 0x5AL))
 *     )
 * )
 * val cache = MediaCache(config)
 * ```
 *
 * Each time a `MediaCache` is constructed, a fresh C++ instance is created
 * via the factory — no stale pointers, no retained Kotlin state.
 */
class NativeCustomCachePlugin(
    /** Required. The C++ factory name registered via `registerCachePluginFactory()`. */
    val type: String,
    /** Config values may be Long, Double, String, or Boolean. */
    val config: Map<String, Any> = emptyMap()
) {

    /**
     * Creates a fresh native handle by invoking the registered C++ factory.
     * Returns `0L` if no factory is registered for this type.
     *
     * Ownership of the returned handle transfers to native code when passed
     * via `CacheConfig.plugins` → `NativeBridge.createCacheWithHttp`.
     */
    internal fun createNativeHandle(): Long {
        if (config.isEmpty()) return NativeBridge.createCachePluginFromFactory(type)
        val json = org.json.JSONObject(config).toString()
        return NativeBridge.createCachePluginFromFactory(type, json)
    }

    companion object {
        /** Returns true if a C++ factory is registered for [type]. */
        fun isRegistered(type: String): Boolean =
            NativeBridge.hasCachePluginFactory(type)
    }
}
