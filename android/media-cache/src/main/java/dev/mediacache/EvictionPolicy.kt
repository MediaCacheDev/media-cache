package dev.mediacache

/**
 * How the cache chooses which entries to evict.
 *
 * Eviction runs in the core, so the choices are the built-ins
 * ([LRUEvictionPolicy], [LFUEvictionPolicy], [DecayEvictionPolicy]) or a
 * native policy - C++ `IEvictionPolicy` or a C `mc_eviction_policy_vtable_t` -
 * named by [NativeCustomEvictionPolicy]. Sealed because a Kotlin
 * implementation would never be consulted.
 */
sealed interface EvictionPolicy {
    /** `"lru"`, `"lfu"`, `"decay"`, or a registered policy name. */
    val type: String
}

/**
 * References an eviction policy registered by name in native code.
 *
 * The app registers the policy in its C++ or C code (typically from a static
 * initializer or `JNI_OnLoad`), either a C++ factory:
 *
 * ```cpp
 * __attribute__((constructor))
 * static void registerMyPolicy() {
 *     mediacache::registerEvictionPolicyFactory("fifo", createFIFOPolicy);
 * }
 * ```
 *
 * or a C vtable with `mc_register_eviction_policy("fifo", &vtable, create, NULL, NULL)`.
 * Then pass `NativeCustomEvictionPolicy("fifo")` in `CacheConfig`.
 * The built-in names resolve here too. Registering over one (say `"lru"`)
 * replaces it here, while [LRUEvictionPolicy] and the other typed built-ins
 * keep meaning the built-in. Each time a `MediaCache` is
 * constructed (including from background sweeps), a fresh instance is created
 * through the registry - no stale pointers.
 */
class NativeCustomEvictionPolicy(
    /** Required. A registered policy name, or `"lru"`, `"lfu"` or `"decay"`. */
    override val type: String,
    /** Config values may be Long, Double, String, or Boolean. */
    val config: Map<String, Any> = emptyMap()
) : EvictionPolicy {

    internal fun createNativeHandle(): Long {
        if (config.isEmpty()) return NativeBridge.createEvictionPolicyFromFactory(type)
        val json = org.json.JSONObject(config).toString()
        return NativeBridge.createEvictionPolicyFromFactory(type, json)
    }

    companion object {
        /**
         * Returns `true` iff [type] names a policy: a built-in, a C++ factory
         * registered with `mediacache::registerEvictionPolicyFactory(...)`, or
         * a C vtable registered with `mc_register_eviction_policy(...)`. Mirrors
         * [NativeCustomCachePlugin.isRegistered] and lets apps (and e2e
         * tests) assert that the static constructor in their plugin .cpp
         * has actually fired before building a [CacheConfig] that depends
         * on it.
         */
        @JvmStatic
        fun isRegistered(type: String): Boolean =
            NativeBridge.hasEvictionPolicyFactory(type)
    }
}

/**
 * Marker for built-in policies that map directly to C++ implementations
 * (zero JNI overhead - the int value selects the native policy).
 */
internal sealed interface BuiltInEvictionPolicy : EvictionPolicy {
    val nativeType: Int
    val decayHalfLifeMs: Long get() = 604_800_000
    val sizeWeight: Double get() = 0.0
    val ageWeight: Double get() = 0.0
}

class LRUEvictionPolicy : BuiltInEvictionPolicy {
    override val type = "lru"
    override val nativeType = 0
}

class LFUEvictionPolicy : BuiltInEvictionPolicy {
    override val type = "lfu"
    override val nativeType = 1
}

data class DecayEvictionConfig(
    val decayHalfLifeMs: Long = 604_800_000,
    val sizeWeight: Double = 0.0,
    val ageWeight: Double = 0.0
)

class DecayEvictionPolicy(
    private val config: DecayEvictionConfig = DecayEvictionConfig()
) : BuiltInEvictionPolicy {
    override val type = "decay"
    override val nativeType = 2
    override val decayHalfLifeMs get() = config.decayHalfLifeMs
    override val sizeWeight get() = config.sizeWeight
    override val ageWeight get() = config.ageWeight
}
