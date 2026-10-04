package dev.mediacache

/**
 * How the cache chooses which entries to evict.
 *
 * Eviction runs in the C++ core, so the choices are the built-ins
 * ([LRUEvictionPolicy], [LFUEvictionPolicy], [DecayEvictionPolicy]) or a C++
 * `IEvictionPolicy` named by [NativeCustomEvictionPolicy]. Sealed because a
 * Kotlin implementation would never be consulted.
 */
sealed interface EvictionPolicy {
    /** `"lru"`, `"lfu"`, `"decay"`, or a registered C++ factory name. */
    val type: String
}

/**
 * References a C++ `IEvictionPolicy` registered via the factory registry.
 *
 * The app registers a factory in its C++ code (typically via a static initializer
 * or `JNI_OnLoad`):
 *
 * ```cpp
 * __attribute__((constructor))
 * static void registerMyPolicy() {
 *     mc_register_eviction_policy_factory("fifo", createFIFOPolicy);
 * }
 * ```
 *
 * Then pass `NativeCustomEvictionPolicy("fifo")` in `CacheConfig`.
 * Each time a `MediaCache` is constructed (including from background sweeps),
 * a fresh C++ instance is created via the factory - no stale pointers.
 */
class NativeCustomEvictionPolicy(
    /** Required. The C++ factory name registered via `registerEvictionPolicyFactory()`. */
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
         * Returns `true` iff a C++ factory for [type] has been registered via
         * `mediacache::registerEvictionPolicyFactory(...)`. Mirrors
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
