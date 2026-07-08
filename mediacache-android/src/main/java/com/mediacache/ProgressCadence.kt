package com.mediacache

/**
 * Subscription-driven native producer-cadence aggregator (design §10.6).
 *
 * Turns many `Handle.on(…, everyMs=…)` / keyless `MediaCache.on(…, everyMs=…)`
 * subscriptions into a single resolved interval per `(kind, key)` — the finest
 * (min) `everyMs` across that key's subscribers combined with the global floor
 * — and pushes only the *diffs* to native (`MediaCache.setProgressCadence` /
 * `clearProgressCadence`), so a burst of subscribe/unsubscribe churns at most
 * one native call per key whose resolved value actually moved. The C++ core
 * stays "dumb": it stores the pushed value and feeds it to the coalescer.
 *
 * `kind` mirrors the C ABI `ProgressKind`: `0` = downloadProgress,
 * `1` = cacheProgress. Each subscriber still filters its own view via the
 * `SubscribeOptions` throttle on top; this only governs how often the *source*
 * emits.
 *
 * Thread-safe: subscriptions and disposals can race across JNI / coroutine
 * threads, so all mutation happens under a single lock.
 */
internal class ProgressCadence(
    private val push: (kind: Int, key: String, intervalMs: Int) -> Unit,
    private val clear: (kind: Int, key: String) -> Unit,
) {
    private val lock = Any()
    // kind → global everyMs multiset
    private val global = HashMap<Int, MutableList<Long>>()
    // kind → key → everyMs multiset
    private val perKey = HashMap<Int, HashMap<String, MutableList<Long>>>()
    // kind → (key|"*") → last value pushed to native (diff suppression)
    private val lastPushed = HashMap<Int, HashMap<String, Int>>()

    /**
     * Register a subscriber's requested [everyMs] for [kind]. [key] `null`
     * registers a global (keyless) floor. No-op (inert disposer) for a
     * non-positive [everyMs]. The returned disposer removes exactly this
     * request and relaxes the producer if it was the finest.
     */
    fun register(kind: Int, key: String?, everyMs: Long): () -> Unit {
        if (everyMs <= 0L) return {}
        synchronized(lock) {
            val arr = if (key == null) {
                global.getOrPut(kind) { mutableListOf() }
            } else {
                perKey.getOrPut(kind) { HashMap() }.getOrPut(key) { mutableListOf() }
            }
            arr.add(everyMs)
            recompute(kind)
        }
        var disposed = false
        return {
            synchronized(lock) {
                if (!disposed) {
                    disposed = true
                    val arr = if (key == null) global[kind] else perKey[kind]?.get(key)
                    if (arr != null) {
                        arr.remove(everyMs)
                        if (key != null && arr.isEmpty()) perKey[kind]?.remove(key)
                    }
                    recompute(kind)
                }
            }
        }
    }

    /**
     * Recompute the desired per-key resolved intervals for [kind] and push only
     * the diffs. A per-key interval is the min of that key's own subscribers and
     * the global floor; the `"*"` entry carries the global floor alone (native
     * uses it for any key without a per-key override).
     */
    private fun recompute(kind: Int) {
        val globalMin = global[kind]?.minOrNull() ?: Long.MAX_VALUE
        val desired = HashMap<String, Int>()
        if (globalMin != Long.MAX_VALUE) desired["*"] = globalMin.toInt()
        perKey[kind]?.forEach { (key, arr) ->
            val keyMin = arr.minOrNull() ?: Long.MAX_VALUE
            val m = minOf(globalMin, keyMin)
            if (m != Long.MAX_VALUE) desired[key] = m.toInt()
        }
        val last = lastPushed.getOrPut(kind) { HashMap() }
        for ((k, v) in desired) {
            if (last[k] != v) {
                push(kind, k, v)
                last[k] = v
            }
        }
        val toClear = last.keys.filter { it !in desired }
        for (k in toClear) {
            clear(kind, k)
            last.remove(k)
        }
    }
}
