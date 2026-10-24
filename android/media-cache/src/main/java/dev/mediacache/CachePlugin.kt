package dev.mediacache

/**
 * Reference to a native `CachePlugin` registered via the factory registry -
 * a C++ class, or a C vtable registered with `mc_register_cache_plugin`.
 *
 * MediaCache's plugin system is **native by design** - to avoid expensive
 * JNI crossings on every cache read/write, plugin hook logic (size limits,
 * checksums, signature checks, key rewriting, eviction vetoes) runs entirely
 * in the native layer and never copies file data across the Kotlin ↔ C++
 * boundary.
 *
 * `cacheWillWrite` / `cacheWillRead` are handed the file path and **observe
 * or reject**: they must not modify the file, which is the caller's file and
 * often the stored entry itself. At-rest encryption belongs in a storage
 * adapter.
 *
 * ## Registering a plugin (in your C++ code)
 *
 * Drop a `.cpp` file with an auto-registering plugin factory into your
 * app's CMakeLists (or a static library it links):
 *
 * ```cpp
 * #include <mediacache/cache_plugin.h>
 * #include <stdexcept>
 *
 * class SizeGuardPlugin : public mediacache::CachePlugin {
 * public:
 *     explicit SizeGuardPlugin(int64_t maxBytes) : maxBytes_(maxBytes) {}
 *     std::string name() const override { return "size-guard"; }
 *
 *     // Throwing rejects the download: the get fails and nothing is cached.
 *     void cacheWillWrite(const mediacache::PluginContext& ctx,
 *                         const std::string&) override {
 *         if (ctx.sizeBytes > maxBytes_)
 *             throw std::runtime_error("size-guard: body over maxBytes");
 *     }
 * private:
 *     int64_t maxBytes_;
 * };
 *
 * __attribute__((constructor))
 * static void registerSizeGuardPlugin() {
 *     mediacache::registerCachePluginFactory("size-guard",
 *         [](const mediacache::ScalarConfig& cfg)
 *             -> std::shared_ptr<mediacache::CachePlugin> {
 *             return std::make_shared<SizeGuardPlugin>(
 *                 mediacache::configInt(cfg, "maxBytes", 1024 * 1024));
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
 *         NativeCustomCachePlugin("size-guard", mapOf("maxBytes" to 5_000_000L))
 *     )
 * )
 * val cache = MediaCache(config)
 * ```
 *
 * Each time a `MediaCache` is constructed, a fresh C++ instance is created
 * via the factory - no stale pointers, no retained Kotlin state.
 */
class NativeCustomCachePlugin(
    /** Required. The name registered via `registerCachePluginFactory()` or `mc_register_cache_plugin()`. */
    val type: String,
    /** Config values may be Long, Double, String, or Boolean. */
    val config: Map<String, Any> = emptyMap()
) {

    /**
     * Creates a fresh native handle by invoking the registered factory.
     * Returns `0L` if nothing is registered for this type.
     *
     * Ownership of the returned handle transfers to native code when passed
     * via `CacheConfig.plugins` → `NativeBridge.createCacheFromJson`.
     */
    internal fun createNativeHandle(): Long {
        if (config.isEmpty()) return NativeBridge.createCachePluginFromFactory(type)
        val json = org.json.JSONObject(config).toString()
        return NativeBridge.createCachePluginFromFactory(type, json)
    }

    companion object {
        /** Returns true if a C++ factory or a C vtable is registered for [type]. */
        fun isRegistered(type: String): Boolean =
            NativeBridge.hasCachePluginFactory(type)
    }
}
