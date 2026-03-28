package com.mediacache

import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.min

/**
 * Pluggable eviction policy interface.
 *
 * Implement this to create a custom eviction strategy:
 *
 * ```kotlin
 * class FIFOEvictionPolicy : EvictionPolicy {
 *     override val type = "fifo"
 *     override fun onAccess(entry: EvictionEntry, nowMs: Long) {
 *         entry.lastAccessedAt = nowMs
 *     }
 *     override fun getEvictionCandidates(entries: List<EvictionEntry>, count: Int): List<String> {
 *         return entries.sortedBy { it.createdAt }.take(count).map { it.key }
 *     }
 * }
 * ```
 */
interface EvictionPolicy {
    val type: String
    fun onAccess(entry: EvictionEntry, nowMs: Long)
    fun getEvictionCandidates(entries: List<EvictionEntry>, count: Int): List<String>
}

data class EvictionEntry(
    val key: String,
    var score: Double,
    var accessCount: Long,
    var lastAccessedAt: Long,
    val size: Long,
    val createdAt: Long
)

/**
 * Marker for built-in policies that map directly to C++ implementations
 * (zero JNI overhead — the int value selects the native policy).
 */
internal interface BuiltInEvictionPolicy : EvictionPolicy {
    val nativeType: Int
    val decayHalfLifeMs: Long get() = 604_800_000
    val sizeWeight: Double get() = 0.0
    val ageWeight: Double get() = 0.0
}

class LRUEvictionPolicy : BuiltInEvictionPolicy {
    override val type = "lru"
    override val nativeType = 0

    override fun onAccess(entry: EvictionEntry, nowMs: Long) {
        val timeDelta = (nowMs - entry.lastAccessedAt).toDouble()
        entry.score = entry.score * exp(-LN2_OVER_DEFAULT * timeDelta) + 1.0
        entry.accessCount++
        entry.lastAccessedAt = nowMs
    }

    override fun getEvictionCandidates(entries: List<EvictionEntry>, count: Int): List<String> =
        entries.sortedBy { it.lastAccessedAt }.take(count).map { it.key }
}

class LFUEvictionPolicy : BuiltInEvictionPolicy {
    override val type = "lfu"
    override val nativeType = 1

    override fun onAccess(entry: EvictionEntry, nowMs: Long) {
        val timeDelta = (nowMs - entry.lastAccessedAt).toDouble()
        entry.score = entry.score * exp(-LN2_OVER_DEFAULT * timeDelta) + 1.0
        entry.accessCount++
        entry.lastAccessedAt = nowMs
    }

    override fun getEvictionCandidates(entries: List<EvictionEntry>, count: Int): List<String> =
        entries.sortedBy { it.accessCount }.take(count).map { it.key }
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

    private val lambda = if (config.decayHalfLifeMs > 0)
        ln(2.0) / config.decayHalfLifeMs.toDouble() else 0.0

    override fun onAccess(entry: EvictionEntry, nowMs: Long) {
        val timeDelta = (nowMs - entry.lastAccessedAt).toDouble()
        entry.score = entry.score * exp(-lambda * timeDelta) + 1.0
        entry.accessCount++
        entry.lastAccessedAt = nowMs
    }

    override fun getEvictionCandidates(entries: List<EvictionEntry>, count: Int): List<String> {
        val now = System.currentTimeMillis()
        return entries.sortedBy { effectiveScore(it, now) }.take(count).map { it.key }
    }

    private fun effectiveScore(entry: EvictionEntry, now: Long): Double {
        val timeDelta = (now - entry.lastAccessedAt).toDouble()
        var score = entry.score * exp(-lambda * timeDelta)
        if (config.sizeWeight != 0.0) {
            val sizeMB = entry.size.toDouble() / (1024.0 * 1024.0)
            score *= exp(config.sizeWeight * sizeMB)
        }
        if (config.ageWeight != 0.0) {
            val ageDays = (now - entry.createdAt).toDouble() / 86_400_000.0
            score *= exp(config.ageWeight * ageDays)
        }
        return score
    }
}

private val LN2_OVER_DEFAULT = ln(2.0) / 604_800_000.0
