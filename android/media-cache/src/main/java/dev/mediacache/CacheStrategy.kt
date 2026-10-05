package dev.mediacache

import org.json.JSONObject

/**
 * How a request chooses between the cache and the network, named by [type].
 *
 * The built-ins are subclasses; [Custom] selects a strategy an app registered
 * from its own C++ with `registerCacheStrategyFactory()`. Options travel with
 * the value and are never persisted: an entry stores only its [type], and a
 * later request for that entry gets the instance [CacheConfig.strategies]
 * configured.
 */
sealed class CacheStrategy(
    /**
     * `"cache-first"`, `"network-first"`, `"stale-while-revalidate"`,
     * `"cache-only"`, `"network-only"`, or a registered custom type.
     */
    val type: String,
) {
    /** Options handed to the strategy's factory. Values are Long, Int, Double, String or Boolean. */
    open val config: Map<String, Any> get() = emptyMap()

    data object CacheFirst : CacheStrategy("cache-first")

    /**
     * Fetch; fall back to the cache when the network fails. With
     * [fallbackAfterMs], also answer from the cache once the network has gone
     * that long without answering. The download keeps going and refreshes the
     * cache; with nothing cached, the request waits for it.
     */
    data class NetworkFirst(val fallbackAfterMs: Long? = null) : CacheStrategy("network-first") {
        override val config: Map<String, Any>
            get() = fallbackAfterMs?.let { mapOf("fallbackAfterMs" to it) } ?: emptyMap()
    }

    data object StaleWhileRevalidate : CacheStrategy("stale-while-revalidate")
    data object CacheOnly : CacheStrategy("cache-only")
    data object NetworkOnly : CacheStrategy("network-only")

    /** A strategy registered in C++ under [type]. */
    class Custom(type: String, override val config: Map<String, Any> = emptyMap()) : CacheStrategy(type) {
        override fun equals(other: Any?): Boolean =
            other is Custom && other.type == type && other.config == config
        override fun hashCode(): Int = 31 * type.hashCode() + config.hashCode()
        override fun toString(): String = "Custom(type=$type, config=$config)"
    }

    companion object {
        /**
         * The built-in named [type] when [config] holds only options it
         * models, else a [Custom] carrying [config] as given.
         */
        @JvmStatic
        @JvmOverloads
        fun fromType(type: String, config: Map<String, Any> = emptyMap()): CacheStrategy {
            if (type == "network-first" && config.keys.all { it == "fallbackAfterMs" }) {
                return NetworkFirst((config["fallbackAfterMs"] as? Number)?.toLong())
            }
            if (config.isNotEmpty()) return Custom(type, config)
            return when (type) {
                CacheFirst.type -> CacheFirst
                StaleWhileRevalidate.type -> StaleWhileRevalidate
                CacheOnly.type -> CacheOnly
                NetworkOnly.type -> NetworkOnly
                else -> Custom(type)
            }
        }

        /**
         * Whether [type] is a built-in or has a registered C++ factory. A
         * request naming an unknown type fails with `UNKNOWN_STRATEGY`.
         */
        @JvmStatic
        fun isKnown(type: String): Boolean = NativeBridge.isKnownStrategyType(type)
    }
}

/** [CacheStrategy.config] as a JSON object; `null` when there are no options. */
internal val CacheStrategy.configJson: String?
    get() = if (config.isEmpty()) null else JSONObject(config).toString()

/** The `{"type": …, …options}` descriptor the core's config JSON takes. */
internal fun CacheStrategy.toDescriptor(): JSONObject = JSONObject(config).put("type", type)

/** The bindings' former enum order, which the Flutter player bundle still sends. */
private val LEGACY_STRATEGY_TYPES = listOf(
    "cache-first", "network-first", "stale-while-revalidate", "cache-only", "network-only",
)

/**
 * A strategy off a JSON option bundle: a type string, a `{"type": …,
 * …options}` object, or a legacy enum index. `null` when absent or unreadable.
 */
internal fun strategyFromJson(value: Any?): CacheStrategy? = when (value) {
    is String -> value.takeIf { it.isNotEmpty() }?.let { CacheStrategy.fromType(it) }
    is JSONObject -> value.optString("type").takeIf { it.isNotEmpty() }?.let { type ->
        val config = mutableMapOf<String, Any>()
        for (key in value.keys()) {
            if (key == "type") continue
            when (val v = value.get(key)) {
                is Number, is String, is Boolean -> config[key] = v
            }
        }
        CacheStrategy.fromType(type, config)
    }
    is Number -> LEGACY_STRATEGY_TYPES.getOrNull(value.toInt())?.let { CacheStrategy.fromType(it) }
    else -> null
}
