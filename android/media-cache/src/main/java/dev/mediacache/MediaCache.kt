package dev.mediacache

import android.content.Context
import android.os.Environment
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import android.graphics.BitmapFactory
import android.widget.ImageView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import org.json.JSONObject
import org.json.JSONArray
import java.io.Closeable
import java.io.File
import java.util.concurrent.atomic.AtomicLong

/**
 * Structured cache event fired by the native engine. Matches the parameters
 * passed to [EventCallback.onEvent].
 *
 * Everything past `percent` arrives over the [KeyedEventCallback] path (see
 * [MediaCache.onForCacheKey], [Handle.on]); the legacy [EventCallback] interface
 * carries only `sizeBytes`/`percent`, so those fields read `0`/null for
 * subscribers still on it.
 */
data class CacheEvent(
    val type: Int,
    val cacheKey: String,
    val sizeBytes: Long,
    val percent: Double,
    val bytesReceived: Long = 0L,
    val totalBytes: Long = 0L,
    /**
     * Why, where the core has something to say: the failure discriminant on
     * the negative-cache types, the cause on [EventType.ENTRY_EVICTED]. Null
     * on the event types that carry no reason.
     */
    val reason: String? = null,
    /**
     * Negative-cache payload ([EventType.FETCH_SUPPRESSED],
     * [EventType.FAILURE_REMEMBERED], [EventType.FAILURE_CLEARED]); 0 on every
     * other type. `httpStatus` is 0 for a transport failure - there was no
     * response to read a status from - and `suppressUntil` is 0 while a
     * failure is still only counting towards its status's `after` threshold,
     * so nothing is being suppressed yet.
     */
    val httpStatus: Int = 0,
    val consecutiveFailures: Int = 0,
    val suppressUntil: Long = 0L,
)

enum class DownloadPriority(val value: Int) {
    HIGH(0),
    NORMAL(1),
    LOW(2),
    BACKGROUND(3)
}

/**
 * One entry in a batch [MediaCache.prefetch] - a URL plus its own per-URL
 * [GetOptions]. The only prefetch form that can carry a per-URL
 * [GetOptions.cacheKey] (a batch's shared options can't set one - every URL
 * would collide). Per-item options are merged over the batch's shared options
 * (item wins per field; `tags` are unioned).
 */
data class PrefetchItem(
    val url: String,
    val options: GetOptions? = null,
)

/**
 * How [MediaCache.invalidate] and its batch forms treat an entry. [SOFT] keeps
 * the bytes and marks the entry stale: the next get revalidates, a
 * stale-while-revalidate read serves it once more while it refreshes, and
 * stale-if-error can still fall back to it.
 */
enum class InvalidationMode { HARD, SOFT }

/** What [MediaCache.revalidate] did. */
enum class RevalidateStatus(val wireName: String) {
    /** The origin sent a new body; it replaced the cached one. */
    UPDATED("updated"),
    /** 304: the cached bytes stand and their freshness was renewed. */
    NOT_MODIFIED("not-modified"),
    /** See [RevalidateResult.error] and [RevalidateResult.errorCode]. */
    FAILED("failed"),
    /** A partial, video or composite entry; nothing was fetched. */
    UNSUPPORTED("unsupported");

    companion object {
        fun fromWireName(name: String): RevalidateStatus =
            entries.firstOrNull { it.wireName == name } ?: FAILED
    }
}

data class RevalidateResult(
    val status: RevalidateStatus,
    val cacheKey: String,
    /** The entry as it now stands, for [RevalidateStatus.UPDATED] and [RevalidateStatus.NOT_MODIFIED]. */
    val entry: CacheEntry? = null,
    /** Why it failed, for [RevalidateStatus.FAILED]. */
    val error: String? = null,
    /** `ENTRY_NOT_FOUND`, `NO_SOURCE_URL`, `REQUEST_SUPPRESSED`, ... for [RevalidateStatus.FAILED]. */
    val errorCode: String? = null,
    /** `partial`, `video`, `composite` or `member`, for [RevalidateStatus.UNSUPPORTED]. */
    val reason: String? = null,
)

enum class RetryBackoff(val jsonValue: String) {
    FIXED("fixed"),
    EXPONENTIAL("exponential"),
    LINEAR("linear"),
}

/**
 * Per–status-code override within an [HttpRetryConfig].
 */
data class StatusCodeRetryConfig(
    val retry: Boolean? = null,
    val backoffMs: Long? = null,
    val maxRetries: Int? = null,
)

/**
 * HTTP-lane retry policy - retries for requests that **completed** but came
 * back with a retryable HTTP error status (5xx / 408 / 429 by default,
 * per-code overrides via [perStatusCode]).
 *
 * **Disabled by default** - the engine never blindly retries HTTP error codes
 * unless you opt in with `enabled = true`.
 */
data class HttpRetryConfig(
    /** Lane switch. Default `false`. */
    val enabled: Boolean? = null,
    /** Max retries once the lane is enabled. Default `3`. */
    val maxRetries: Int? = null,
    val backoff: RetryBackoff? = null,
    /** Base backoff in ms. Default `1000`. */
    val backoffDelayMs: Long? = null,
    /** Upper bound on any single backoff delay, in ms. Default `60000`. */
    val maxBackoffDelayMs: Long? = null,
    /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default `0.2`. */
    val backoffJitter: Double? = null,
    /** Per-status overrides (only consulted when the lane is enabled). */
    val perStatusCode: Map<Int, StatusCodeRetryConfig>? = null,
)

/**
 * Transport-lane retry policy - retries for requests that **never completed**
 * (offline, DNS, TCP reset, timeout).
 *
 * **Enabled by default** with `waitForReconnect = true`, so a download
 * automatically resumes when connectivity returns, while `maxRetries = 3`
 * keeps a persistently failing transport from spinning forever.
 */
data class TransportRetryConfig(
    /** Lane switch. Default `true`. */
    val enabled: Boolean? = null,
    /** Total cap on transport-lane retries. `-1` = unbounded; `0` = none. Default `3`. */
    val maxRetries: Int? = null,
    /**
     * When `true` (default) and a connectivity monitor is wired, transport
     * failures wait for an `online` event between retries (bounded by
     * [reconnectWaitMs]). When `false`, retries just sleep the backoff curve.
     */
    val waitForReconnect: Boolean? = null,
    /** Max wait for one reconnect cycle, in ms. `-1` = unbounded. Default `-1`. */
    val reconnectWaitMs: Long? = null,
    val backoff: RetryBackoff? = null,
    /** Base backoff in ms. Default `1000`. */
    val backoffDelayMs: Long? = null,
    /** Upper bound on any single backoff delay, in ms. Default `60000`. */
    val maxBackoffDelayMs: Long? = null,
    /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). Default `0.2`. */
    val backoffJitter: Double? = null,
)

/**
 * Transport timeouts in milliseconds. There is no total-duration limit: a large
 * download on a slow link is healthy as long as bytes keep arriving. A timeout
 * is a retryable network error, so [RetryConfig] governs what happens next.
 *
 * `null` fields inherit - per request from [CacheConfig.timeouts], and from
 * there the native defaults (15 s connect, 30 s stall).
 */
data class TransportTimeouts(
    /** TCP + TLS handshake. */
    val connectMs: Long? = null,
    /** No bytes received for this long aborts the attempt. */
    val stallMs: Long? = null,
) {
    companion object {
        /**
         * Reads `{connectMs, stallMs}`. Missing or non-positive fields stay
         * `null`; returns `null` when neither is set.
         */
        @JvmStatic
        fun fromJson(o: org.json.JSONObject?): TransportTimeouts? {
            if (o == null) return null
            fun ms(key: String): Long? =
                if (o.has(key) && !o.isNull(key)) o.optLong(key).takeIf { it > 0 } else null
            val t = TransportTimeouts(ms("connectMs"), ms("stallMs"))
            return if (t.connectMs == null && t.stallMs == null) null else t
        }
    }
}

/**
 * Two-lane retry policy, identical shape at the cache level ([CacheConfig.retry])
 * and per-request ([GetOptions.retry]).
 *
 * The lanes are fully independent - each has its own `enabled` switch, retry
 * cap, and backoff curve:
 * - [transport] - connectivity failures (offline / DNS / timeout) with optional
 *   wait-for-online. **On by default.**
 * - [http] - retryable HTTP error statuses (5xx / 408 / 429). **Off by default.**
 *
 * `null` fields inherit from the cache-level default via per-lane sparse merge
 * in the native layer.
 */
data class RetryConfig(
    val transport: TransportRetryConfig? = null,
    val http: HttpRetryConfig? = null,
) {
    /**
     * Serialises this config to the JSON shape expected by the native layer.
     * Returns `null` when every field is `null` (= "inherit everything").
     *
     * Public because [fromJsonString] is, and because the plugins built on
     * this SDK - the Capacitor and React Native bridges, in their own Gradle
     * modules - have to put a policy read back off an entry onto their wire.
     * Only the parse half was reachable before, so they could not.
     */
    fun toJsonString(): String? {
        val obj = JSONObject()
        transport?.let { t ->
            val lane = JSONObject()
            t.enabled?.let { lane.put("enabled", it) }
            t.maxRetries?.let { lane.put("maxRetries", it) }
            t.waitForReconnect?.let { lane.put("waitForReconnect", it) }
            t.reconnectWaitMs?.let { lane.put("reconnectWaitMs", it) }
            t.backoff?.let { lane.put("backoff", it.jsonValue) }
            t.backoffDelayMs?.let { lane.put("backoffDelayMs", it) }
            t.maxBackoffDelayMs?.let { lane.put("maxBackoffDelayMs", it) }
            t.backoffJitter?.let { lane.put("backoffJitter", it) }
            if (lane.length() > 0) obj.put("transport", lane)
        }
        http?.let { h ->
            val lane = JSONObject()
            h.enabled?.let { lane.put("enabled", it) }
            h.maxRetries?.let { lane.put("maxRetries", it) }
            h.backoff?.let { lane.put("backoff", it.jsonValue) }
            h.backoffDelayMs?.let { lane.put("backoffDelayMs", it) }
            h.maxBackoffDelayMs?.let { lane.put("maxBackoffDelayMs", it) }
            h.backoffJitter?.let { lane.put("backoffJitter", it) }
            h.perStatusCode?.takeIf { it.isNotEmpty() }?.let { map ->
                val nested = JSONObject()
                for ((code, cfg) in map) {
                    val entry = JSONObject()
                    cfg.retry?.let { entry.put("retry", it) }
                    cfg.backoffMs?.let { entry.put("backoffMs", it) }
                    cfg.maxRetries?.let { entry.put("maxRetries", it) }
                    nested.put(code.toString(), entry)
                }
                lane.put("perStatusCode", nested)
            }
            if (lane.length() > 0) obj.put("http", lane)
        }
        return if (obj.length() == 0) null else obj.toString()
    }

    companion object {
        /**
         * Parse a retry-policy JSON string (see
         * `libmediacache/include/mediacache/mediacache.h`) into a [RetryConfig].
         * Unknown fields are ignored. Returns `null` for empty / blank input.
         */
        fun fromJsonString(json: String?): RetryConfig? {
            if (json.isNullOrBlank()) return null
            val obj = try { JSONObject(json) } catch (_: Exception) { return null }

            fun JSONObject.optLongOrNull(key: String): Long? =
                if (has(key) && !isNull(key)) getLong(key) else null
            fun JSONObject.optIntOrNull(key: String): Int? =
                if (has(key) && !isNull(key)) getInt(key) else null
            fun JSONObject.optBoolOrNull(key: String): Boolean? =
                if (has(key) && !isNull(key)) getBoolean(key) else null
            fun JSONObject.optDoubleOrNull(key: String): Double? =
                if (has(key) && !isNull(key)) getDouble(key) else null
            fun JSONObject.optBackoffOrNull(key: String): RetryBackoff? {
                if (!has(key) || isNull(key)) return null
                val s = optString(key)
                return RetryBackoff.values().firstOrNull { it.jsonValue == s }
            }

            val transport: TransportRetryConfig? =
                if (obj.has("transport") && !obj.isNull("transport")) {
                    val lane = obj.getJSONObject("transport")
                    TransportRetryConfig(
                        enabled = lane.optBoolOrNull("enabled"),
                        maxRetries = lane.optIntOrNull("maxRetries"),
                        waitForReconnect = lane.optBoolOrNull("waitForReconnect"),
                        reconnectWaitMs = lane.optLongOrNull("reconnectWaitMs"),
                        backoff = lane.optBackoffOrNull("backoff"),
                        backoffDelayMs = lane.optLongOrNull("backoffDelayMs"),
                        maxBackoffDelayMs = lane.optLongOrNull("maxBackoffDelayMs"),
                        backoffJitter = lane.optDoubleOrNull("backoffJitter"),
                    )
                } else null

            val http: HttpRetryConfig? =
                if (obj.has("http") && !obj.isNull("http")) {
                    val lane = obj.getJSONObject("http")
                    val perStatus: Map<Int, StatusCodeRetryConfig>? =
                        if (lane.has("perStatusCode") && !lane.isNull("perStatusCode")) {
                            val nested = lane.getJSONObject("perStatusCode")
                            val out = mutableMapOf<Int, StatusCodeRetryConfig>()
                            val keys = nested.keys()
                            while (keys.hasNext()) {
                                val k = keys.next()
                                val code = k.toIntOrNull() ?: continue
                                val entry = nested.getJSONObject(k)
                                out[code] = StatusCodeRetryConfig(
                                    retry = if (entry.has("retry")) entry.getBoolean("retry") else null,
                                    backoffMs = if (entry.has("backoffMs")) entry.getLong("backoffMs") else null,
                                    maxRetries = if (entry.has("maxRetries")) entry.getInt("maxRetries") else null,
                                )
                            }
                            out.takeIf { it.isNotEmpty() }
                        } else null
                    HttpRetryConfig(
                        enabled = lane.optBoolOrNull("enabled"),
                        maxRetries = lane.optIntOrNull("maxRetries"),
                        backoff = lane.optBackoffOrNull("backoff"),
                        backoffDelayMs = lane.optLongOrNull("backoffDelayMs"),
                        maxBackoffDelayMs = lane.optLongOrNull("maxBackoffDelayMs"),
                        backoffJitter = lane.optDoubleOrNull("backoffJitter"),
                        perStatusCode = perStatus,
                    )
                } else null

            if (transport == null && http == null) return null
            return RetryConfig(transport = transport, http = http)
        }
    }
}

/** Per–status-code negative-cache behaviour. See [NegativeCacheConfig]. */
data class StatusNegativeCacheConfig(
    /** Whether this status is remembered at all. */
    val remember: Boolean? = null,
    /** Consecutive terminal failures before suppression starts. */
    val after: Int? = null,
    /** Base suppression window, in seconds. */
    val ttlSeconds: Long? = null,
    /** Ceiling on the window as it doubles. */
    val maxTtlSeconds: Long? = null,
)

/**
 * Negative caching - remembering that a fetch *failed*, so a permanently broken
 * asset stops being re-requested on every recomposition.
 *
 * Distinct from [RetryConfig], and composed with it in series rather than
 * competing: retry decides how hard to try *within* one request (in memory,
 * with timers), while this decides when the asset may be tried *again*
 * (persisted on the entry, compared against the clock at read time). A
 * suppressed request never reaches the retry machinery, because no request is
 * made.
 *
 * **Off by default** - [enabled] must be set explicitly. Suppression swallows
 * errors, and in development you want to see them; this is a damage-control
 * feature for production traffic. Everything else has a recommended default, so
 * `NegativeCacheConfig(enabled = true)` is the whole opt-in.
 *
 * The recommended policy is deliberately conservative - it remembers failures
 * that are statements about the *asset* (404, 410, and the other deterministic
 * 4xx) on the first failure, gives transient failures (429, 5xx) three chances
 * and a short window, and never remembers 401/403 or transport failures at all.
 * The last of those matters most: a transport failure describes the device's
 * network, not the asset, so remembering one would let a tunnel poison the
 * whole cache.
 */
data class NegativeCacheConfig(
    /** Master switch. Default `false`. */
    val enabled: Boolean? = null,
    /**
     * Read existing records, i.e. actually suppress. Default `true`.
     *
     * `NegativeCacheConfig(enabled = true, consult = false)` is the rollout
     * mode: records and logs every failure, suppresses nothing, so you can see
     * what *would* have been suppressed before letting it.
     */
    val consult: Boolean? = null,
    /** Write new records. Default `true`. */
    val remember: Boolean? = null,
    /** Consecutive terminal failures before suppressing. Default: per status. */
    val after: Int? = null,
    /** Base suppression window in seconds. Default: per status. */
    val ttlSeconds: Long? = null,
    /** Ceiling on any single window as it doubles. Default: per status. */
    val maxTtlSeconds: Long? = null,
    /** Growth curve between [ttlSeconds] and [maxTtlSeconds]. Default exponential. */
    val backoff: RetryBackoff? = null,
    /**
     * Honour `Retry-After` and `Cache-Control` on the *error* response. Default
     * `true` (unless `ignoreServerHeaders` is set). RFC 9111 already makes 404
     * and 410 cacheable, so an origin with an opinion about its own errors
     * should win over any default here. `no-store` on an error means "do not
     * remember this".
     */
    val honorServerHeaders: Boolean? = null,
    /**
     * Remember transport failures (offline, DNS, connection reset) too.
     * Default `false` - see the note on this class.
     */
    val transport: Boolean? = null,
    /**
     * Per-status overrides. Same key space as [HttpRetryConfig.perStatusCode],
     * different question: that map asks "is this worth re-attempting now", this
     * one asks "how long is it remembered".
     */
    val perStatusCode: Map<Int, StatusNegativeCacheConfig>? = null,
    /**
     * Ceiling on remembered failures per cache, evicted least-recent-first.
     * Default 2048 (~400 KB of index).
     */
    val maxEntries: Int? = null,
    /**
     * How long a record outlives its own window before being swept, in seconds.
     * Default 3600. Non-zero because dropping the record also drops
     * `consecutive`, which resets the escalation and hands a chronically dead
     * asset its full request budget back.
     */
    val retainAfterExpirySeconds: Long? = null,
) {
    /**
     * Serialises to the JSON shape the native layer parses. Returns `null` when
     * every field is `null` (= "inherit everything").
     */
    internal fun toJsonString(): String? {
        val obj = JSONObject()
        enabled?.let { obj.put("enabled", it) }
        consult?.let { obj.put("consult", it) }
        remember?.let { obj.put("remember", it) }
        after?.let { obj.put("after", it) }
        ttlSeconds?.let { obj.put("ttlSeconds", it) }
        maxTtlSeconds?.let { obj.put("maxTtlSeconds", it) }
        backoff?.let { obj.put("backoff", it.jsonValue) }
        honorServerHeaders?.let { obj.put("honorServerHeaders", it) }
        transport?.let { obj.put("transport", it) }
        perStatusCode?.takeIf { it.isNotEmpty() }?.let { map ->
            val nested = JSONObject()
            for ((code, cfg) in map) {
                val entry = JSONObject()
                cfg.remember?.let { entry.put("remember", it) }
                cfg.after?.let { entry.put("after", it) }
                cfg.ttlSeconds?.let { entry.put("ttlSeconds", it) }
                cfg.maxTtlSeconds?.let { entry.put("maxTtlSeconds", it) }
                nested.put(code.toString(), entry)
            }
            obj.put("perStatusCode", nested)
        }
        maxEntries?.let { obj.put("maxEntries", it) }
        retainAfterExpirySeconds?.let { obj.put("retainAfterExpirySeconds", it) }
        return if (obj.length() == 0) null else obj.toString()
    }

    companion object {
        /**
         * Parse a negative-cache JSON string into a [NegativeCacheConfig].
         * Unknown fields are ignored. Returns `null` for empty / blank input.
         */
        fun fromJsonString(json: String?): NegativeCacheConfig? {
            if (json.isNullOrBlank()) return null
            val obj = try { JSONObject(json) } catch (_: Exception) { return null }

            fun JSONObject.boolOrNull(key: String): Boolean? =
                if (has(key) && !isNull(key)) getBoolean(key) else null
            fun JSONObject.intOrNull(key: String): Int? =
                if (has(key) && !isNull(key)) getInt(key) else null
            fun JSONObject.longOrNull(key: String): Long? =
                if (has(key) && !isNull(key)) getLong(key) else null

            val perStatus: Map<Int, StatusNegativeCacheConfig>? =
                if (obj.has("perStatusCode") && !obj.isNull("perStatusCode")) {
                    val nested = obj.getJSONObject("perStatusCode")
                    val out = mutableMapOf<Int, StatusNegativeCacheConfig>()
                    val keys = nested.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val code = k.toIntOrNull() ?: continue
                        val entry = nested.getJSONObject(k)
                        out[code] = StatusNegativeCacheConfig(
                            remember = entry.boolOrNull("remember"),
                            after = entry.intOrNull("after"),
                            ttlSeconds = entry.longOrNull("ttlSeconds"),
                            maxTtlSeconds = entry.longOrNull("maxTtlSeconds"),
                        )
                    }
                    out.takeIf { it.isNotEmpty() }
                } else null

            val backoff = if (obj.has("backoff") && !obj.isNull("backoff")) {
                val s = obj.optString("backoff")
                RetryBackoff.values().firstOrNull { it.jsonValue == s }
            } else null

            return NegativeCacheConfig(
                enabled = obj.boolOrNull("enabled"),
                consult = obj.boolOrNull("consult"),
                remember = obj.boolOrNull("remember"),
                after = obj.intOrNull("after"),
                ttlSeconds = obj.longOrNull("ttlSeconds"),
                maxTtlSeconds = obj.longOrNull("maxTtlSeconds"),
                backoff = backoff,
                honorServerHeaders = obj.boolOrNull("honorServerHeaders"),
                transport = obj.boolOrNull("transport"),
                perStatusCode = perStatus,
                maxEntries = obj.intOrNull("maxEntries"),
                retainAfterExpirySeconds = obj.longOrNull("retainAfterExpirySeconds"),
            )
        }
    }
}

/**
 * What is known about an asset's failures - the record [MediaCache.getFailure]
 * returns. An annotation on the entry rather than an entry of its own, so an
 * asset can have *both* bytes and a failure: a cached image whose revalidation
 * now 500s keeps serving under `staleIfError` while the origin is still spared.
 */
data class FailureRecord(
    /** HTTP status, or `0` for a transport failure. */
    val status: Int,
    /** Stable code from the log vocabulary, e.g. `HTTP_ERROR`. */
    val errorCode: String,
    /** Short human-facing discriminant, for logs and devtools. */
    val reason: String,
    val firstFailedAt: Long,
    val lastFailedAt: Long,
    /** Terminal failures in a row. Reset to 0 by any success. */
    val consecutive: Int,
    /**
     * Wall-clock ms until which requests are answered from this record. `0`
     * means the failure is being *counted* but not yet suppressed - the status
     * has an `after` threshold that has not been reached.
     */
    val suppressUntil: Long,
    /** How many requests this record has answered. Diagnostics only. */
    val suppressedHits: Long,
) {
    /** True while requests for this key are being answered from the record. */
    fun isSuppressedAt(nowMs: Long = System.currentTimeMillis()): Boolean =
        suppressUntil > nowMs

    companion object {
        internal fun fromJsonString(json: String?): FailureRecord? {
            if (json.isNullOrBlank()) return null
            val o = try { JSONObject(json) } catch (_: Exception) { return null }
            return FailureRecord(
                status = o.optInt("status", 0),
                errorCode = o.optString("errorCode", ""),
                reason = o.optString("reason", ""),
                firstFailedAt = o.optLong("firstFailedAt", 0L),
                lastFailedAt = o.optLong("lastFailedAt", 0L),
                consecutive = o.optInt("consecutive", 0),
                suppressUntil = o.optLong("suppressUntil", 0L),
                suppressedHits = o.optLong("suppressedHits", 0L),
            )
        }
    }
}

enum class VideoDownloadMode {
    /** Download the entire file from byte 0 while playing - caches for offline. */
    FULL,
    /** Download only the byte ranges the player needs on demand - saves bandwidth. */
    PROGRESSIVE
}

/**
 * Cache-level default streaming behaviour for video sessions, applied when the
 * matching [StreamingSessionOptions] field is left unset. Mirrors the web
 * `MediaCacheConfig.videoPrefetch` and the native `mc_config_t` prefetch fields.
 */
data class VideoPrefetchConfig(
    /** Default sequential head-first ([VideoDownloadMode.PROGRESSIVE]) vs whole-file ([VideoDownloadMode.FULL]). */
    val downloadMode: VideoDownloadMode = VideoDownloadMode.PROGRESSIVE,
    /** One-shot head warm in bytes. `0` = none. Wins over [prefetchSeconds]. */
    val prefetchBytes: Long = 0L,
    /** One-shot head warm in seconds. `0` = none. Ignored when [prefetchBytes] > 0. */
    val prefetchSeconds: Long = 0L,
    /** Sliding window kept buffered AHEAD of the playhead, in SECONDS. `0` = native default (10s). */
    val fetchAheadSeconds: Long = 0L,
)

/**
 * Index write cadence (mirrors the web/C++ `indexPersistence` group -
 * index-persistence design §5). `mode = "auto"` resolves to coalesced;
 * `"through"` writes every mutation's record immediately (O(1) per key on
 * every native index backend).
 */
data class IndexPersistenceConfig(
    val mode: String = "auto",       // "auto" | "coalesced" | "through"
    val debounceMs: Long = 100,
    val maxDelayMs: Long = 1000,
    val maxBatch: Int = 256,
)

/**
 * Cross-realm index coherence (mirrors the web/C++ `indexCoherence` group -
 * index-persistence design §5). [shared] marks this holder as a secondary
 * realm on a shared index: implies [readThrough] and turns local periodic
 * sweeps OFF (the designated eviction owner uses `readThrough = true`
 * WITHOUT `shared`). [staleMs] gates re-read frequency (0 = every read).
 */
data class IndexCoherenceConfig(
    val shared: Boolean = false,
    val readThrough: Boolean = false,
    val staleMs: Long = 0,
)

data class ProactiveSweepConfig(
    val enabled: Boolean = false,
    val targetPercent: Double = 50.0,
    val intervalHours: Double = 24.0,
)

data class IdleCacheDecayConfig(
    val enabled: Boolean = false,
    val halfLifeDays: Double = 7.0,
    val minBudgetBytes: Long = 0,
    val sweepIntervalHours: Double = 12.0,
)

/**
 * Reconciling the index against what is actually on disk.
 *
 * The cache does this once shortly after it opens, because an index that
 * over-reports its size makes eviction budget against bytes that are not there,
 * and that is something it can fix by itself. The pass runs off the critical
 * path - building a [MediaCache] does not wait for it - and by default it only
 * *repairs* accounting. Deleting is opt-in, see [removeOrphanedFiles].
 */
data class SyncConfig(
    /** Reconcile shortly after the cache opens. */
    val onStartup: Boolean = true,
    /**
     * Also reconcile on a timer. One pass per launch is usually truthful
     * enough, and a repeating timer is a background-work decision an app
     * should make knowingly.
     */
    val periodic: Boolean = false,
    /** How often [periodic] runs. */
    val intervalMs: Long = 3_600_000,
    /**
     * Let the automatic passes delete: files on disk that no index entry
     * claims, and rows whose bytes are gone. Deliberately separate from
     * [onStartup] - repairing records is safe and repeatable, deleting is
     * neither.
     *
     * Two cases decide it. A version rollback: an older build cannot read newer
     * index records, skips them, and every file they named then looks unowned.
     * And concurrency: a row written just before its bytes land reads exactly
     * like a row whose bytes are gone, so an automatic pass that pruned would
     * race the app's own writes.
     *
     * Left off, the automatic passes only repair accounting. A manual
     * `sync(removeOrphans = true)` does the lot, at a moment the app chose.
     */
    val removeOrphanedFiles: Boolean = false,
)

/**
 * Opt-in storage-pressure eviction (storage-pressure design). When the device
 * runs low on free space, the cache evicts its least important entries via
 * the configured eviction policy - instead of the OS deleting files blindly.
 *
 * Triggers when enabled:
 * - the OS `ACTION_DEVICE_STORAGE_LOW` broadcast (call
 *   [MediaCache.registerStoragePressureReceiver] once with a [Context]);
 * - the native background-cleanup thread polling free space on its tick;
 * - the [CacheSweepWorker] WorkManager sweep (app-dead coverage);
 * - manual pushes via [MediaCache.checkStoragePressure].
 */
data class StoragePressureConfig(
    val enabled: Boolean = false,
    /** React when device free space drops below this. Default 1 GB. */
    val thresholdBytes: Long = 1024L * 1024 * 1024,
    /** Evict until the device has at least this much free. Default 2 GB. */
    val targetFreeBytes: Long = 2L * 1024 * 1024 * 1024,
    /** Never shrink the cache below this. Default 10 MB. */
    val minBudgetBytes: Long = 10L * 1024 * 1024,
    /** Per-round eviction cap: "gentle" (25%), "moderate" (50%), "aggressive" (all but [minBudgetBytes]). */
    val aggressiveness: String = "moderate",
    /** At most one eviction round per this many ms. Default 60 s. */
    val cooldownMs: Long = 60_000,
)

/**
 * The unit a video is stored in and reclaimed by. Used for both
 * [CacheConfig.videoStorageMode] and [CacheConfig.videoEvictionMode], at cache
 * level and per item.
 */
enum class VideoShape(val wireValue: String) {
    /** One growable file; the video is a single eviction candidate. */
    WHOLE("whole"),
    /** Fixed-size pieces; each piece is separately reclaimable. */
    CHUNK("chunk");

    companion object {
        // @JvmStatic: the Flutter video-player plugin resolves this from Java,
        // where a plain companion function is only reachable via `.Companion`.
        @JvmStatic
        fun fromWire(value: String?): VideoShape? = when (value) {
            "whole" -> WHOLE
            "chunk" -> CHUNK
            else -> null
        }
    }
}

/**
 * Where on the device a cache keeps its bytes, named rather than spelled out as
 * a path.
 *
 * The same three names mean the same three things on iOS, and are what the
 * React Native, Capacitor and Flutter bindings expose - they all resolve
 * through [resolveBasePath] rather than each spelling out `context.cacheDir`,
 * which is how the three of them managed to disagree in the first place.
 *
 * Pass an absolute `CacheConfig.basePath` instead when you want somewhere else
 * entirely; this enum is the shorthand for the three answers almost everybody
 * wants.
 */
enum class CacheLocation(val wireValue: String) {
    /**
     * `context.cacheDir` - the default, and the honest place for a cache.
     *
     * Android reclaims it when the device runs low on storage, without asking
     * and without telling the app. That is correct for content that can be
     * re-fetched, and the reason to choose something else is not "I do not want
     * to lose it" but "re-fetching it is expensive enough to justify holding
     * space the system wants back".
     */
    CACHE("cache"),

    /**
     * `context.noBackupFilesDir` - persistent, survives storage pressure.
     *
     * `noBackupFilesDir` rather than `filesDir`, because Android Auto Backup
     * covers `filesDir` and would upload the cache to the user's Drive quota.
     * Everything here is by definition re-downloadable, so backing it up costs
     * the user quota to preserve bytes the app can fetch again. The no-backup
     * directory is excluded by construction, with no manifest rules for the app
     * to merge.
     */
    FILES("files"),

    /**
     * `getExternalFilesDir(DIRECTORY_DOCUMENTS)` - app-specific external
     * storage, still private to the app and removed with it.
     *
     * The counterpart of iOS's Documents, and the one place the three names are
     * not quite equivalent across platforms: this lands on external storage,
     * which can be a removable volume and is not covered by
     * `noBackupFilesDir`'s exclusion. Falls back to [FILES] when no external
     * volume is mounted.
     */
    DOCUMENTS("documents");

    companion object {
        /**
         * The directory name a cache takes when the app does not choose one.
         *
         * Declared here for the same reason the resolver is: it used to be
         * written out at every call site, and the copies drifted. The Swift
         * SDK said `MediaCache` while its own React Native and Capacitor
         * bridges said `mediacache`, so one app reached two directories
         * depending on which binding it went through. Android, Apple and Dart
         * now spell this same word.
         */
        const val DEFAULT_NAME = "mediacache"

        @JvmStatic
        fun fromWire(value: String?): CacheLocation? = when (value) {
            "cache" -> CACHE
            "files" -> FILES
            "documents" -> DOCUMENTS
            else -> null
        }

        /**
         * Resolve [location] + [name] to an absolute path, creating it.
         *
         * The single implementation of the mapping for Android. The bindings
         * call this rather than reimplementing it, which is the whole point:
         * before it existed, React Native resolved three locations, Capacitor
         * hardcoded `cacheDir`, and Flutter passed a relative string that could
         * not work at all.
         */
        @JvmStatic
        @JvmOverloads
        fun resolveBasePath(
            context: Context,
            location: CacheLocation = CACHE,
            name: String = DEFAULT_NAME,
        ): String {
            val base = when (location) {
                CACHE -> context.cacheDir
                FILES -> context.noBackupFilesDir
                DOCUMENTS ->
                    context.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS)
                        ?: context.noBackupFilesDir
            }
            return File(base, name).apply { mkdirs() }.absolutePath
        }
    }
}

data class CacheConfig(
    /**
     * Absolute directory this cache keeps its bytes in.
     *
     * `null`, the default, means "resolve [location] and [name] against the
     * app's own directories". That needs a `Context`, which a long-lived
     * config is the wrong place to hold, so the resolution happens at
     * construction instead - see [MediaCache.create] and [resolveBasePath].
     * An explicit path wins over both and is the escape hatch for somewhere
     * [CacheLocation] does not cover.
     *
     * Nullable where the Apple SDK's is not, for that `Context`: iOS can name
     * its caches directory from anywhere, Android cannot.
     */
    val basePath: String? = null,
    /** Which app directory [name] is created in. Ignored when [basePath] is set. */
    val location: CacheLocation = CacheLocation.CACHE,
    /** Directory name inside [location]. Ignored when [basePath] is set. */
    val name: String = CacheLocation.DEFAULT_NAME,
    val maxSizeBytes: Long = 500L * 1024 * 1024,
    /** The strategy a request uses when neither it nor its entry names one. */
    val strategy: CacheStrategy = CacheStrategy.CacheFirst,
    /**
     * Configured strategy instances, so a bare type (per request, or persisted
     * on an entry) resolves to the options given here. A duplicate or
     * unregistered type is skipped with a `config.option_downgraded` warning.
     */
    val strategies: List<CacheStrategy> = emptyList(),
    /**
     * Default TTL in seconds.
     *
     * Your explicit settings always win - server headers are only consulted when no TTL is set.
     *
     * - `null` (default) - use server Cache-Control / Expires headers. If no headers, content
     *   lives until evicted by size/policy.
     * - `0` - expire immediately (forces revalidation every time).
     * - `> 0` - explicit TTL in seconds. Server headers are completely ignored.
     *
     * Translated to the C-API sentinel `MC_TTL_UNSET` (`-1L`) at the JNI
     * boundary; `null` is the public-API representation.
     */
    val ttl: Long? = null,
    /**
     * Cap on concurrent in-flight downloads.
     *
     * `0` (the default) means "unlimited" - the underlying C++ `DownloadManager`
     * applies an internal safety ceiling (currently 64) so the worker pool stays
     * bounded on memory-constrained devices. HTTP/2 multiplexes over one
     * connection per host anyway, so the OS HTTP stack throttles long before
     * this cap is reached. Set a positive integer to impose a strict app-level
     * cap (e.g. `2` on metered connections).
     *
     * Negative values are treated as `0`.
     */
    val maxConcurrentDownloads: Int = 0,
    val cleanupIntervalMs: Long = 3_600_000,
    /**
     * Emit-side coalescing for `downloadProgress` events. The native core
     * rate-limits per key by interval (ms) **and** a minimum byte advance;
     * terminal (100%) always flushes. Defaults 100 ms / 0 bytes. Independent of
     * the `cacheProgress*` knobs. Mirrors the JS/native `downloadProgress*`.
     */
    val downloadProgressIntervalMs: Int = 100,
    val downloadProgressMinBytes: Long = 0,
    /**
     * Emit-side coalescing for `cacheProgress` (streamed-write) events. Default
     * 100 ms / 0 bytes. Mirrors the JS/native `cacheProgress*` config.
     */
    val cacheProgressIntervalMs: Int = 100,
    val cacheProgressMinBytes: Long = 0,
    /**
     * How much MediaCache reports. Everything at this severity or above reaches
     * [logger]; the rest costs an int comparison and is never built.
     *
     * Replaces the old `debug` flag, which was accepted and then ignored - it
     * never reached the native core, so setting it did nothing at all.
     */
    val logLevel: LogLevel = LogLevel.WARN,
    /**
     * Where records go. Null means nothing is emitted anywhere; set
     * [MediaCacheLogger.logcat] for a quick look, or your own sink to route
     * MediaCache into Timber, Crashlytics or Datadog.
     *
     * Records from the C++ core arrive here too, so one sink covers the whole
     * stack. Called from arbitrary threads - see [MediaCacheLogger].
     */
    val logger: MediaCacheLogger? = null,
    /**
     * Whether `trace` records cross from C++ into [logger].
     *
     * Off because trace fires per chunk - thousands per second across
     * concurrent downloads - and each crossing is a JNI call plus a HashMap.
     * With it off, trace still reaches logcat, which is where someone debugging
     * chunk-level behaviour is already looking. Turn it on for a deliberate
     * deep-debug session.
     */
    val forwardTrace: Boolean = false,
    /**
     * Strip query strings and credentials from logged URLs.
     *
     * On by default because signed URLs are a first-class feature here, and an
     * unredacted one in a log aggregator is a working credential in a log
     * aggregator. Turn it off only for local debugging.
     */
    val redactUrls: Boolean = true,
    /**
     * Whether the app's cookie store is attached to cache requests.
     *
     * On, so a session your app established elsewhere - a WebView login, a
     * `fetch`, your own OkHttp client - is presented by the cache too, and a
     * `Set-Cookie` a cache request receives is stored for the next one. Cookies
     * live in the WebView store, shared with the rest of the app, exactly as
     * they do on Apple platforms via `URLSession`. The cache never keeps a
     * cookie of its own.
     *
     * Turn it off for a cache that must never send ambient credentials - a
     * shared or public asset origin, say, where a stray session cookie would
     * fragment the CDN's cache or, worse, be logged by it. A `Cookie` header
     * you pass to `get()` yourself is honoured either way, and takes precedence
     * over the store.
     */
    val cookies: Boolean = true,
    val ignoreServerHeaders: Boolean = false,
    /**
     * stale-if-error (RFC 5861): may an EXPIRED cached entry be served as a
     * last resort when the network attempt fails? Applies to `CacheFirst`,
     * `NetworkFirst`, and the too-stale `StaleWhileRevalidate` branch;
     * `CacheOnly` is exempt (it never attempts the network). A reachable
     * network always refetches - expired content is never the first choice.
     *
     *   - `null` (default) - unlimited window (serve any expired fallback),
     *   - `0`              - never serve expired content,
     *   - `> 0`            - only within N seconds past the entry's expiry.
     */
    val staleIfError: Long? = null,
    /**
     * Largest body held in memory, in bytes: a [CacheStrategy.NetworkOnly] get
     * over it fails with `BODY_TOO_LARGE` before it is read in full, and it
     * bounds a network-only video's buffered window. [GetOptions.maxInMemoryBodyBytes]
     * overrides it per request. `null` = the core default (100 MB).
     */
    val maxInMemoryBodyBytes: Long? = null,
    /**
     * Retry policy for this cache. `null` = use native defaults:
     * HTTP lane off, transport lane on (`waitForReconnect: true`,
     * `maxRetries: 3`).
     */
    val retry: RetryConfig? = null,
    /** Transport timeouts for every fetch; see [TransportTimeouts]. */
    val timeouts: TransportTimeouts? = null,
    /**
     * Negative caching - stop re-requesting an asset that keeps failing.
     * Off until `NegativeCacheConfig(enabled = true)`; see [NegativeCacheConfig].
     */
    val negativeCache: NegativeCacheConfig? = null,
    val evictionPolicy: EvictionPolicy = DecayEvictionPolicy(),
    val proactiveSweep: ProactiveSweepConfig = ProactiveSweepConfig(),
    val idleCacheDecay: IdleCacheDecayConfig = IdleCacheDecayConfig(),
    /** Opt-in storage-pressure eviction. Disabled by default. */
    val storagePressure: StoragePressureConfig = StoragePressureConfig(),
    /**
     * Reconciling the index against the disk. Defaults reconcile once per
     * launch and delete nothing; see [SyncConfig].
     */
    val sync: SyncConfig = SyncConfig(),
    /**
     * How a streamed video's bytes are laid out. `null` (default) means "not
     * specified", which resolves to [VideoShape.WHOLE] - one growable file -
     * except where asking for chunk eviction promotes it (see
     * [videoEvictionMode]).
     *
     * Ignored for HLS/DASH: adaptive segments are already separate objects at
     * manifest sizes, so adaptive parents are always chunk-stored.
     */
    val videoStorageMode: VideoShape? = null,
    /**
     * What unit eviction reclaims from a video. `null` (default) resolves to
     * [VideoShape.WHOLE] - the whole video is one eviction candidate.
     * [VideoShape.CHUNK] makes individual chunks candidates, and is what turns
     * on the per-write chunk bookkeeping, so it costs nothing unless asked for.
     *
     * Asking for chunk eviction without naming a storage mode promotes storage
     * to chunk as well, since whole files have nothing to reclaim piecewise.
     * Asking for it against an explicit [VideoShape.WHOLE] storage is refused
     * with a warning and falls back to whole eviction.
     */
    val videoEvictionMode: VideoShape? = null,
    /**
     * The chunk unit in bytes: the segment-file size for chunk storage, and the
     * granularity at which chunk eviction reclaims. Progressive video only -
     * adaptive segment sizes come from the manifest.
     */
    val chunkSizeBytes: Long = 4L * 1024 * 1024,
    /**
     * Cache-level default streaming behaviour for video sessions. A per-session
     * [StreamingSessionOptions] override always wins; these apply when the
     * corresponding field is left unset at the session level. Mirrors the web
     * `MediaCacheConfig.videoPrefetch`.
     */
    val videoPrefetch: VideoPrefetchConfig = VideoPrefetchConfig(),
    val includeQueryString: Boolean = true,
    /**
     * On-disk layout for cached entries inside [basePath]. See the
     * cross-platform `StorageLayout` docs for full semantics.
     * Default: `"mirror"` - cacheKey path segments preserved as folders.
     */
    val layout: String = "mirror",
    /**
     * Cache-level default naming strategy applied when a per-call
     * `naming` override is absent. Default: `"original"` (URL basename).
     */
    val naming: String = "original",
    val resolveSignedUrl: SignedUrlResolver? = null,
    /**
     * Native C++ cache plugins registered via `registerCachePluginFactory()` in C++.
     *
     * Plugins run entirely in C++ - bytes never cross the Kotlin ↔ C++ bridge.
     * See [NativeCustomCachePlugin] for how to register and use plugin types.
     */
    val plugins: List<NativeCustomCachePlugin> = emptyList(),
    /**
     * Host-swappable raw-bytes backend selected by type name (design §11).
     * `"sqlite"` selects the bundled SQLite store; a custom backend is the type
     * name an app registered via `registerStorageAdapterFactory()` from its own
     * C++. `null`/empty = the default filesystem store. [storageAdapterConfig]
     * carries small scalar params for the factory (no bytes cross the bridge);
     * `basePath` is injected automatically.
     */
    val storageAdapterType: String? = null,
    val storageAdapterConfig: Map<String, Any>? = null,
    /**
     * Host-swappable metadata-index backend selected by type name (design §11).
     * `"sqlite"` selects the bundled SQLite index. `null`/empty = the default
     * filesystem index. [indexAdapterConfig] carries scalar params for a custom
     * factory.
     */
    val indexAdapterType: String? = null,
    val indexAdapterConfig: Map<String, Any>? = null,
    /** Index write cadence (index-persistence design §5). Null = defaults. */
    val indexPersistence: IndexPersistenceConfig? = null,
    /** Cross-realm index coherence (index-persistence design §5). Null = off. */
    val indexCoherence: IndexCoherenceConfig? = null,
) {
    /**
     * The directory this config actually points at: [basePath] when it is set,
     * otherwise [location] and [name] resolved against [context] (creating it,
     * as [CacheLocation.resolveBasePath] does).
     *
     * Useful on its own - an app that let the SDK choose can still find out
     * where its bytes went - and it is what [MediaCache.create] and the sweep
     * scheduler call so that both spellings of a config name one directory.
     */
    fun resolveBasePath(context: Context): String =
        basePath ?: CacheLocation.resolveBasePath(context, location, name)

    /** This config with [basePath] filled in, so it no longer needs a `Context`. */
    internal fun withResolvedBasePath(context: Context): CacheConfig =
        if (basePath != null) this else copy(basePath = resolveBasePath(context))
}

/**
 * Result of [MediaCache.get] - a resolved cached media entry.
 *
 * Renamed `uri` → `src` (April 2026) to match the canonical field name
 * used by the cross-platform [CachedMedia] types (TS / Dart / Swift) and
 * the `useCachedMedia` hooks. Pass [src] straight to
 * `BitmapFactory.decodeFile` / `MediaItem.fromUri`.
 *
 * A result with no file behind it has a private `content://` [src] that opens
 * while this result is reachable (or until [release]): a
 * [CacheStrategy.NetworkOnly] result, held in memory, and a result from a
 * storage adapter that keeps no files (SQLite, an encrypting store), streamed
 * through the cache. Load it with a `ContentResolver` consumer - Glide, Coil,
 * `ImageView.setImageURI` - rather than as a file path.
 */
data class CachedMedia(
    val src: String,
    val fromCache: Boolean,
    val sizeBytes: Long,
    val cacheKey: String,
    /**
     * True when the get failed and a plugin's `handlerDidError` answered it
     * with another stored entry - a placeholder, an offline page. [cacheKey]
     * is that entry's; the failure is logged as `plugin.fallback_served`.
     */
    val fromFallback: Boolean = false,
) {
    /**
     * The in-memory body of a network-only result, which [src] serves as a
     * `content://` URI; null for stored results. Outside the constructor so it
     * stays out of `equals`/`hashCode`, which would compare arrays by reference.
     */
    internal var body: ByteArray? = null
        private set

    /** Reads a stored body that has no file; null for the rest. */
    internal var storedBody: StoredBody? = null
        private set
    private var released = false

    /** True for a network-only result whose body [data] returns from memory (until [release]). */
    val isInMemory: Boolean get() = body != null

    internal val hasBody: Boolean get() = body != null || storedBody != null
    internal val bodySize: Long get() = body?.size?.toLong() ?: storedBody?.size ?: 0L

    internal constructor(
        src: String, fromCache: Boolean, sizeBytes: Long, cacheKey: String,
        body: ByteArray?, storedBody: StoredBody? = null, fromFallback: Boolean = false,
    ) : this(src, fromCache, sizeBytes, cacheKey, fromFallback) {
        this.body = body
        this.storedBody = storedBody
    }

    /**
     * Stop serving [src] now rather than when this result is garbage
     * collected: the `content://` URI stops opening and [data] throws, and a
     * network-only body is freed. Optional - it all goes anyway once nothing
     * references this result. A no-op when [src] is a file.
     *
     * The `content://` [src] is tied to this instance, not to a [copy] of it.
     */
    fun release() {
        if (!hasBody) return
        body = null
        storedBody = null
        released = true
        if (src.startsWith("content://")) ResultBodies.release(android.net.Uri.parse(src))
    }

    internal fun writeBodyTo(out: java.io.OutputStream) {
        body?.let { return out.write(it) }
        val stored = storedBody ?: throw java.io.IOException("body for '$cacheKey' was released")
        stored.copyTo(out)
    }

    /**
     * Strip `file://` prefix from [src] so the path is usable with [File].
     * Crash-safe - non-`file://` schemes (HLS proxy URLs, etc.) are returned
     * as-is and will fail at [File.readBytes] time with a meaningful error.
     */
    private fun srcAsFile(): File {
        if (released) throw java.io.IOException("body for '$cacheKey' was released")
        val path = if (src.startsWith("file://")) src.removePrefix("file://") else src
        return File(path)
    }

    /**
     * Read the cached body as a raw byte array.
     *
     * Mirrors `Response.arrayBuffer()` / the cross-platform
     * `CachedMedia.data()` method on TS / Swift / Dart. A network-only result
     * returns its in-memory body; a stored body with no file is read through
     * the cache's storage adapter; anything else is read directly from the
     * on-disk cache file pointed to by [src] - bytes never cross the JNI
     * bridge. Throws [java.io.IOException] when the file is missing,
     * unreadable, or [src] is a non-`file://` URI, and when a body with no
     * file is no longer stored.
     *
     * Wrap in `withContext(Dispatchers.IO) { ... }` for use in coroutines -
     * disk reads will block the calling thread.
     */
    fun data(): ByteArray = body ?: storedBody?.readAll() ?: srcAsFile().readBytes()

    /** Read the cached body as a UTF-8 string (mirrors `Response.text()`). */
    fun text(charset: java.nio.charset.Charset = Charsets.UTF_8): String = data().toString(charset)

    /** Read and JSON-parse the cached body as a [JSONObject]. */
    fun json(): JSONObject = JSONObject(text())

    /** Read and JSON-parse the cached body as a [JSONArray]. */
    fun jsonArray(): JSONArray = JSONArray(text())
}

data class SignedUrlResult(
    val url: String,
    val expiresAt: Long = 0,  // epoch ms, 0 = unknown
)

fun interface SignedUrlResolver {
    fun resolve(cacheKey: String): SignedUrlResult
}

/**
 * Options accepted by [MediaCache.put]. A strict superset of [GetOptions]
 * (every field is persisted onto the entry as a "request default" - see the
 * 3-tier resolution model in the README), with put-specific extras like
 * [credentials], [naming], [filename], and [version].
 *
 * For URL-less puts (`url == null` on `MediaCache.put`), [cacheKey] is
 * REQUIRED - the call will throw [IllegalArgumentException] otherwise.
 *
 * Defaults match [GetOptions] exactly so a `cache.put(url, bytes)` with no
 * options behaves like a freshly-fetched entry.
 */
data class PutOptions(
    val strategy: CacheStrategy = CacheStrategy.CacheFirst,
    val ttl: Long? = null,
    val cacheKey: String? = null,
    val ignoreServerHeaders: Boolean = false,
    val tags: List<String> = emptyList(),
    val headers: Map<String, String> = emptyMap(),
    val pinned: Boolean = false,
    val includeQueryString: Boolean? = null,
    val priority: DownloadPriority = DownloadPriority.NORMAL,
    val retry: RetryConfig? = null,
    /** "include" | "omit" | "same-origin" - null = inherit cache config. */
    val credentials: String? = null,
    /** "original" | "uuid" - null = inherit cache config. */
    val naming: String? = null,
    /** Override the on-disk filename for this entry. */
    val filename: String? = null,
    /** Optional version stamp persisted on the entry. */
    val version: String? = null,
)

data class GetOptions(
    /**
     * `null` (default) = unset: the strategy stored on the entry, else
     * [CacheConfig.strategy]. Any non-null value - `CacheFirst`
     * included - overrides both.
     */
    val strategy: CacheStrategy? = null,
    /**
     * TTL in seconds for this request. Overrides config-level [CacheConfig.ttl].
     *
     * - `null` (default) - fall through to [CacheConfig.ttl], then server headers.
     * - `0` - expire immediately.
     * - `> 0` - explicit TTL. Server headers are completely ignored.
     *
     * Translated to the C-API sentinel `MC_TTL_UNSET` (`-1L`) at the JNI
     * boundary; `null` is the public-API representation.
     */
    val ttl: Long? = null,
    val cacheKey: String? = null,
    /**
     * When `true` and no explicit TTL is set, server Cache-Control / Expires headers are
     * ignored and content is cached indefinitely (Cache-Everything Mode).
     * Does NOT affect the fetching strategy.
     */
    val ignoreServerHeaders: Boolean = false,
    val tags: List<String> = emptyList(),
    val headers: Map<String, String> = emptyMap(),
    val resolveSignedUrl: SignedUrlResolver? = null,
    val pinned: Boolean = false,
    val includeQueryString: Boolean? = null,
    /**
     * Download priority for this request. Mirrors the cross-platform
     * [DownloadPriority] enum surfaced on every other binding's `GetOptions`
     * (web `CacheRequestOptions.priority`, RN `BackendGetOptions.priority`,
     * Capacitor `GetOptions.priority`, Flutter `GetOptions.priority`,
     * Swift `GetOptions.priority`). The C++ engine schedules concurrent
     * downloads using this value - high-priority requests preempt the
     * queue ahead of normal/low/background ones.
     *
     * Default: [DownloadPriority.NORMAL]. Added in Bucket B5 (April 2026)
     * to close the field-set parity gap.
     */
    val priority: DownloadPriority = DownloadPriority.NORMAL,
    /**
     * Per-request retry override. `null` fields inherit from the cache-level
     * [CacheConfig.retry] via shallow-merge in the native layer.
     */
    val retry: RetryConfig? = null,
    /** Per-request transport timeouts; `null` fields inherit [CacheConfig.timeouts]. */
    val timeouts: TransportTimeouts? = null,
    /**
     * Per-request negative cache override, sparse-merged over the cache policy.
     * `NegativeCacheConfig(consult = false)` is the escape hatch behind a
     * user-facing "try again": it bypasses an active suppression window for
     * this one request without erasing the history that justified it.
     */
    val negativeCache: NegativeCacheConfig? = null,
    /**
     * Per-request cap on a body held in memory, in bytes. `null` inherits
     * [CacheConfig.maxInMemoryBodyBytes].
     */
    val maxInMemoryBodyBytes: Long? = null,
    /**
     * Optional BYTE range for a slice get(), `[fromBytes, toBytes)` with `end`
     * EXCLUSIVE (matching [ByteRange]), mirroring the cross-platform top-level
     * `range` option. When set, the get serves the slice from cached bytes,
     * gap-fills the missing sub-ranges over a ranged HTTP request, and persists
     * them under the same key - enabling offline / partial playback and section
     * warming. Read the bytes back with [MediaCache.readRange] (spans segments).
     * `null` (default) = whole-resource get.
     */
    val range: ByteRange? = null,
    /**
     * Optional SECONDS window for a slice get() of a progressive (single-file)
     * MP4, mirroring the cross-platform `range: { fromSeconds, toSeconds }`. Honoured
     * only when [range] (bytes) is `null`: the native engine probes the head,
     * parses the moov, converts the window to bytes proportionally, then runs
     * the byte path. Unresolvable (non-MP4 / no reachable moov / cache-only
     * miss) → soft miss (`null`, no throw). For HLS/DASH seconds, warm via
     * [MediaCache.warmVideoSection] instead. `null` (default) = whole resource.
     */
    val rangeSeconds: SecondsRange? = null,
    /**
     * Change-detection **re-render stamp** written onto the entry (web `version`);
     * `null` = unset. Not a version store and not part of the cache key - the C++
     * core persists it via `applyRequestDefaultsToEntry` on every resolve (hit or
     * download), and the read side derives a stamp (ETag → version → size) so
     * reactive consumers re-render when the bytes change. Full native parity
     * with put(): accepted on both `get()` and `put()`. Use a distinct
     * [cacheKey] for genuinely different variants.
     */
    val version: String? = null,
    /**
     * Opaque per-call identity for subscriber-aware cancellation, for hosts that
     * mint their own - the React Native and Capacitor bridges do, because the
     * handle a user cancels lives in JavaScript while the fetch runs down here.
     * `0` (the default) lets [MediaCache.get] mint one, which is what direct
     * Kotlin callers want; [Handle.cancel] then uses whichever id was used.
     *
     * Only meaningful alongside [MediaCache.cancelDownloadRequest]. It is not a
     * cache-key discriminator and is never persisted.
     */
    val requestId: Long = 0L,
) {
    companion object {
        /**
         * Parse the JSON option bundle the forked video player serializes into
         * `CreationOptions.streamOptionsJson` into a [GetOptions]. Wire keys
         * mirror the MethodChannel `get()` payload (strategy/ttl/cacheKey/
         * ignoreServerHeaders/tags/headerKeys+headerValues/pinned/priority/
         * includeQueryString/retryConfigJson). Returns `null` for null/blank
         * input so callers can fall back to the narrow streaming path.
         * `resolveSignedUrl` is intentionally unrepresented (a callback can't
         * be serialized; resolve the URL in Dart and pass the resolved `url`).
         */
        @JvmStatic
        fun fromJsonString(json: String?): GetOptions? {
            if (json.isNullOrBlank()) return null
            return try {
                val o = org.json.JSONObject(json)
                val strategy = strategyFromJson(o.opt("strategy"))
                val priority = if (o.has("priority"))
                    DownloadPriority.entries.getOrElse(o.getInt("priority")) { DownloadPriority.NORMAL }
                else DownloadPriority.NORMAL
                val ttl = if (o.has("ttl")) o.getLong("ttl").let { if (it < 0) null else it } else null
                val tags = o.optJSONArray("tags")?.let { arr ->
                    (0 until arr.length()).map { arr.getString(it) }
                } ?: emptyList()
                val headers = mutableMapOf<String, String>()
                val hk = o.optJSONArray("headerKeys")
                val hv = o.optJSONArray("headerValues")
                if (hk != null && hv != null) {
                    val n = minOf(hk.length(), hv.length())
                    for (i in 0 until n) headers[hk.getString(i)] = hv.getString(i)
                }
                val includeQs = if (o.has("includeQueryString")) o.getBoolean("includeQueryString") else null
                GetOptions(
                    strategy = strategy,
                    ttl = ttl,
                    cacheKey = if (o.has("cacheKey")) o.getString("cacheKey") else null,
                    ignoreServerHeaders = o.optInt("ignoreServerHeaders", 0) != 0,
                    tags = tags,
                    headers = headers,
                    pinned = o.optBoolean("pinned", false),
                    includeQueryString = includeQs,
                    priority = priority,
                    retry = if (o.has("retryConfigJson")) RetryConfig.fromJsonString(o.getString("retryConfigJson")) else null,
                    timeouts = TransportTimeouts.fromJson(o.optJSONObject("timeouts")),
                    maxInMemoryBodyBytes = if (o.has("maxInMemoryBodyBytes")) o.getLong("maxInMemoryBodyBytes") else null,
                    version = if (o.has("version")) o.getString("version") else null,
                )
            } catch (e: Exception) {
                null
            }
        }
    }
}

/**
 * Per-session options for the streaming verbs (`prefetchStream`,
 * `dataSourceFactory`). Composes the per-request [GetOptions] bundle (Kotlin
 * `data class` can't inherit another, so we embed it as [request]) and layers
 * the streaming-only knobs on top - mirroring web `StreamOptions` and the RN
 * `StreamingSessionOptions`. Keeps `get()`/`put()`'s [GetOptions] clean of
 * streaming-only fields.
 */
data class StreamingSessionOptions @JvmOverloads constructor(
    /** The per-request bundle applied to the streamed entry (ttl/tags/headers/…). */
    val request: GetOptions = GetOptions(),
    /** Sequential head-first (`PROGRESSIVE`) vs whole-file (`FULL`). */
    val downloadMode: VideoDownloadMode = VideoDownloadMode.PROGRESSIVE,
    /** One-shot head warm (bytes). `0` = unset → cache-level default. Wins over [prefetchSeconds]. */
    val prefetchBytes: Long = 0L,
    /** One-shot head warm (seconds). `0` = unset. Resolved natively (probe + moov). */
    val prefetchSeconds: Long = 0L,
    /**
     * Sliding fetch-ahead window kept buffered AHEAD of the playhead, in
     * SECONDS. Distinct from the one-shot head warm above. `0` = unset →
     * default (10s). Mirrors web `StreamOptions.fetchAheadSeconds`.
     */
    val fetchAheadSeconds: Long = 0L,
    /**
     * Per-session overrides of the cache-level video shape. `null` inherits.
     * See [CacheConfig.videoStorageMode] / [CacheConfig.videoEvictionMode] for
     * how the two reconcile.
     */
    val videoStorageMode: VideoShape? = null,
    val videoEvictionMode: VideoShape? = null,
    /** Per-session chunk unit in bytes. `0` = inherit the cache-level value. */
    val chunkSizeBytes: Long = 0L,
    /**
     * Rendition / bitrate selection for adaptive (HLS/DASH) sources - caps
     * player ABR (`DefaultTrackSelector.setMaxVideoBitrate`). `null`/`"highest"`/
     * `"auto"` = uncapped; `"lowest"`; or a bits/sec cap (`"2500000"`/`"2500k"`/
     * `"2.5M"`). No-op for a progressive source. Mirrors web `StreamOptions.bitrate`.
     * Declared last, and the primary constructor is `@JvmOverloads`, so existing
     * positional callers - including Java ones that can't use Kotlin default
     * args - stay compatible via the generated shorter-arity constructors.
     */
    val bitrate: String? = null,
) {
    companion object {
        /**
         * Parse the JSON option bundle the forked video player / RN view manager
         * serializes into a [StreamingSessionOptions]. The per-request subset is
         * delegated to [GetOptions.fromJsonString]; streaming-only keys
         * (prefetchBytes/prefetchSeconds/fetchAheadSeconds and the video shape)
         * are read here.
         */
        @JvmStatic
        fun fromJsonString(json: String?): StreamingSessionOptions? {
            if (json.isNullOrBlank()) return null
            val req = GetOptions.fromJsonString(json) ?: GetOptions()
            return try {
                val o = org.json.JSONObject(json)
                StreamingSessionOptions(
                    request = req,
                    prefetchBytes = o.optLong("prefetchBytes", 0L),
                    prefetchSeconds = o.optLong("prefetchSeconds", 0L),
                    fetchAheadSeconds = o.optLong("fetchAheadSeconds", 0L),
                    bitrate = if (o.has("bitrate")) o.optString("bitrate", "").ifEmpty { null } else null,
                    videoStorageMode = VideoShape.fromWire(o.optString("videoStorageMode", "")),
                    videoEvictionMode = VideoShape.fromWire(o.optString("videoEvictionMode", "")),
                    chunkSizeBytes = o.optLong("chunkSizeBytes", 0L),
                )
            } catch (e: Exception) {
                StreamingSessionOptions(request = req)
            }
        }
    }
}

data class CacheStats(
    val totalSizeBytes: Long,
    val maxSizeBytes: Long,
    val entryCount: Int,
    val usagePercent: Double,
    val activeDownloads: Int,
    val queuedDownloads: Int
)

/**
 * Metadata describing a cached entry on disk.
 *
 * Mirrors the cross-platform `CacheEntry` interface used by the
 * web `media-cache` core, the Capacitor plugin, the React Native package,
 * and the Flutter plugin. Surfaces from `listAll`, `getEntry`, and the
 * SWR revalidation events.
 */
/**
 * Persisted request defaults exposed on [CacheEntry]. Mirror of the JS
 * `entry.requestDefaults` and the C++ `CacheEntry.{strategy,priority,...}`
 * fields populated last-write-wins by every successful `put()` and `get()`.
 * Replayed on later refetches by the 3-tier resolver.
 *
 * All fields nullable - a `null` means "unset, fall through to cache
 * config at resolve time".
 */
data class RequestDefaults(
    val strategy: CacheStrategy? = null,
    val priority: DownloadPriority? = null,
    val ignoreServerHeaders: Boolean? = null,
    val includeQueryString: Boolean? = null,
    val credentials: String? = null,
    val naming: String? = null,
    /** Content version stamp (web `version`); null = unset. */
    val version: String? = null,
    val headers: Map<String, String>? = null,
    /**
     * Persisted retry policy; null = unset (falls through to cache config).
     *
     * The native index has stored this all along and the C ABI hands it to
     * every platform as `retry_config_json`. Swift was the only binding that
     * surfaced it; Dart declared the field and never filled it.
     */
    val retry: RetryConfig? = null,
    /** True iff the entry stores a non-empty refetch URL. */
    val refetchable: Boolean = false,
)

data class CacheEntry(
    val cacheKey: String,
    val url: String,
    val totalSize: Long,
    val cachedBytes: Long,
    val complete: Boolean,
    val createdAt: Long,
    val lastAccessedAt: Long,
    val expiresAt: Long,
    val tags: List<String>,
    val pinned: Boolean = false,
    val chunkIndex: Long = -1,
    val chunkCount: Int = 0,
    val cachedChunkCount: Int = 0,
    /** What unit this entry evicts by, once resolved. `null` for non-video entries. */
    val videoEvictionMode: VideoShape? = null,
    val filename: String? = null,
    val requestDefaults: RequestDefaults = RequestDefaults(),
)

data class CacheMetrics(
    val totalRequests: Long,
    val cacheHits: Long,
    val cacheMisses: Long,
    val hitRate: Double,
    val totalBytesDownloaded: Long,
    val totalBytesServedFromCache: Long,
    val bandwidthSaved: Long,
    val bandwidthSavedPercent: Double,
    val avgCacheLatencyMs: Double,
    val avgNetworkLatencyMs: Double,
    val totalErrors: Long,
    val totalRetries: Long,
    val failedDownloads: Long,
    val activeDownloads: Int,
    val queuedDownloads: Int,
    val completedDownloads: Int,
    /**
     * Requests the negative cache answered from a remembered failure - the
     * origin round-trips it saved. 0 while negative caching is disabled.
     */
    val suppressedRequests: Long = 0L,
    /** Failure records currently held. A gauge, not a running total. */
    val activeFailures: Long = 0L
)

data class ByteRange(val fromBytes: Long, val toBytes: Long)

/**
 * Half-open SECONDS window `[fromSeconds, toSeconds)` for a slice get() of a progressive
 * (single-file) MP4. Mirrors the cross-platform `range: { fromSeconds, toSeconds }`.
 */
data class SecondsRange(val fromSeconds: Double, val toSeconds: Double)

/**
 * Cache-progress snapshot delivered to [MediaCache.onCacheProgress] - the
 * cached byte `ranges` plus totals, mirroring the web `cacheProgress` event so
 * a buffer bar can be driven identically across platforms.
 */
data class CacheProgress(
    val cacheKey: String,
    val cachedBytes: Long,
    val totalSize: Long,
    /** 0–100. */
    val percent: Double,
    val ranges: List<ByteRange>,
)

data class SyncResult(
    val orphanedEntries: Int,
    val orphanedFiles: Int,
    val removedFiles: Int,
    val repairedEntries: Int
)


/**
 * Zero-copy read handle backed by a memory-mapped cache file.
 * The mmap stays valid until [close] is called. Use with `use { }` for automatic cleanup.
 */
class MappedCacheData internal constructor(private var handle: Long) : java.io.Closeable {
    val buffer: java.nio.ByteBuffer = NativeBridge.getMapBuffer(handle)
        ?: throw IllegalStateException("Invalid mmap handle")

    val size: Int get() = buffer.remaining()

    override fun close() {
        val h = handle
        if (h != 0L) {
            handle = 0L
            NativeBridge.unmapFile(h)
        }
    }

    protected fun finalize() {
        close()
    }
}

class MediaCache private constructor(nativePtr: Long) {
    private val nativePtr = nativePtr
    private val connectivityPtr: Long
    /**
     * The strategy an unset [GetOptions.strategy] falls back to when the entry
     * stores none, as the core resolved it - an unknown configured type reads
     * back as [CacheStrategy.CacheFirst]. Only the type: its options stay in
     * the core, which applies them whenever a request names this type bare.
     */
    val strategy: CacheStrategy
    /**
     * This SDK's own diagnostics, at the level and sink the config asked for.
     * The ExoPlayer `DataSource`s and the buffer controller log through the
     * same instance, so playback behaviour and core behaviour interleave in one
     * stream rather than arriving in two places.
     */
    internal val log: MediaCacheLog
    @Volatile private var destroyed = false
    private var storagePressureReceiver: android.content.BroadcastReceiver? = null
    private var storagePressureReceiverContext: Context? = null

    // Parent of every background coroutine this cache spawns - get() handle
    // fetches and prefetch() batches. destroy() cancels AND joins this before
    // freeing the native cache: performBlockingGet makes a blocking,
    // non-cancellable JNI call, so cancelling alone can't stop one already on
    // the wire. If the native pointer were freed while a get() coroutine was
    // still inside it, a late DOWNLOAD_COMPLETED emit would lock the
    // already-destroyed native EventEmitter mutex and abort the process.
    private val backgroundJob = SupervisorJob()

    // Mints the per-`get()` identity that makes [Handle.cancel] subscriber-aware
    // (see [get]). Starts at 1 because the engine reads 0 as "no identity", and
    // is per-cache because that is the scope the engine's registry keys on.
    private val requestIdCounter = AtomicLong(0L)

    /**
     * Build from a config whose [CacheConfig.basePath] is already an absolute
     * path. A config that left it null has nothing to resolve against here -
     * use [create], which takes the `Context` that resolution needs.
     */
    constructor(config: CacheConfig) : this(
        initNative(config)
    )

    @JvmOverloads
    constructor(
        context: Context,
        maxSizeBytes: Long = 500L * 1024 * 1024,
        location: CacheLocation = CacheLocation.CACHE,
        name: String = CacheLocation.DEFAULT_NAME,
    ) : this(
        CacheConfig(
            basePath = CacheLocation.resolveBasePath(context, location, name),
            maxSizeBytes = maxSizeBytes
        )
    )

    init {
        val data = pendingData.remove(nativePtr)
            ?: throw IllegalStateException("Missing init data for nativePtr=$nativePtr")
        connectivityPtr = data.connectivityPtr
        strategy = CacheStrategy.fromType(NativeBridge.getStrategy(nativePtr))
        log = data.log
    }

    @Synchronized
    fun destroy() {
        if (!destroyed) {
            destroyed = true
            unregisterStoragePressureReceiver()
            unregisterRangeDataSources()
            // Drain in-flight background work before freeing the native cache.
            // `destroyed = true` already blocks new get()/prefetch() calls
            // (checkNotDestroyed); cancelAndJoin() aborts work that hasn't
            // entered native yet and then WAITS for any blocking JNI call still
            // running to return, so the native pointer is never freed out from
            // under an in-flight get() (use-after-free → native EventEmitter
            // abort).
            runBlocking { backgroundJob.cancelAndJoin() }
            NativeBridge.destroyCache(nativePtr)
            if (connectivityPtr != 0L) {
                NativeBridge.destroyConnectivityObserver(connectivityPtr)
            }
        }
    }

    fun getConnectivityObserverPtr(): Long = connectivityPtr

    /**
     * Notify the native retry engine of an external connectivity flip.
     *
     * The transport-lane retry loop parks (`waitForOnline`) when the
     * device is offline and only resumes once an `online` signal is
     * delivered through the C++ `ConnectivityObserver`. Production code
     * usually wires this up automatically via a `ConnectivityManager`
     * `NetworkCallback` (see the README setup), but tests and apps that
     * own their own connectivity tracking can poke the observer
     * directly through this helper - mirror of `MediaCache.setOnline`
     * on iOS / `MediaCache.setOnline` on the JS package.
     *
     * No-op if the cache was constructed without a connectivity observer
     * (e.g. `connectivityPtr == 0L`).
     */
    fun setOnline(online: Boolean) {
        checkNotDestroyed()
        if (connectivityPtr != 0L) {
            NativeBridge.setOnline(connectivityPtr, online)
        }
    }

    protected fun finalize() {
        destroy()
    }

    private fun checkNotDestroyed() {
        check(!destroyed) { "MediaCache has been destroyed" }
    }

    // ─── Main API ─────────────────────────────────────────────────────
    //
    // `get(...)` returns a [Handle] synchronously - the actual fetch is
    // dispatched onto [Dispatchers.IO] via the cache's internal
    // `getScope`. This matches the iOS / JS shape:
    //
    //     val handle = cache.get(url)         // non-blocking
    //     val entry  = handle.await()          // suspending - resolves
    //                                          //   CachedMedia? when ready
    //     handle.on(EventType.DOWNLOAD_PROGRESS) { ev -> … }
    //     handle.cancel()                      // abort in-flight fetch
    //
    // For callers that *must* block (legacy fetchers, ExoPlayer's
    // synchronous data sources, …) [getBlocking] is preserved as an
    // escape hatch - it runs the same native call, just without the
    // Handle wrapper.

    fun get(
        url: String,
        strategy: CacheStrategy? = null,
        ttl: Long? = null
    ): Handle = get(url, GetOptions(strategy = strategy, ttl = ttl))

    fun get(url: String, options: GetOptions): Handle {
        checkNotDestroyed()
        val resolvedCacheKey = cacheKey(url, options)
        // Identity for this one fetch, so that [Handle.cancel] can say "*this*
        // caller is done" rather than "stop this key". Several handles on the
        // same key share one download in the C++ engine; without an id the first
        // cancel would abort it for all of them and discard the bytes. A host
        // bridge that owns the user-visible handle supplies its own id (see
        // [GetOptions.requestId]); everyone else gets one minted here.
        val requestId = if (options.requestId != 0L) options.requestId
                        else requestIdCounter.incrementAndGet()
        val identifiedOptions = options.copy(requestId = requestId)
        // Per-handle scope - cancelling the handle cancels exactly its
        // own fetch coroutine without touching sibling handles. The
        // [SupervisorJob] keeps state-mirror coroutines (in [Handle])
        // independent so a single failure doesn't bring the whole
        // handle scope down.
        val handleScope = CoroutineScope(Dispatchers.IO + SupervisorJob(backgroundJob))
        val deferred = handleScope.async { performBlockingGet(url, identifiedOptions) }
        return makeHandle(url, resolvedCacheKey, deferred, handleScope, requestId)
    }

    /**
     * Internal helper used by [get] and [getBlocking] to invoke the
     * native fetch synchronously. Kept `internal` so the handle
     * factory can call it from inside [Dispatchers.IO]; everything in
     * the public API that needs an awaitable should use [get].
     *
     * [GetOptions.requestId] identifies this caller to the engine's cancel
     * bookkeeping. `0` means "no identity", which is right for a bare
     * [getBlocking] and anything else with no handle to cancel through: the fetch
     * still holds the shared download up while it runs, it just cannot be
     * withdrawn individually.
     */
    internal fun performBlockingGet(url: String, options: GetOptions): CachedMedia? {
        checkNotDestroyed()
        return parseGetResult(NativeBridge.get(
            nativePtr, url,
            options.strategy?.type, options.strategy?.configJson, options.ttl ?: -1L,
            options.cacheKey, if (options.ignoreServerHeaders) 1 else 0,
            options.tags.toTypedArray(),
            options.headers.keys.toTypedArray(),
            options.headers.values.toTypedArray(),
            options.resolveSignedUrl,
            if (options.pinned) 1 else 0,
            when (options.includeQueryString) { null -> -1; true -> 1; false -> 0 },
            options.retry?.toJsonString(),
            options.priority.value,
            options.range?.fromBytes ?: -1L,
            options.range?.toBytes ?: -1L,
            options.rangeSeconds?.fromSeconds ?: -1.0,
            options.rangeSeconds?.toSeconds ?: -1.0,
            // Change-detection re-render stamp (parity with put()); the C++ core
            // writes it onto the entry on every resolve (hit or download).
            options.version,
            options.requestId,
            options.negativeCache?.toJsonString(),
            options.timeouts?.connectMs ?: 0L,
            options.timeouts?.stallMs ?: 0L,
            options.maxInMemoryBodyBytes ?: 0L,
        ), wholeFile = options.range == null && options.rangeSeconds == null)
    }

    /**
     * Blocking companion to [get]. Throws [MediaCacheException] when the
     * strategy cannot produce a result - a failed download with nothing
     * servable cached, or a `CACHE_ONLY` miss (`code == "CACHE_ONLY_MISS"`).
     * Returns `null` only for soft misses (e.g. an unresolvable
     * seconds-range window).
     */
    fun getBlocking(
        url: String,
        strategy: CacheStrategy? = null,
        ttl: Long? = null
    ): CachedMedia? = getBlocking(url, GetOptions(strategy = strategy, ttl = ttl))

    /** See the strategy/ttl overload - throws [MediaCacheException] on failure. */
    fun getBlocking(url: String, options: GetOptions): CachedMedia? =
        performBlockingGet(url, options)

    /**
     * Is there an entry for this URL or cache key?
     *
     * Accepts either - the argument is tried as a key first, then resolved as a
     * URL - so passing the URL you called [get] with is always correct.
     *
     * Existence only: an expired entry returns `true`, and so does a video with
     * a single byte range cached. For "can I play this offline?" inspect the
     * entry's coverage instead.
     */
    fun has(urlOrCacheKey: String): Boolean {
        checkNotDestroyed()
        return NativeBridge.has(nativePtr, urlOrCacheKey)
    }

    // Prefetch ───────────────────────────────────────────────────────────

    /**
     * Warm the cache with N whole files, low priority, fire-and-forget. Each
     * URL is fetched exactly like [get] (cache-first by default →
     * **idempotent**, a no-op for already-fresh entries) at
     * [DownloadPriority.LOW] unless the caller sets another priority explicitly.
     * Returns immediately; per-URL failures are swallowed (fire-and-forget).
     *
     * Single URL - `options` are that URL's own (a per-URL [GetOptions.cacheKey]
     * is allowed here).
     */
    @JvmOverloads
    fun prefetch(url: String, options: GetOptions = GetOptions()) {
        prefetch(listOf(PrefetchItem(url, options)), null)
    }

    /**
     * Shared batch - `options` apply to every URL. A [GetOptions.cacheKey] on
     * shared options is **ignored** (it would collide across URLs).
     */
    @JvmName("prefetchUrls")
    @JvmOverloads
    fun prefetch(urls: List<String>, options: GetOptions = GetOptions()) {
        prefetch(urls.map { PrefetchItem(it) }, options)
    }

    /**
     * Per-item batch (canonical) - each [PrefetchItem]'s `options` override
     * `shared` (item wins per field; `tags` are unioned). The only form that can
     * set a per-URL [GetOptions.cacheKey].
     */
    @JvmName("prefetchItems")
    @JvmOverloads
    fun prefetch(items: List<PrefetchItem>, shared: GetOptions? = null) {
        checkNotDestroyed()
        if (items.isEmpty()) return
        // Fire-and-forget on a background scope: each item runs the full get()
        // path (idempotent cache-first, real key resolution, honors options) and
        // enqueues on the shared native download queue (concurrency cap + dedup
        // preserved). Never awaited; per-URL failures are swallowed.
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob(backgroundJob))
        for (item in items) {
            val merged = mergePrefetchOptions(shared, item.options)
            scope.launch { runCatching { performBlockingGet(item.url, merged) } }
        }
    }

    /**
     * Merge a batch's [shared] options with one item's [options]: item wins per
     * field, `tags` are UNIONED, `cacheKey` is taken ONLY from the item (a
     * shared cacheKey would collide across the batch, so it is dropped), and
     * `priority` defaults to [DownloadPriority.LOW] when neither layer set a
     * non-default one. Mirrors the JS/C++ core merge.
     */
    private fun mergePrefetchOptions(shared: GetOptions?, item: GetOptions?): GetOptions {
        val s = shared ?: GetOptions()
        val i = item
        val tags = (s.tags + (i?.tags ?: emptyList())).distinct()
        val strategy = i?.strategy ?: s.strategy
        var priority =
            if (i != null && i.priority != DownloadPriority.NORMAL) i.priority else s.priority
        if (priority == DownloadPriority.NORMAL) priority = DownloadPriority.LOW
        return GetOptions(
            strategy = strategy,
            ttl = i?.ttl ?: s.ttl,
            cacheKey = i?.cacheKey,  // item-only (shared cacheKey dropped)
            ignoreServerHeaders = (i?.ignoreServerHeaders ?: false) || s.ignoreServerHeaders,
            tags = tags,
            headers = s.headers + (i?.headers ?: emptyMap()),
            resolveSignedUrl = i?.resolveSignedUrl ?: s.resolveSignedUrl,
            pinned = (i?.pinned ?: false) || s.pinned,
            includeQueryString = i?.includeQueryString ?: s.includeQueryString,
            priority = priority,
            retry = i?.retry ?: s.retry,
            timeouts = TransportTimeouts(
                connectMs = i?.timeouts?.connectMs ?: s.timeouts?.connectMs,
                stallMs = i?.timeouts?.stallMs ?: s.timeouts?.stallMs,
            ),
            range = i?.range ?: s.range,
            rangeSeconds = i?.rangeSeconds ?: s.rangeSeconds,
            version = i?.version ?: s.version,
        )
    }

    /**
     * Insert a fully-formed blob into the cache without going through the
     * fetch path. Mirrors `MediaCache.put` on every other binding (web,
     * Swift, Flutter, Capacitor, RN).
     *
     * **URL handling.** [url] may be `null` for "URL-less" puts - in that
     * case [PutOptions.cacheKey] is REQUIRED (throws
     * [IllegalArgumentException] otherwise). When provided, the URL is
     * stored on the entry and used for refetches once the entry expires.
     * URL-less entries are evicted on TTL expiry rather than refetched.
     *
     * **Option persistence.** Every persistable field on [options] is
     * written onto the resulting entry as a "request default" and replayed
     * on later refetches via the 3-tier resolver
     * (call > entry > cache config). See the README's `## Request defaults`
     * section.
     *
     * Returns the canonical cache key used to store the entry. Suspending
     * because the I/O happens on [Dispatchers.IO].
     */
    suspend fun put(
        url: String?,
        data: ByteArray,
        options: PutOptions = PutOptions(),
    ): String = withContext(Dispatchers.IO) { putBlocking(url, data, options) }

    /** Blocking variant of [put] for non-coroutine call sites. */
    fun putBlocking(
        url: String?,
        data: ByteArray,
        options: PutOptions = PutOptions(),
    ): String {
        checkNotDestroyed()
        require(!(url.isNullOrEmpty() && options.cacheKey.isNullOrEmpty())) {
            "MediaCache.put: cacheKey is required when url is null"
        }
        val cacheKey = NativeBridge.put(
            nativePtr, url, data, options.ttl ?: -1L,
            options.cacheKey, if (options.ignoreServerHeaders) 1 else 0,
            options.tags.toTypedArray(),
            options.headers.keys.toTypedArray(),
            options.headers.values.toTypedArray(),
            if (options.pinned) 1 else 0,
            when (options.includeQueryString) { null -> -1; true -> 1; false -> 0 },
            options.retry?.toJsonString(),
            options.strategy.type, options.strategy.configJson,
            options.priority.value,
            options.credentials, options.naming, options.filename, options.version
        )
        return cacheKey ?: throw IllegalStateException(
            "MediaCache.put: native put returned null (cache_key required for URL-less puts)"
        )
    }

    /**
     * Variant of [put] that adopts an existing on-disk file rather than
     * accepting bytes in memory. Hot-path optimisation for callers who
     * already have the bytes on disk (downloaded video, exported asset,
     * temp file) - the bytes never enter user-space buffers.
     *
     * @param srcPath Absolute path to the source file. MUST live outside
     *   the cache's storage tree.
     * @param move `true` to use `rename(2)` semantics (atomic when same
     *   filesystem; copy + unlink fallback across filesystems). `false`
     *   (default) leaves the source in place and copies the bytes.
     *
     * Default storage filename is the basename of `srcPath` unless
     * [options.filename] is set, mirroring the Swift / RN / Flutter
     * facades. Same option-persistence semantics as [put].
     *
     * Returns the canonical cache key on success. Throws
     * [IllegalStateException] on failure (source missing/unreadable,
     * source-inside-cache, URL-less without cacheKey, write error).
     */
    suspend fun putFile(
        url: String?,
        srcPath: String,
        move: Boolean = false,
        options: PutOptions = PutOptions(),
    ): String = withContext(Dispatchers.IO) { putFileBlocking(url, srcPath, move, options) }

    /** Blocking variant of [putFile] for non-coroutine call sites. */
    fun putFileBlocking(
        url: String?,
        srcPath: String,
        move: Boolean = false,
        options: PutOptions = PutOptions(),
    ): String {
        checkNotDestroyed()
        require(srcPath.isNotEmpty()) { "MediaCache.putFile: srcPath must not be empty" }
        require(!(url.isNullOrEmpty() && options.cacheKey.isNullOrEmpty())) {
            "MediaCache.putFile: cacheKey is required when url is null"
        }
        val cacheKey = NativeBridge.putFromPath(
            nativePtr, url, srcPath, move, options.ttl ?: -1L,
            options.cacheKey, if (options.ignoreServerHeaders) 1 else 0,
            options.tags.toTypedArray(),
            options.headers.keys.toTypedArray(),
            options.headers.values.toTypedArray(),
            if (options.pinned) 1 else 0,
            when (options.includeQueryString) { null -> -1; true -> 1; false -> 0 },
            options.retry?.toJsonString(),
            options.strategy.type, options.strategy.configJson,
            options.priority.value,
            options.credentials, options.naming, options.filename, options.version
        )
        return cacheKey ?: throw IllegalStateException(
            "MediaCache.putFile: native install returned null " +
                "(source missing/unreadable, inside cache tree, or write error)"
        )
    }

    /**
     * Returns a zero-copy [MappedCacheData] backed by the cache's memory-mapped file.
     * The mapping stays valid until [MappedCacheData.close] is called.
     * Returns `null` if the key is unknown, incomplete, or the file cannot be mapped.
     */
    fun mapFile(cacheKey: String): MappedCacheData? {
        checkNotDestroyed()
        val handle = NativeBridge.mapFile(nativePtr, cacheKey)
        if (handle == 0L) return null
        return MappedCacheData(handle)
    }

    // Invalidation
    fun invalidate(cacheKey: String, mode: InvalidationMode = InvalidationMode.HARD) {
        checkNotDestroyed()
        NativeBridge.invalidate(nativePtr, cacheKey, mode == InvalidationMode.SOFT)
    }

    /**
     * Invalidate a known set of cache keys in one call, returning how many of them
     * had an entry. The bytes go one file at a time, but the index rows drop
     * together, so a reader never sees half a batch.
     */
    fun invalidateMany(cacheKeys: List<String>, mode: InvalidationMode = InvalidationMode.HARD): Int {
        checkNotDestroyed()
        return NativeBridge.invalidateMany(nativePtr, cacheKeys.toTypedArray(), mode == InvalidationMode.SOFT)
    }

    fun invalidateByTag(tag: String, mode: InvalidationMode = InvalidationMode.HARD): Int {
        checkNotDestroyed()
        return NativeBridge.invalidateByTag(nativePtr, tag, mode == InvalidationMode.SOFT)
    }

    /**
     * Fetch the most recent version of a cached entry now, whatever its strategy
     * or TTL. Sends the entry's ETag / Last-Modified unless [force], so a 304
     * renews the entry and a 200 replaces it. Partial, video and composite
     * entries come back [RevalidateStatus.UNSUPPORTED].
     *
     * Never throws for a failed fetch: that is a [RevalidateStatus.FAILED]
     * result. The old bytes are kept unless a new body broke off mid-download,
     * which drops the entry as a failed `get()` refetch does.
     */
    suspend fun revalidate(cacheKey: String, force: Boolean = false): RevalidateResult =
        withContext(Dispatchers.IO) { revalidateBlocking(cacheKey, force) }

    /** Blocking form of [revalidate], for callers that manage their own threads. */
    fun revalidateBlocking(cacheKey: String, force: Boolean = false): RevalidateResult {
        checkNotDestroyed()
        val json = JSONObject(NativeBridge.revalidate(nativePtr, cacheKey, force))
        val status = RevalidateStatus.fromWireName(json.optString("status"))
        val resolvedCacheKey = json.optString("cacheKey", cacheKey)
        val settled = status == RevalidateStatus.UPDATED || status == RevalidateStatus.NOT_MODIFIED
        fun stringOrNull(key: String): String? = if (json.has(key)) json.getString(key) else null
        return RevalidateResult(
            status = status,
            cacheKey = resolvedCacheKey,
            entry = if (settled) getEntry(resolvedCacheKey) else null,
            error = stringOrNull("error"),
            errorCode = stringOrNull("errorCode"),
            reason = stringOrNull("reason"),
        )
    }

    fun clear() {
        checkNotDestroyed()
        NativeBridge.deleteAll(nativePtr)
    }

    // ExoPlayer DataSource integration
    @UnstableApi
    fun dataSourceFactory(
        downloadMode: VideoDownloadMode = VideoDownloadMode.FULL,
        strategy: CacheStrategy = this.strategy,
        options: StreamingSessionOptions? = null,
        /**
         * Resolved cache key for the streamed entry. When set, the streaming
         * write/read path uses it verbatim as the native key (instead of the
         * request URL) - honoring a user-supplied `cacheKey` identically to
         * `get()`. `null` keeps the URL-keyed default.
         */
        cacheKey: String? = null
    ): DataSource.Factory {
        checkNotDestroyed()
        return MediaCacheDataSourceFactory(
            nativePtr, downloadMode, strategy,
            options, cacheKey
        ).also { it.log = log }
    }

    // range-source data sources (alpha-video, alpha-video-gpu)
    private val rangeSourceRegistrations = mutableMapOf<String, Any>()

    /**
     * Registers this cache with range-source under [name], for the players that read through
     * it: alpha-video and alpha-video-gpu. Give a player the name (`setDataSource(name)`, or
     * `source={{ uri, dataSource: name }}` in React Native) and its files stream through the
     * cache. See [MediaCacheRangeDataSource].
     *
     * @param options the streamed entries' options; `downloadMode` is `PROGRESSIVE` by default
     * @param keyFor the cache key for a URL, for signed URLs whose query changes
     * @return false if the app doesn't have range-source, which those players bring
     */
    @androidx.annotation.OptIn(markerClass = [UnstableApi::class])
    @JvmOverloads
    fun registerRangeDataSource(
        name: String = RANGE_DATA_SOURCE_NAME,
        options: StreamingSessionOptions = StreamingSessionOptions(),
        keyFor: ((android.net.Uri) -> String)? = null,
    ): Boolean {
        checkNotDestroyed()
        if (!RangeSourceBridge.available) return false
        synchronized(rangeSourceRegistrations) {
            rangeSourceRegistrations.remove(name)?.let { RangeSourceBridge.unregister(name, it) }
            rangeSourceRegistrations[name] = RangeSourceBridge.register(this, name, options, keyFor)
        }
        return true
    }

    /** Undoes [registerRangeDataSource]. [destroy] does this for every name. */
    @androidx.annotation.OptIn(markerClass = [UnstableApi::class])
    fun unregisterRangeDataSource(name: String = RANGE_DATA_SOURCE_NAME) {
        synchronized(rangeSourceRegistrations) {
            rangeSourceRegistrations.remove(name)?.let { RangeSourceBridge.unregister(name, it) }
        }
    }

    @androidx.annotation.OptIn(markerClass = [UnstableApi::class])
    private fun unregisterRangeDataSources() {
        synchronized(rangeSourceRegistrations) {
            rangeSourceRegistrations.forEach { (name, registration) -> RangeSourceBridge.unregister(name, registration) }
            rangeSourceRegistrations.clear()
        }
    }

    internal fun nativeHandle(): Long {
        checkNotDestroyed()
        return nativePtr
    }

    /**
     * ExoPlayer `DataSource.Factory` for **adaptive streaming (HLS/DASH)** that
     * routes every manifest, segment and key fetch through a single per-video
     * [VideoMemberStore] - "one cache entry per video".
     *
     * ExoPlayer parses the manifest itself and pulls each URL through this one
     * factory, so (unlike iOS) no local proxy or playlist rewriting is needed.
     * The first manifest request anchors the store's parent key (master
     * manifest); per-class TTLs, signed-URL resolution (resolve / reuse /
     * re-sign + retry on 401/403) and offline replay all apply via the store.
     *
     * Usage - wrap with `DefaultMediaSourceFactory` (auto-detects HLS/DASH from
     * the `MediaItem` URI) and **close the factory when the player is released**:
     * ```
     * val dsf = cache.videoMemberDataSourceFactory(
     *     VideoMemberStoreConfig(strategy = CacheStrategy.CacheFirst, format = "hls"))
     * val player = ExoPlayer.Builder(ctx)
     *     .setMediaSourceFactory(DefaultMediaSourceFactory(dsf))
     *     .build()
     * // ... later, when releasing the player:
     * player.release(); dsf.close()
     * ```
     *
     * A `null` [VideoMemberStoreConfig.resolveSignedUrl] inherits the cache-level
     * resolver. Requires `media3-exoplayer-hls` / `media3-exoplayer-dash` on the
     * classpath (declared by this SDK). One factory per video - the owned store
     * anchors its parent key to the first manifest it sees.
     */
    @UnstableApi
    fun videoMemberDataSourceFactory(
        config: VideoMemberStoreConfig = VideoMemberStoreConfig()
    ): VideoMemberDataSourceFactory {
        checkNotDestroyed()
        return VideoMemberDataSourceFactory(createVideoMemberStore(config))
    }

    // Query
    fun stats(): CacheStats {
        checkNotDestroyed()
        val json = JSONObject(NativeBridge.getStatsJSON(nativePtr))
        return CacheStats(
            totalSizeBytes = json.optLong("totalSizeBytes", 0),
            maxSizeBytes = json.optLong("maxSizeBytes", 0),
            entryCount = json.optInt("entryCount", 0),
            usagePercent = json.optDouble("usagePercent", 0.0),
            activeDownloads = json.optInt("activeDownloads", 0),
            queuedDownloads = json.optInt("queuedDownloads", 0)
        )
    }

    fun metrics(): CacheMetrics {
        checkNotDestroyed()
        val json = JSONObject(NativeBridge.getMetricsJSON(nativePtr))
        return CacheMetrics(
            totalRequests = json.optLong("totalRequests", 0),
            cacheHits = json.optLong("cacheHits", 0),
            cacheMisses = json.optLong("cacheMisses", 0),
            hitRate = json.optDouble("hitRate", 0.0),
            totalBytesDownloaded = json.optLong("totalBytesDownloaded", 0),
            totalBytesServedFromCache = json.optLong("totalBytesServedFromCache", 0),
            bandwidthSaved = json.optLong("bandwidthSaved", 0),
            bandwidthSavedPercent = json.optDouble("bandwidthSavedPercent", 0.0),
            avgCacheLatencyMs = json.optDouble("avgCacheLatencyMs", 0.0),
            avgNetworkLatencyMs = json.optDouble("avgNetworkLatencyMs", 0.0),
            totalErrors = json.optLong("totalErrors", 0),
            totalRetries = json.optLong("totalRetries", 0),
            failedDownloads = json.optLong("failedDownloads", 0),
            activeDownloads = json.optInt("activeDownloads", 0),
            queuedDownloads = json.optInt("queuedDownloads", 0),
            completedDownloads = json.optInt("completedDownloads", 0),
            suppressedRequests = json.optLong("suppressedRequests", 0),
            activeFailures = json.optLong("activeFailures", 0)
        )
    }

    fun resetMetrics() {
        checkNotDestroyed()
        NativeBridge.resetMetrics(nativePtr)
    }

    /**
     * The negative cache's record for a URL or key, or `null` if none is held.
     * See [NegativeCacheConfig].
     */
    fun getFailure(urlOrCacheKey: String): FailureRecord? {
        checkNotDestroyed()
        return FailureRecord.fromJsonString(
            NativeBridge.getFailureJSON(nativePtr, urlOrCacheKey)
        )
    }

    /**
     * Forget the failure record for one URL or key, so the next request goes to
     * the origin. Returns true if a record was held. This is what a "try again"
     * button calls; a single request that should ignore the window without
     * erasing the history wants `GetOptions(negativeCache = ...consult = false)`
     * instead.
     */
    fun clearFailure(urlOrCacheKey: String): Boolean {
        checkNotDestroyed()
        return NativeBridge.clearFailure(nativePtr, urlOrCacheKey)
    }

    /** Forget every failure record. Returns how many were dropped. */
    fun clearFailures(): Int {
        checkNotDestroyed()
        return NativeBridge.clearFailures(nativePtr)
    }

    fun listAll(): List<CacheEntry> {
        checkNotDestroyed()
        val jsonStr = NativeBridge.getIndexJSON(nativePtr)
        val arr = JSONArray(jsonStr)
        return (0 until arr.length()).map { i ->
            val obj = arr.getJSONObject(i)
            parseCacheEntry(obj)
        }
    }

    fun getEntry(cacheKey: String): CacheEntry? {
        checkNotDestroyed()
        val jsonStr = NativeBridge.getEntryJSON(nativePtr, cacheKey) ?: return null
        return parseCacheEntry(JSONObject(jsonStr))
    }

    fun bufferedRanges(cacheKey: String): List<ByteRange> {
        checkNotDestroyed()
        val raw = NativeBridge.getBufferedRanges(nativePtr, cacheKey)
        return (raw.indices step 2).map { ByteRange(raw[it], raw[it + 1]) }
    }

    fun cachedBytes(cacheKey: String): Long {
        checkNotDestroyed()
        return NativeBridge.getCachedBytes(nativePtr, cacheKey)
    }

    /**
     * Push subscription for **cache** progress on a streamed/cached `cacheKey`,
     * enriched with the cached byte `ranges`. Built on the first-class,
     * emit-side-coalesced core `CACHE_PROGRESS` event (no client polling): the
     * core pushes cachedBytes (`bytesReceived`) + totalSize (`totalBytes`) as
     * streamed bytes land, coalesced to `progressIntervalMs` (default 100 ms).
     * Each push pulls the current range list (bounded by the coalescer) so the
     * subscriber gets the full `ranges` for a buffer bar. Returns an
     * unsubscribe lambda.
     */
    fun onCacheProgress(cacheKey: String, listener: (CacheProgress) -> Unit): () -> Unit {
        checkNotDestroyed()
        // wantsRanges = true → the core rides the merged range list on every
        // emit (payload-driven, no `getBufferedRanges` round-trip per event).
        val id = onForCacheKeyRanges(cacheKey, EventType.CACHE_PROGRESS, true, object : KeyedRangeEventCallback {
            override fun onEvent(
                type: Int, eventCacheKey: String, sizeBytes: Long, percent: Double,
                bytesReceived: Long, totalBytes: Long, ranges: LongArray
            ) {
                // CacheProgress payload: bytesReceived = cachedBytes,
                // totalBytes = totalSize (0 = unknown).
                val cached = bytesReceived
                val total = if (totalBytes > 0) totalBytes
                    else NativeBridge.getTotalSize(nativePtr, eventCacheKey)
                val byteRanges = (ranges.indices step 2).map {
                    ByteRange(ranges[it], ranges[it + 1])
                }
                listener(
                    CacheProgress(
                        cacheKey = eventCacheKey,
                        cachedBytes = cached,
                        totalSize = total,
                        percent = if (total > 0) (cached.toDouble() / total) * 100.0 else 0.0,
                        ranges = byteRanges,
                    )
                )
            }
        })
        return { try { removeEventListener(id) } catch (_: Throwable) {} }
    }

    fun isComplete(cacheKey: String, totalSize: Long): Boolean {
        checkNotDestroyed()
        return NativeBridge.isComplete(nativePtr, cacheKey, totalSize)
    }

    /**
     * Reconcile the index against the disk, on the calling thread.
     *
     * Stricter than the automatic pass the cache runs at launch, which only
     * repairs accounting: here the caller has picked the moment, so a row whose
     * bytes are gone is taken at face value and dropped.
     *
     * @param removeOrphans whether to also reclaim files no index entry claims.
     *   `null` (the default) inherits [SyncConfig.removeOrphanedFiles], which is
     *   not the same as `false` - an app that configured deletion still gets it
     *   from a bare `sync()`.
     */
    fun sync(removeOrphans: Boolean? = null): SyncResult {
        checkNotDestroyed()
        val arg = removeOrphans?.let { if (it) 1 else 0 } ?: -1
        val json = JSONObject(NativeBridge.syncCache(nativePtr, arg))
        return SyncResult(
            orphanedEntries = json.optInt("orphanedEntries", 0),
            orphanedFiles = json.optInt("orphanedFiles", 0),
            removedFiles = json.optInt("removedFiles", 0),
            repairedEntries = json.optInt("repairedEntries", 0)
        )
    }

    /**
     * Feed-style stream prefetch - the native analogue of web `cache.stream()`
     * called without attaching a player. Registers `url` as a first-class cache
     * entry (so the warmed bytes obey TTL/tags/eviction and the manifest is
     * written) and warms just its head - [StreamingSessionOptions.prefetchBytes]
     * (preferred) or [StreamingSessionOptions.prefetchSeconds] - then forgets it.
     * No session is kept open; a later
     * [dataSourceFactory]/player for the same key resumes from the cached
     * head. Ideal for warming many near-viewport feed items cheaply.
     */
    fun prefetchStream(
        url: String,
        options: StreamingSessionOptions = StreamingSessionOptions()
    ) {
        checkNotDestroyed()
        val req = options.request
        val resolvedCacheKey = cacheKey(url, req)
        // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap
        // selects - parse `bitrate` to the native (preference, maxBitrate) wire
        // pair. No-op for progressive URLs (the core ignores it).
        val bitrate = BitrateOption.parse(options.bitrate)
        NativeBridge.prefetchStream(
            nativePtr, resolvedCacheKey, url,
            (req.strategy ?: this.strategy).type, req.strategy?.configJson, req.ttl ?: -1L,
            req.cacheKey, if (req.ignoreServerHeaders) 1 else 0,
            req.tags.toTypedArray(),
            req.headers.keys.toTypedArray(),
            req.headers.values.toTypedArray(),
            req.resolveSignedUrl,
            if (req.pinned) 1 else 0,
            when (req.includeQueryString) { null -> -1; true -> 1; false -> 0 },
            req.retry?.toJsonString(),
            req.priority.value,
            /* credentials */ null,
            /* version */ null,
            options.videoEvictionMode?.wireValue,
            options.prefetchBytes,
            options.prefetchSeconds,
            options.videoStorageMode?.wireValue,
            options.chunkSizeBytes,
            options.fetchAheadSeconds,
            bitrate.preference,
            bitrate.maxBitrate,
            req.timeouts?.connectMs ?: 0L,
            req.timeouts?.stallMs ?: 0L,
            req.maxInMemoryBodyBytes ?: 0L,
        )
    }

    // Downloads
    fun enqueueDownload(
        cacheKey: String,
        url: String,
        fromBytes: Long = -1,
        toBytes: Long = -1,
        priority: DownloadPriority = DownloadPriority.NORMAL
    ) {
        checkNotDestroyed()
        NativeBridge.enqueueDownload(nativePtr, cacheKey, url, fromBytes, toBytes, priority.value)
    }

    /**
     * Stop the download for [cacheKey] outright. The transfer is aborted and its
     * partial bytes discarded even if other `get()` calls were sharing it, and
     * those callers get a cancelled result - this is an imperative statement
     * about the download. [Handle.cancel] is the one that expresses a single
     * caller's waning interest, and leaves the download alone while others want
     * it.
     */
    fun cancelDownload(cacheKey: String) {
        checkNotDestroyed()
        NativeBridge.cancelDownload(nativePtr, cacheKey)
    }

    /**
     * Withdraw one caller's interest, identified by the [requestId] its `get()`
     * carried, stopping the download only if nobody else is waiting on it.
     * Backs [Handle.cancel]; see [cancelDownload] for the unconditional form.
     *
     * Public for host bridges that mint their own ids (see
     * [GetOptions.requestId]) - direct Kotlin callers should use
     * [Handle.cancel], which already carries the right id.
     */
    fun cancelDownloadRequest(cacheKey: String, requestId: Long) {
        checkNotDestroyed()
        NativeBridge.cancelDownloadRequest(nativePtr, cacheKey, requestId)
    }

    /**
     * Subscription-driven producer cadence (design §10). Retune how often the
     * `downloadProgress` (`kind` 0) or `cacheProgress` (`kind` 1) coalescer
     * emits for `cacheKey` (`"*"` = a global floor across all keys). `intervalMs` /
     * `minBytes` are the resolved values the subscription layer computed as the
     * min across live subscribers; `-1` inherits the configured default.
     */
    fun setProgressCadence(kind: Int, cacheKey: String, intervalMs: Int, minBytes: Long) {
        checkNotDestroyed()
        NativeBridge.setProgressCadence(nativePtr, kind, cacheKey, intervalMs, minBytes)
    }

    /** Remove a cadence override set via [setProgressCadence]; relaxes to the default. */
    fun clearProgressCadence(kind: Int, cacheKey: String) {
        checkNotDestroyed()
        NativeBridge.clearProgressCadence(nativePtr, kind, cacheKey)
    }

    fun cancelAllDownloads() {
        checkNotDestroyed()
        NativeBridge.cancelAllDownloads(nativePtr)
    }

    /**
     * Flush coalesced index changes to the backing store now - the explicit
     * lifecycle durability point (index-persistence design §5.6). Call from
     * `onPause`/`onStop`; clean shutdown already flushes on [destroy].
     */
    fun flushIndex() {
        checkNotDestroyed()
        NativeBridge.flushIndex(nativePtr)
    }

    fun markActive() {
        checkNotDestroyed()
        NativeBridge.markActive(nativePtr)
    }

    /**
     * Reclaim on demand down to [ProactiveSweepConfig.targetPercent] of the
     * cache budget (default 50%), returning the number of entries evicted.
     * Runs regardless of [ProactiveSweepConfig.enabled] - that flag only gates
     * the automatic background timer, not this manual call.
     */
    fun runProactiveSweep(): Int {
        checkNotDestroyed()
        return NativeBridge.runProactiveSweep(nativePtr)
    }

    fun runIdleSweep(): Int {
        checkNotDestroyed()
        return NativeBridge.runIdleSweep(nativePtr)
    }

    fun runBackgroundSweep(): Int {
        checkNotDestroyed()
        return NativeBridge.runBackgroundSweep(nativePtr)
    }

    /**
     * Push a storage-pressure check (storage-pressure design §2.2).
     *
     * @param deviceFreeBytes free space on the volume holding the cache, or a
     *   negative value (default) to let the native core measure it itself.
     * @param signalled `true` when the OS itself flagged low storage - the OS
     *   signal is authoritative and bypasses the configured `thresholdBytes`
     *   gate (deficit math, aggressiveness caps, and cooldown still apply).
     * @return bytes evicted. Always `0` unless [CacheConfig.storagePressure]
     *   is enabled.
     */
    @JvmOverloads
    fun checkStoragePressure(deviceFreeBytes: Long = -1L, signalled: Boolean = false): Long {
        checkNotDestroyed()
        return NativeBridge.checkStoragePressure(nativePtr, deviceFreeBytes, signalled)
    }

    /**
     * Register a context-registered [android.content.BroadcastReceiver] for
     * `ACTION_DEVICE_STORAGE_LOW` / `ACTION_DEVICE_STORAGE_OK` that feeds
     * [checkStoragePressure]. The LOW broadcast triggers a `signalled = true`
     * check (bypasses `thresholdBytes` - the OS said storage is low); the OK
     * broadcast resets the hysteresis state.
     *
     * No-op unless [CacheConfig.storagePressure] is enabled. Unregistered
     * automatically on [destroy], or explicitly via
     * [unregisterStoragePressureReceiver]. Uses the application context, so
     * any context is safe to pass.
     *
     * Note: these broadcasts are deprecated for *manifest* receivers since
     * API 26 but are still delivered to context-registered receivers like
     * this one. The native background poll and [CacheSweepWorker] cover
     * devices where the broadcast is unreliable.
     */
    fun registerStoragePressureReceiver(context: Context) {
        checkNotDestroyed()
        synchronized(this) {
            if (storagePressureReceiver != null) return
            val appContext = context.applicationContext
            val receiver = object : android.content.BroadcastReceiver() {
                override fun onReceive(ctx: Context?, intent: android.content.Intent?) {
                    if (destroyed) return
                    when (intent?.action) {
                        android.content.Intent.ACTION_DEVICE_STORAGE_LOW ->
                            NativeBridge.checkStoragePressure(nativePtr, -1L, true)
                        android.content.Intent.ACTION_DEVICE_STORAGE_OK ->
                            // Free space is healthy again - a gated check above
                            // threshold resets the native hysteresis state.
                            NativeBridge.checkStoragePressure(nativePtr, Long.MAX_VALUE, false)
                    }
                }
            }
            val filter = android.content.IntentFilter().apply {
                addAction(android.content.Intent.ACTION_DEVICE_STORAGE_LOW)
                addAction(android.content.Intent.ACTION_DEVICE_STORAGE_OK)
            }
            appContext.registerReceiver(receiver, filter)
            storagePressureReceiver = receiver
            storagePressureReceiverContext = appContext
        }
    }

    /** Unregister the receiver installed by [registerStoragePressureReceiver]. */
    fun unregisterStoragePressureReceiver() {
        synchronized(this) {
            val receiver = storagePressureReceiver ?: return
            try {
                storagePressureReceiverContext?.unregisterReceiver(receiver)
            } catch (_: IllegalArgumentException) {
                // already unregistered
            }
            storagePressureReceiver = null
            storagePressureReceiverContext = null
        }
    }

    fun pin(cacheKey: String) {
        checkNotDestroyed()
        NativeBridge.pin(nativePtr, cacheKey)
    }

    fun unpin(cacheKey: String) {
        checkNotDestroyed()
        NativeBridge.unpin(nativePtr, cacheKey)
    }

    /**
     * Change what unit an existing video evicts by.
     *
     * Returns `false` when the entry cannot honour it: a video stored as one
     * whole file has no chunks to reclaim, so [VideoShape.CHUNK] eviction is
     * refused rather than silently recorded and never acted on. Decide the
     * shape at stream time if you need chunk eviction.
     */
    fun setVideoEvictionMode(cacheKey: String, mode: VideoShape): Boolean {
        checkNotDestroyed()
        return NativeBridge.setVideoEvictionMode(nativePtr, cacheKey, mode.wireValue)
    }

    fun listChunks(cacheKey: String): List<CacheEntry> {
        checkNotDestroyed()
        val jsonStr = NativeBridge.listChunksJSON(nativePtr, cacheKey)
        val arr = JSONArray(jsonStr)
        return (0 until arr.length()).map { i ->
            val obj = arr.getJSONObject(i)
            parseCacheEntry(obj)
        }
    }

    fun getNativePtr(): Long {
        checkNotDestroyed()
        return nativePtr
    }

    /**
     * Subscription-driven native producer cadence (design §10). Populated by
     * per-key `Handle.on(…, everyMs=…)` and keyless `MediaCache.on(…, everyMs=…)`
     * for progress events; pushes resolved intervals to [setProgressCadence] and
     * relaxes via [clearProgressCadence]. Wrapped in try/catch so a late
     * push/clear after [destroy] is a harmless no-op.
     */
    private val progressCadence = ProgressCadence(
        push = { kind, cacheKey, intervalMs ->
            try { setProgressCadence(kind, cacheKey, intervalMs, -1L) } catch (_: Throwable) {}
        },
        clear = { kind, cacheKey ->
            try { clearProgressCadence(kind, cacheKey) } catch (_: Throwable) {}
        },
    )

    /**
     * Register a subscriber's requested producer cadence for [eventType]
     * (design §10). No-op for non-progress event types or a non-positive
     * [everyMs]. [cacheKey] `null` registers a global (keyless) floor. Returns a
     * disposer that relaxes the producer when the finest observer leaves.
     * `internal` so [Handle.on] can register per-key.
     */
    internal fun registerProgressCadence(eventType: Int, cacheKey: String?, everyMs: Long): () -> Unit {
        val kind = when (eventType) {
            EventType.DOWNLOAD_PROGRESS -> 0
            EventType.CACHE_PROGRESS -> 1
            else -> return {}
        }
        return progressCadence.register(kind, cacheKey, everyMs)
    }

    // Events
    object EventType {
        const val MEDIA_REQUESTED = 0
        const val DOWNLOAD_STARTED = 1
        const val DOWNLOAD_PROGRESS = 2
        const val DOWNLOAD_COMPLETED = 3
        const val DOWNLOAD_FAILED = 4
        const val DOWNLOAD_CANCELLED = 5
        const val CACHE_HIT = 6
        const val CACHE_MISS = 7
        const val CACHE_STORED = 8
        const val CACHE_EVICTED = 9
        const val CACHE_EXPIRED = 10
        const val CACHE_INVALIDATED = 11
        const val CACHE_CLEARED = 12
        const val CACHE_SYNC_ORPHANED = 13
        const val CACHE_SYNC_COMPLETED = 14
        const val ERROR = 15
        const val ENTRY_REVALIDATED = 16
        const val CACHE_PROGRESS = 17

        /**
         * A request was answered from a remembered failure and NO REQUEST WAS
         * MADE. Payload: `reason` = the failure's discriminant, plus
         * `httpStatus` and `suppressUntil`.
         */
        const val FETCH_SUPPRESSED = 18

        /**
         * A terminal failure was recorded. `suppressUntil` is 0 while the
         * failure is still only being counted toward its `after` threshold.
         */
        const val FAILURE_REMEMBERED = 19

        /**
         * A failure record was dropped - by a success, a revalidation, an
         * explicit clear, or the retention sweep.
         */
        const val FAILURE_CLEARED = 20
    }

    fun on(eventType: Int, callback: EventCallback): Int {
        checkNotDestroyed()
        return NativeBridge.onEvent(nativePtr, eventType, callback)
    }

    /**
     * Cache-level event subscription with client-side throttling. Applies the
     * same `everyMs` / `deltaPercent` / `deltaBytes` OR-gate as
     * [Handle.on] - useful for high-frequency `DOWNLOAD_PROGRESS` /
     * `CACHE_PROGRESS` streams. Backed by the rich keyed payload
     * (`bytesReceived` / `totalBytes`), so `deltaBytes` gating works.
     * Returns an unsubscribe lambda.
     */
    fun on(
        eventType: Int,
        options: SubscribeOptions,
        listener: (CacheEvent) -> Unit,
    ): () -> Unit {
        checkNotDestroyed()
        val gated = wrapCacheEventThrottle(options, listener)
        val id = NativeBridge.onEventKeyed(nativePtr, eventType, object : KeyedEventCallback {
            override fun onEvent(
                type: Int, cacheKey: String, sizeBytes: Long, percent: Double,
                bytesReceived: Long, totalBytes: Long
            ) {
                gated(CacheEvent(type, cacheKey, sizeBytes, percent, bytesReceived, totalBytes))
            }

            override fun onEvent(
                type: Int, cacheKey: String, sizeBytes: Long, percent: Double,
                bytesReceived: Long, totalBytes: Long, reason: String?,
                httpStatus: Int, consecutiveFailures: Int, suppressUntil: Long
            ) {
                gated(CacheEvent(
                    type, cacheKey, sizeBytes, percent, bytesReceived, totalBytes,
                    reason, httpStatus, consecutiveFailures, suppressUntil,
                ))
            }
        })
        // A keyless cache-level progress subscriber contributes a *global*
        // producer-cadence floor across every key (design §10.8-A). No-op for
        // non-progress types or when no `everyMs` was requested.
        val offCadence = registerProgressCadence(eventType, null, options.everyMs)
        return {
            offCadence()
            try { removeEventListener(id) } catch (_: Throwable) {}
        }
    }

    fun removeEventListener(listenerId: Int) {
        checkNotDestroyed()
        NativeBridge.removeEvent(nativePtr, listenerId)
    }

    /**
     * Per-key event subscription. Fires only for events whose `cacheKey` matches.
     * Backed by the C++ `EventEmitter`'s `Map<type, Map<key, listeners>>`
     * index - emit fan-out is a single hash lookup, no key comparison runs
     * in the hot path. Returns a listener id that can be passed to
     * [removeEventListener] (same id space as [on]).
     */
    fun onForCacheKey(cacheKey: String, eventType: Int, callback: KeyedEventCallback): Int {
        checkNotDestroyed()
        return NativeBridge.onEventForCacheKey(nativePtr, cacheKey, eventType, callback)
    }

    /**
     * Per-key subscription that also delivers the merged cached byte `ranges`
     * in the payload (see [KeyedRangeEventCallback]). When [wantsRanges] is
     * true the core attaches the current range list to every emit (gated at the
     * C++ `EventEmitter`, so ranges are only materialised for opted-in keys).
     * Returns a listener id (same id space as [onForCacheKey] / [removeEventListener]).
     */
    fun onForCacheKeyRanges(
        cacheKey: String,
        eventType: Int,
        wantsRanges: Boolean,
        callback: KeyedRangeEventCallback,
    ): Int {
        checkNotDestroyed()
        return NativeBridge.onEventForCacheKeyRanges(nativePtr, cacheKey, eventType, wantsRanges, callback)
    }

    /**
     * `true` when at least one cache-level OR per-key listener is
     * registered for `(eventType, key)`. Producer-side gate - lets host
     * code skip building expensive event payloads when nobody is watching.
     */
    fun hasListeners(cacheKey: String, eventType: Int): Boolean {
        checkNotDestroyed()
        return NativeBridge.hasListenersForCacheKey(nativePtr, cacheKey, eventType)
    }

    /**
     * Resolve the cache key for `(url, options)` *without* dispatching a
     * fetch. `options.cacheKey` (when set) wins; otherwise the URL is
     * normalised, honouring `options.includeQueryString` (with the
     * cache-level default as fallback).
     *
     * Useful when you want to attach [onForCacheKey] listeners *before* calling
     * [get] so a fast cache-hit can't fire events between the two calls.
     */
    fun cacheKey(url: String, options: GetOptions = GetOptions()): String {
        checkNotDestroyed()
        // Match the iOS bridge convention: forward the `-1`/`0`/`1`
        // sentinel verbatim. `null` on the Kotlin side maps to `-1`.
        val incQs = when (options.includeQueryString) {
            null -> -1
            true -> 1
            false -> 0
        }
        return NativeBridge.resolveCacheKey(nativePtr, url, options.cacheKey, incQs)
    }

    /**
     * Build a [Handle] for `url` - bundles the resolved cache key with
     * this cache so callers can subscribe to per-item events ergonomically:
     *
     * ```kotlin
     * val handle = cache.handle(url)
     * val id = handle.on(EventType.DOWNLOAD_PROGRESS) { event ->
     *     println("${event.bytesReceived} / ${event.totalBytes}")
     * }
     * cache.get(url)
     * // ...later...
     * handle.off(id)
     * ```
     */
    fun handle(url: String, options: GetOptions = GetOptions()): Handle {
        // Subscribe-only mode - no fetch is dispatched. We hand the
        // factory a pre-completed `null` deferred so callers can
        // attach listeners *before* calling `get()` and then await on
        // the handle returned from `get()` itself if they later want
        // the entry.
        val resolvedCacheKey = cacheKey(url, options)
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob(backgroundJob))
        val deferred = scope.async { null as CachedMedia? }
        return makeHandle(url, resolvedCacheKey, deferred, scope)
    }

    /**
     * Reprioritise an in-flight download. Forwards verbatim to the C++
     * `MediaCache::setPriority`; idempotent and a no-op if `cacheKey` has
     * no active download. See also [Handle.setPriority] which is the
     * preferred entry point - this raw method is exposed for callers
     * that have a key but not a handle (e.g. when reprioritising
     * URL-less entries inserted via `put(...)`).
     */
    fun setPriority(cacheKey: String, priority: DownloadPriority) {
        checkNotDestroyed()
        NativeBridge.setPriority(nativePtr, cacheKey, priority.value)
    }

    /**
     * Coroutine companion to [on]. Suspends until the next event of the given
     * [eventType] is emitted, then returns it. Optional [timeoutMs] cancels the
     * wait with a [kotlinx.coroutines.TimeoutCancellationException] if the event
     * does not arrive in time.
     */
    suspend fun once(eventType: Int, timeoutMs: Long? = null): CacheEvent {
        checkNotDestroyed()
        val await: suspend () -> CacheEvent = {
            suspendCancellableCoroutine { cont ->
                var listenerId: Int? = null
                val cb = object : EventCallback {
                    override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {
                        val id = listenerId
                        if (id != null) {
                            try { NativeBridge.removeEvent(nativePtr, id) } catch (_: Throwable) {}
                        }
                        if (cont.isActive) {
                            cont.resume(CacheEvent(type, cacheKey, sizeBytes, percent))
                        }
                    }
                }
                try {
                    listenerId = NativeBridge.onEvent(nativePtr, eventType, cb)
                } catch (t: Throwable) {
                    cont.resumeWithException(t)
                    return@suspendCancellableCoroutine
                }
                cont.invokeOnCancellation {
                    val id = listenerId
                    if (id != null) {
                        try { NativeBridge.removeEvent(nativePtr, id) } catch (_: Throwable) {}
                    }
                }
            }
        }
        return if (timeoutMs != null && timeoutMs > 0) withTimeout(timeoutMs) { await() } else await()
    }

    fun onEntryRevalidated(handler: (cacheKey: String, sizeBytes: Long) -> Unit): Int {
        return on(EventType.ENTRY_REVALIDATED, object : EventCallback {
            override fun onEvent(type: Int, cacheKey: String, sizeBytes: Long, percent: Double) {
                handler(cacheKey, sizeBytes)
            }
        })
    }

    /**
     * Returns a [Flow] that emits [CachedMedia] values reactively.
     * For SWR: emits the stale result immediately, then the fresh result
     * when background revalidation completes. For other strategies: emits once.
     */
    fun getFlow(
        url: String,
        options: GetOptions = GetOptions()
    ): Flow<CachedMedia> = callbackFlow {
        val result = withContext(Dispatchers.IO) {
            getBlocking(url, options)
        }
        if (result != null) {
            send(result)

            if (options.strategy?.type == CacheStrategy.StaleWhileRevalidate.type) {
                val cacheKey = result.cacheKey
                val listenerId = on(EventType.ENTRY_REVALIDATED, object : EventCallback {
                    override fun onEvent(type: Int, eventCacheKey: String, sizeBytes: Long, percent: Double) {
                        if (eventCacheKey == cacheKey) {
                            val fresh = getBlocking(url, GetOptions(strategy = CacheStrategy.CacheOnly))
                            if (fresh != null) trySend(fresh)
                        }
                    }
                })
                awaitClose { removeEventListener(listenerId) }
            } else {
                awaitClose()
            }
        } else {
            awaitClose()
        }
    }

    /**
     * Convenience overload: `getFlow(url, strategy, ttl)`.
     */
    fun getFlow(
        url: String,
        strategy: CacheStrategy? = null,
        ttl: Long? = null
    ): Flow<CachedMedia> = getFlow(url, GetOptions(strategy = strategy, ttl = ttl))

    /**
     * Decodes a [android.graphics.Bitmap] from a [CachedMedia].
     *
     * Uses [BitmapFactory.decodeFile] which reads natively through Skia in chunks,
     * letting the OS page in data from the file cache on demand. A result with
     * no file (network-only, or a storage adapter that keeps no files) is
     * decoded from [CachedMedia.data] instead.
     *
     * Useful with [getFlow]:
     * ```
     * cache.getFlow(url, strategy = CacheStrategy.StaleWhileRevalidate)
     *     .mapNotNull { cache.decodeBitmap(it) }
     *     .collect { bitmap -> imageView.setImageBitmap(bitmap) }
     * ```
     */
    fun decodeBitmap(result: CachedMedia): android.graphics.Bitmap? {
        if (!result.hasBody) return BitmapFactory.decodeFile(result.src)
        val bytes = runCatching { result.data() }.getOrNull() ?: return null
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    }

    /**
     * Binds a cache entry to a callback. Calls [onUpdate] immediately with the
     * current result, and again whenever SWR background revalidation produces new data.
     * Returns a [Closeable] - call `close()` to stop updates.
     *
     * Works with any content type - images, video, audio, arbitrary files:
     * ```
     * // Image
     * val handle = cache.bind(url) { result ->
     *     imageView.post { imageView.setImageBitmap(BitmapFactory.decodeFile(result.src)) }
     * }
     *
     * // Video
     * val handle = cache.bind(videoUrl) { result ->
     *     player.setMediaItem(MediaItem.fromUri(result.src))
     * }
     *
     * handle.close() // stop listening
     * ```
     */
    fun bind(
        url: String,
        options: GetOptions = GetOptions(strategy = CacheStrategy.StaleWhileRevalidate),
        onUpdate: (CachedMedia) -> Unit
    ): Closeable {
        val result = getBlocking(url, options)
        if (result != null) {
            onUpdate(result)
        }

        val cacheKey = result?.cacheKey
        var listenerId: Int? = null
        if (cacheKey != null && options.strategy?.type == CacheStrategy.StaleWhileRevalidate.type) {
            listenerId = on(EventType.ENTRY_REVALIDATED, object : EventCallback {
                override fun onEvent(type: Int, eventCacheKey: String, sizeBytes: Long, percent: Double) {
                    if (eventCacheKey == cacheKey) {
                        val fresh = getBlocking(url, GetOptions(strategy = CacheStrategy.CacheOnly))
                        if (fresh != null) {
                            onUpdate(fresh)
                        }
                    }
                }
            })
        }

        return Closeable { listenerId?.let { removeEventListener(it) } }
    }

    /**
     * Convenience overload: `bind(url, strategy, ttl, onUpdate)`.
     */
    fun bind(
        url: String,
        strategy: CacheStrategy = CacheStrategy.StaleWhileRevalidate,
        ttl: Long? = null,
        onUpdate: (CachedMedia) -> Unit
    ): Closeable = bind(url, GetOptions(strategy = strategy, ttl = ttl), onUpdate)

    /**
     * Convenience: binds a cache entry to an [ImageView].
     * Loads the image immediately and auto-updates if SWR revalidation produces new data.
     */
    fun bind(
        imageView: ImageView,
        url: String,
        options: GetOptions = GetOptions(strategy = CacheStrategy.StaleWhileRevalidate)
    ): Closeable = bind(url, options) { result ->
        val bitmap = decodeBitmap(result)
        imageView.post { imageView.setImageBitmap(bitmap) }
    }

    /**
     * Convenience overload: `bind(imageView, url, strategy, ttl)`.
     */
    fun bind(
        imageView: ImageView,
        url: String,
        strategy: CacheStrategy = CacheStrategy.StaleWhileRevalidate,
        ttl: Long? = null
    ): Closeable = bind(imageView, url, GetOptions(strategy = strategy, ttl = ttl))

    // ── Byte-range read ────────────────────────────────────────────────

    /**
     * Read a byte range `[fromBytes, toBytes)` (end EXCLUSIVE) from a cached [cacheKey],
     * spanning segments for chunked/segmented storage. The canonical way to
     * read bytes written by a byte-range [get] (whose result `src` is empty for
     * segmented keys). Returns `null` if the bytes are not fully present.
     *
     * Reads block on the calling thread - wrap in `withContext(Dispatchers.IO)`.
     */
    fun readRange(cacheKey: String, fromBytes: Long, toBytes: Long): ByteArray? {
        checkNotDestroyed()
        val length = (toBytes - fromBytes).toInt()
        if (length <= 0) return null
        val buf = ByteArray(length)
        val n = NativeBridge.readBlocking(nativePtr, cacheKey, fromBytes, buf, 0, length)
        return if (n >= 0) buf else null
    }

    // ── Composite members (one cache entry, many parts) ────────────────

    /** Address the members of a composite entry (`one cache entry per video`). */
    fun composite(parentCacheKey: String): CompositeEntry {
        checkNotDestroyed()
        return CompositeEntry(this, parentCacheKey)
    }

    internal fun compositeWrite(parentCacheKey: String, memberId: String, data: ByteArray, ttlSec: Long) {
        checkNotDestroyed()
        NativeBridge.compositeWriteMember(nativePtr, parentCacheKey, memberId, data, ttlSec)
    }

    internal fun compositeRead(parentCacheKey: String, memberId: String): ByteArray? {
        checkNotDestroyed()
        return NativeBridge.compositeReadMember(nativePtr, parentCacheKey, memberId)
    }

    internal fun compositeHas(parentCacheKey: String, memberId: String): Boolean {
        checkNotDestroyed()
        return NativeBridge.compositeHasMember(nativePtr, parentCacheKey, memberId)
    }

    internal fun compositeList(parentCacheKey: String): List<CompositeMemberInfo> {
        checkNotDestroyed()
        val arr = JSONArray(NativeBridge.compositeListMembers(nativePtr, parentCacheKey))
        return (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            CompositeMemberInfo(
                id = o.getString("id"),
                offset = o.getLong("offset"),
                length = o.getLong("len"),
                present = o.getBoolean("present"),
            )
        }
    }

    internal fun compositeEvict(parentCacheKey: String, memberId: String) {
        checkNotDestroyed()
        NativeBridge.compositeEvictMember(nativePtr, parentCacheKey, memberId)
    }

    // ── Composite Layer-1 offset chunks ────────────────────────────────

    internal fun compositeWriteChunk(cacheKey: String, offset: Long, data: ByteArray) {
        checkNotDestroyed()
        NativeBridge.compositeWriteChunk(nativePtr, cacheKey, offset, data)
    }

    internal fun compositeReadChunk(cacheKey: String, offset: Long, length: Long): ByteArray? {
        checkNotDestroyed()
        return NativeBridge.compositeReadChunk(nativePtr, cacheKey, offset, length)
    }

    internal fun compositeChunkRanges(cacheKey: String): List<ByteRange> {
        checkNotDestroyed()
        val flat = NativeBridge.compositeGetRanges(nativePtr, cacheKey)
        val out = ArrayList<ByteRange>(flat.size / 2)
        var i = 0
        while (i + 1 < flat.size) {
            out.add(ByteRange(flat[i], flat[i + 1]))
            i += 2
        }
        return out
    }

    internal fun compositeEvictChunk(cacheKey: String, offset: Long, length: Long) {
        checkNotDestroyed()
        NativeBridge.compositeEvictChunk(nativePtr, cacheKey, offset, length)
    }

    // ── VideoMemberStore (per-video) ───────────────────────────────────

    /**
     * Build a per-video member store bound to this cache. Call [VideoMemberStore.close]
     * BEFORE [destroy]. A `null` resolver on [config] inherits the cache-level resolver.
     */
    fun createVideoMemberStore(config: VideoMemberStoreConfig = VideoMemberStoreConfig()): VideoMemberStore {
        checkNotDestroyed()
        val storePtr = NativeBridge.createVideoMemberStore(
            nativePtr,
            config.strategy.type,
            config.resolveSignedUrl,
            config.manifestTtl ?: -1L,
            config.segmentTtl ?: -1L,
            config.keyTtl ?: -1L,
            config.headers.keys.toTypedArray(),
            config.headers.values.toTypedArray(),
            if (config.includeQueryString) 1 else 0,
            config.cacheKey,
            config.videoEvictionMode?.wireValue,
            config.chunkSizeBytes,
            config.format,
            config.ttl ?: -1L,
            config.tags.toTypedArray(),
            if (config.pinned) 1 else 0,
            config.priority?.value ?: -1,
            config.credentials,
            config.version,
            config.ignoreServerHeaders?.let { if (it) 1 else 0 } ?: -1,
            config.retry?.toJsonString(),
            config.timeouts?.connectMs ?: 0L,
            config.timeouts?.stallMs ?: 0L,
        )
        return VideoMemberStore(storePtr)
    }

    /**
     * Warm a time SECTION of an HLS/DASH video into the single composite entry
     * that [store] owns - the control-plane mirror of the web get()/prefetch()
     * composite warm path. Parses the manifest natively (HlsManager/DashManager),
     * picks a variant/representation per [bitrate] (default highest), windows its
     * segments to `[fromSeconds, toSeconds)` (snap outward to whole segments;
     * `fromSeconds < 0` OR `toSeconds <= fromSeconds` warms the whole video) and fetch-throughs
     * the init/map, each distinct key, and the windowed segments as members. Bytes
     * never cross the bridge - a later player / get(range) on the same video reuses
     * them.
     *
     * [bitrate] is the same string form as [StreamingSessionOptions.bitrate]:
     * `"highest"` (default) / `"lowest"` / `"auto"`, or a bits/sec cap
     * (`"2500000"`/`"2500k"`/`"2.5M"`).
     *
     * Best-effort: a single failed segment is counted in [WarmSectionResult.membersFailed],
     * not fatal. A soft miss (unreachable / non-manifest URL) returns zero members.
     */
    fun warmVideoSection(
        store: VideoMemberStore,
        manifestUrl: String,
        fromSeconds: Double = -1.0,
        toSeconds: Double = -1.0,
        bitrate: String = "highest",
    ): WarmSectionResult {
        checkNotDestroyed()
        val parsed = BitrateOption.parse(bitrate)
        val r = NativeBridge.warmVideoSection(
            nativePtr, store.nativeStorePtr, manifestUrl, fromSeconds, toSeconds,
            parsed.preference, parsed.maxBitrate
        )
        return WarmSectionResult(
            membersWarmed = r.getOrElse(0) { 0 },
            membersFailed = r.getOrElse(1) { 0 },
        )
    }

    /**
     * Canonical (Phase 4) explicit-window adaptive warm on the **cache** - the
     * member store is implicit (auto-created from [options], used, and closed
     * internally), matching `cache.warmVideoSection(url, opts)` on the JS core
     * and the other SDKs. Pass [WarmVideoSectionOptions.store] to reuse a member
     * store across sections/renditions; the positional
     * [warmVideoSection] (store-first) overload stays available.
     */
    fun warmVideoSection(
        url: String,
        options: WarmVideoSectionOptions = WarmVideoSectionOptions(),
    ): WarmSectionResult {
        checkNotDestroyed()
        val req = options.request
        val store = options.store ?: createVideoMemberStore(
            VideoMemberStoreConfig(
                strategy = req.strategy ?: this.strategy,
                headers = req.headers,
                includeQueryString = req.includeQueryString ?: true,
                cacheKey = req.cacheKey,
                format = options.format,
                resolveSignedUrl = req.resolveSignedUrl,
                ttl = req.ttl,
                tags = req.tags,
                pinned = req.pinned,
                priority = req.priority,
                version = req.version,
                ignoreServerHeaders = req.ignoreServerHeaders,
                retry = req.retry,
                timeouts = req.timeouts,
            )
        )
        try {
            return warmVideoSection(store, url, options.fromSeconds, options.toSeconds, options.bitrate)
        } finally {
            if (options.store == null) store.close()
        }
    }

    private fun parseGetResult(jsonStr: String, wholeFile: Boolean): CachedMedia? {
        val json = JSONObject(jsonStr)
        val body = json.optLong("bodyHandle", 0L).takeIf { it != 0L }?.let(NativeBridge::takeBody)
        // The C++ core reports failures on `GetResult.error` (download
        // failure, cache-only miss, range fetch failure). Surface the real
        // cause instead of collapsing it into a null - aligns with the JS
        // core's rejection contract ("response or throw").
        val error = json.optString("error", "")
        if (error.isNotEmpty()) {
            val code = json.optString("errorCode", "")
            throw if (code.isEmpty()) MediaCacheException(error)
                  else MediaCacheException(error, code)
        }
        val src = json.optString("src", "")
        val fromCache = json.optBoolean("fromCache", false)
        val sizeBytes = json.optLong("sizeBytes", 0)
        if (src.isEmpty() && body == null && !fromCache && sizeBytes == 0L) {
            // Soft miss (no error) - e.g. an unresolvable seconds-range window.
            return null
        }
        val cacheKey = json.optString("cacheKey", "")
        val fromFallback = json.optBoolean("fromFallback", false)
        // A ranged result is a window into the entry, so only a whole-file
        // result can stand for "the body" when there is no file.
        val storedBody = if (src.isEmpty() && body == null && wholeFile) {
            val cache = java.lang.ref.WeakReference(this)
            StoredBody(
                cacheKey,
                currentSize = { cache.get()?.storedSize(cacheKey) ?: -1L },
                readRange = { offset, length -> cache.get()?.readStored(cacheKey, offset, length) },
            )
        } else {
            null
        }
        if (body == null && storedBody == null) return CachedMedia(src, fromCache, sizeBytes, cacheKey, fromFallback)
        val uri = ResultBodies.newUri()
        return CachedMedia(uri?.toString() ?: src, fromCache, sizeBytes, cacheKey, body, storedBody, fromFallback).also { media ->
            uri?.let { ResultBodies.register(it, media) }
        }
    }

    private fun storedSize(cacheKey: String): Long =
        if (destroyed) -1L else NativeBridge.getTotalSize(nativePtr, cacheKey)

    private fun readStored(cacheKey: String, offset: Long, length: Int): ByteArray? =
        if (destroyed) null else readRange(cacheKey, offset, offset + length)

    companion object {
        /** The name [registerRangeDataSource] registers under unless given another. */
        const val RANGE_DATA_SOURCE_NAME = "mediacache"

        /**
         * Build a cache from [config], resolving
         * [CacheConfig.location]/[CacheConfig.name] against [context] when
         * [CacheConfig.basePath] was left null.
         *
         * This is the spelling that reads the same as the other SDKs, and the
         * only one that lets a caller pick a [CacheLocation] *and* set the rest
         * of the config - the `MediaCache(context, …)` constructor takes a
         * location but only `maxSizeBytes` alongside it.
         *
         * ```kotlin
         * val cache = MediaCache.create(context)                       // cacheDir/mediacache
         * val big = MediaCache.create(context, CacheConfig(
         *     location = CacheLocation.FILES,
         *     maxSizeBytes = 2L * 1024 * 1024 * 1024,
         * ))
         * ```
         *
         * [context] is used for the duration of the call and not retained, so
         * an `Activity` passed here is not held past it.
         */
        @JvmStatic
        @JvmOverloads
        fun create(context: Context, config: CacheConfig = CacheConfig()): MediaCache =
            MediaCache(config.withResolvedBasePath(context))

        // Pure JSON → data, so they live here rather than on the instance:
        // the unit tests kept a hand-copied mirror of both because they could
        // not reach the originals, and the mirror had already drifted (it
        // never learned about `version`). Now they test the real thing.
        internal fun parseCacheEntry(obj: JSONObject): CacheEntry {
            val tagsArr = obj.optJSONArray("tags")
            val tags = if (tagsArr != null) {
                (0 until tagsArr.length()).map { tagsArr.getString(it) }
            } else {
                emptyList()
            }
            return CacheEntry(
                cacheKey = obj.optString("cacheKey", ""),
                url = obj.optString("url", ""),
                totalSize = obj.optLong("totalSize", -1),
                cachedBytes = obj.optLong("cachedBytes", 0),
                complete = obj.optBoolean("complete", false),
                createdAt = obj.optLong("createdAt", 0),
                lastAccessedAt = obj.optLong("lastAccessedAt", 0),
                expiresAt = obj.optLong("expiresAt", 0),
                tags = tags,
                pinned = obj.optBoolean("pinned", false),
                chunkIndex = obj.optLong("chunkIndex", -1),
                chunkCount = obj.optInt("chunkCount", 0),
                cachedChunkCount = obj.optInt("cachedChunkCount", 0),
                videoEvictionMode = VideoShape.fromWire(obj.optString("videoEvictionMode", "")),
                filename = obj.optString("filename", "").let { if (it.isEmpty()) null else it },
                requestDefaults = parseRequestDefaults(obj.optJSONObject("requestDefaults") ?: JSONObject())
            )
        }

        internal fun parseRequestDefaults(obj: JSONObject): RequestDefaults {
            val strategy = obj.optString("strategy", "").takeIf { it.isNotEmpty() }
                ?.let { CacheStrategy.fromType(it) }
            val priority = obj.optString("priority", "").takeIf { it.isNotEmpty() }
                ?.let { p -> DownloadPriority.entries.firstOrNull { it.name.equals(p, ignoreCase = true) } }
            val ignoreServerHeaders: Boolean? =
                if (obj.has("ignoreServerHeaders") && !obj.isNull("ignoreServerHeaders"))
                    obj.optBoolean("ignoreServerHeaders") else null
            val includeQueryString: Boolean? =
                if (obj.has("includeQueryString") && !obj.isNull("includeQueryString"))
                    obj.optBoolean("includeQueryString") else null
            val credentials = obj.optString("credentials", "").let { if (it.isEmpty()) null else it }
            val naming = obj.optString("naming", "").let { if (it.isEmpty()) null else it }
            val version = obj.optString("version", "").let { if (it.isEmpty()) null else it }
            val headers: Map<String, String>? = obj.optJSONObject("headers")?.let { hObj ->
                val out = mutableMapOf<String, String>()
                val keys = hObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    out[k] = hObj.optString(k, "")
                }
                out.takeIf { it.isNotEmpty() }
            }
            val retry = obj.optJSONObject("retry")?.let {
                RetryConfig.fromJsonString(it.toString())
            }
            return RequestDefaults(
                strategy = strategy,
                priority = priority,
                ignoreServerHeaders = ignoreServerHeaders,
                includeQueryString = includeQueryString,
                credentials = credentials,
                naming = naming,
                version = version,
                headers = headers,
                retry = retry,
                refetchable = obj.optBoolean("refetchable", false),
            )
        }

        private val pendingData = java.util.concurrent.ConcurrentHashMap<Long, InitData>()

        /**
         * What the constructor needs but cannot be passed through it: the
         * private constructor takes only the native pointer, because it has to
         * be produced before the instance exists.
         */
        private class InitData(
            val connectivityPtr: Long,
            val log: MediaCacheLog,
        )

        /**
         * The Kotlin SDK's own logger, built from the same config as the core's
         * so that both halves obey one level and reach one sink. Null [logger]
         * means logcat - matching the core, and matching the JS SDK's console
         * default, so "set a level and look" works with no other setup.
         */
        private fun logFor(config: CacheConfig): MediaCacheLog = MediaCacheLog(
            sink = config.logger ?: MediaCacheLogger.logcat(),
            threshold = config.logLevel,
            redactUrls = config.redactUrls,
        )

        /**
         * Write the cache-level video shape into the config JSON the C++ parser
         * reads.
         *
         * Only a shape the caller actually chose is emitted. The core has to
         * tell "unset" from an explicit [VideoShape.WHOLE], because only the
         * latter refuses a chunk-eviction request rather than promoting storage
         * to satisfy it - so a key that were always present would silently turn
         * every default cache into an explicit choice.
         */
        @JvmStatic
        internal fun putVideoShape(json: JSONObject, config: CacheConfig) {
            config.videoStorageMode?.let { json.put("videoStorageMode", it.wireValue) }
            config.videoEvictionMode?.let { json.put("videoEvictionMode", it.wireValue) }
            json.put("chunkSizeBytes", config.chunkSizeBytes)
        }

        private fun initNative(config: CacheConfig): Long {
            // Structural, so it fails here rather than reaching the core as a
            // missing key and becoming a relative path next to the process cwd.
            val basePath = requireNotNull(config.basePath) {
                "CacheConfig.basePath is null, and a constructor has no Context to " +
                    "resolve location=${config.location.wireValue} name='${config.name}' " +
                    "against. Use MediaCache.create(context, config), or set basePath."
            }
            val log = logFor(config)
            // The native transport lane defaults to enabled with
            // `waitForReconnect = true` even when `config.retry` is null, so we
            // seed a ConnectivityObserver unless the caller explicitly opts out.
            val transport = config.retry?.transport
            val transportEnabled = transport?.enabled ?: true
            val waitForReconnect = transport?.waitForReconnect ?: true
            val connPtr = if (transportEnabled && waitForReconnect)
                NativeBridge.createConnectivityObserver() else 0L
            val nativeCustom = config.evictionPolicy as? NativeCustomEvictionPolicy
            val customHandle = nativeCustom?.createNativeHandle() ?: 0L

            // Create fresh C++ plugin instances via the factory registry.
            // Ownership of each non-zero handle transfers to native code, which
            // moves it into MediaCacheConfig::plugins and frees it.
            val pluginHandles = LongArray(config.plugins.size).also { arr ->
                config.plugins.forEachIndexed { i, p -> arr[i] = p.createNativeHandle() }
            }

            val cfgJson = nativeConfigJson(config, basePath)

            // Null here is meaningful: it tells the core to write to logcat
            // itself rather than call back into the JVM for every record.
            val logCallback = config.logger?.let { sink ->
                NativeBridge.LogCallback { level, event, context ->
                    val parsed = LogLevel.fromValue(level) ?: LogLevel.INFO
                    sink.log(parsed, event, context)
                }
            }

            val ptr = NativeBridge.createCacheFromJson(
                cfgJson.toString(),
                OkHttpExecutor(cookies = config.cookies).also { it.log = log },
                connPtr,
                customHandle,
                pluginHandles,
                config.resolveSignedUrl,
                logCallback,
                config.forwardTrace
            )
            pendingData[ptr] = InitData(connPtr, log)
            return ptr
        }

        /**
         * The plain-data + factory fields of [config] as the canonical JSON the
         * shared C++ parser understands (iOS/Android parity). In-process objects
         * that JSON can't carry - a custom native eviction policy, cache-plugin
         * handles, the OkHttp executor, the connectivity observer, the logger
         * and the signed-URL resolver - are passed out-of-band. With a custom
         * native policy the eviction keys are OMITTED so the native override wins.
         */
        @JvmStatic
        internal fun nativeConfigJson(config: CacheConfig, basePath: String): JSONObject {
            val builtIn = config.evictionPolicy as? BuiltInEvictionPolicy
            return JSONObject().apply {
                put("basePath", basePath)
                put("maxSizeBytes", config.maxSizeBytes)
                put("strategy", config.strategy.let { if (it.config.isEmpty()) it.type else it.toDescriptor() })
                if (config.strategies.isNotEmpty()) {
                    put("strategies", JSONArray(config.strategies.map { it.toDescriptor() }))
                }
                put("ttl", config.ttl ?: -1L)
                put("maxConcurrentDownloads", config.maxConcurrentDownloads)
                put("cleanupIntervalMs", config.cleanupIntervalMs)
                put("downloadProgressIntervalMs", config.downloadProgressIntervalMs)
                put("downloadProgressMinBytes", config.downloadProgressMinBytes)
                put("cacheProgressIntervalMs", config.cacheProgressIntervalMs)
                put("cacheProgressMinBytes", config.cacheProgressMinBytes)
                put("logLevel", config.logLevel.name.lowercase())
                put("redactUrls", config.redactUrls)
                put("ignoreServerHeaders", config.ignoreServerHeaders)
                config.staleIfError?.let { put("staleIfError", it) }
                config.maxInMemoryBodyBytes?.let { put("maxInMemoryBodyBytes", it) }
                put("includeQueryString", config.includeQueryString)
                put("layout", config.layout.lowercase())
                put("naming", config.naming)
                config.retry?.toJsonString()?.let { put("retryConfigJson", it) }
                config.negativeCache?.toJsonString()?.let { put("negativeCacheJson", it) }
                config.timeouts?.let { t ->
                    put("timeouts", JSONObject().apply {
                        t.connectMs?.let { put("connectMs", it) }
                        t.stallMs?.let { put("stallMs", it) }
                    })
                }
                if (builtIn != null) {
                    put("evictionPolicy", builtIn.type)
                    put("decayHalfLifeMs", builtIn.decayHalfLifeMs)
                    put("sizeWeight", builtIn.sizeWeight)
                    put("ageWeight", builtIn.ageWeight)
                }
                if (config.proactiveSweep.enabled) {
                    put("proactiveSweepEnabled", true)
                    put("proactiveSweepTargetPct", config.proactiveSweep.targetPercent)
                    put("proactiveSweepIntervalHours", config.proactiveSweep.intervalHours)
                }
                if (config.idleCacheDecay.enabled) {
                    put("idleDecayEnabled", true)
                    put("idleDecayHalfLifeDays", config.idleCacheDecay.halfLifeDays)
                    put("idleDecayMinBudgetBytes", config.idleCacheDecay.minBudgetBytes)
                    put("idleDecaySweepIntervalHours", config.idleCacheDecay.sweepIntervalHours)
                }
                if (config.storagePressure.enabled) {
                    put("storagePressure", JSONObject().apply {
                        put("enabled", true)
                        put("thresholdBytes", config.storagePressure.thresholdBytes)
                        put("targetFreeBytes", config.storagePressure.targetFreeBytes)
                        put("minBudgetBytes", config.storagePressure.minBudgetBytes)
                        put("aggressiveness", config.storagePressure.aggressiveness)
                        put("cooldownMs", config.storagePressure.cooldownMs)
                    })
                }
                putVideoShape(this, config)
                put("videoPrefetchBytes", config.videoPrefetch.prefetchBytes)
                put("videoPrefetchSeconds", config.videoPrefetch.prefetchSeconds)
                put("videoFetchAheadSeconds", config.videoPrefetch.fetchAheadSeconds)
                put("videoDownloadMode", when (config.videoPrefetch.downloadMode) {
                    VideoDownloadMode.FULL -> 1
                    VideoDownloadMode.PROGRESSIVE -> 0
                })
                config.storageAdapterType?.takeIf { it.isNotBlank() }?.let {
                    put("storageAdapterType", it)
                    config.storageAdapterConfig?.let { m ->
                        put("storageAdapterConfigJson", JSONObject(m).toString())
                    }
                }
                config.indexAdapterType?.takeIf { it.isNotBlank() }?.let {
                    put("indexAdapterType", it)
                    config.indexAdapterConfig?.let { m ->
                        put("indexAdapterConfigJson", JSONObject(m).toString())
                    }
                }
                config.indexPersistence?.let { p ->
                    put("indexPersistence", JSONObject().apply {
                        put("mode", p.mode)
                        put("debounceMs", p.debounceMs)
                        put("maxDelayMs", p.maxDelayMs)
                        put("maxBatch", p.maxBatch)
                    })
                }
                config.indexCoherence?.let { c ->
                    put("indexCoherence", JSONObject().apply {
                        put("shared", c.shared)
                        put("readThrough", c.readThrough)
                        put("staleMs", c.staleMs)
                    })
                }
                // Always sent, unlike the opt-in groups above: `onStartup`
                // defaults to on, so an omitted group would be indistinguishable
                // from a host that turned it off.
                put("sync", JSONObject().apply {
                    put("onStartup", config.sync.onStartup)
                    put("periodic", config.sync.periodic)
                    put("intervalMs", config.sync.intervalMs)
                    put("removeOrphanedFiles", config.sync.removeOrphanedFiles)
                })
            }
        }

        /**
         * Open a native cache from a [nativeConfigJson] snapshot, run [block] on
         * its pointer, and destroy it. For [CacheSweepWorker], which may run in a
         * process that never built the [CacheConfig]: the in-process objects the
         * snapshot can't carry (logger, signed-URL resolver, connectivity
         * observer) are absent, which a sweep doesn't need.
         */
        internal fun <T> withDetachedNativeCache(
            configJson: String,
            plugins: List<NativeCustomCachePlugin>,
            customEvictionPolicy: NativeCustomEvictionPolicy?,
            block: (nativePtr: Long) -> T,
        ): T {
            val ptr = NativeBridge.createCacheFromJson(
                configJson,
                OkHttpExecutor(cookies = false),
                0L,
                customEvictionPolicy?.createNativeHandle() ?: 0L,
                LongArray(plugins.size) { plugins[it].createNativeHandle() },
                null,
                null,
                false
            )
            try {
                return block(ptr)
            } finally {
                NativeBridge.destroyCache(ptr)
            }
        }

        /**
         * Build a [VideoMemberDataSourceFactory] from a raw native cache pointer,
         * for consumers that hold only the pointer (e.g. the Flutter plugin)
         * rather than a [MediaCache] instance. Mirrors the instance method
         * [videoMemberDataSourceFactory]; the returned factory owns a per-video
         * [VideoMemberStore] over the referenced cache - call
         * [VideoMemberDataSourceFactory.close] when the player is released,
         * before the cache is destroyed.
         *
         * Requires `media3-exoplayer-hls` / `media3-exoplayer-dash` on the
         * classpath. One factory per video.
         */
        @UnstableApi
        @JvmStatic
        @JvmOverloads
        fun videoMemberDataSourceFactoryFromPtr(
            cachePtr: Long,
            config: VideoMemberStoreConfig = VideoMemberStoreConfig(),
        ): VideoMemberDataSourceFactory {
            val storePtr = NativeBridge.createVideoMemberStore(
                cachePtr,
                config.strategy.type,
                config.resolveSignedUrl,
                config.manifestTtl ?: -1L,
                config.segmentTtl ?: -1L,
                config.keyTtl ?: -1L,
                config.headers.keys.toTypedArray(),
                config.headers.values.toTypedArray(),
                if (config.includeQueryString) 1 else 0,
                config.cacheKey,
                config.videoEvictionMode?.wireValue,
                config.chunkSizeBytes,
                config.format,
                config.ttl ?: -1L,
                config.tags.toTypedArray(),
                if (config.pinned) 1 else 0,
                config.priority?.value ?: -1,
                config.credentials,
                config.version,
                config.ignoreServerHeaders?.let { if (it) 1 else 0 } ?: -1,
                config.retry?.toJsonString(),
                config.timeouts?.connectMs ?: 0L,
                config.timeouts?.stallMs ?: 0L,
            )
            return VideoMemberDataSourceFactory(VideoMemberStore(storePtr))
        }
    }
}

// ── Composite members ──────────────────────────────────────────────────

/** One member of a composite entry (mirror of C++ `MemberInfo`). */
data class CompositeMemberInfo(
    val id: String,
    val offset: Long,
    val length: Long,
    /** `true` when the parent's byte coverage fully spans this member's slot. */
    val present: Boolean,
)

/**
 * Fluent handle for the members of one composite entry (`one cache entry per
 * video`). Mirrors the web `cache.composite(parent).members()` shape - sub-
 * resources are id-addressed and stored under a single [parentCacheKey].
 */
class CompositeEntry internal constructor(
    private val cache: MediaCache,
    val parentCacheKey: String,
) {
    /** Persist a member's bytes. [ttlSec] `-1` = inherit cache default. */
    fun write(memberId: String, data: ByteArray, ttlSec: Long = -1L) =
        cache.compositeWrite(parentCacheKey, memberId, data, ttlSec)

    /** Member bytes, or `null` if unknown / not fully present. */
    fun read(memberId: String): ByteArray? = cache.compositeRead(parentCacheKey, memberId)

    fun has(memberId: String): Boolean = cache.compositeHas(parentCacheKey, memberId)

    fun list(): List<CompositeMemberInfo> = cache.compositeList(parentCacheKey)

    fun evict(memberId: String) = cache.compositeEvict(parentCacheKey, memberId)

    // ── Layer-1 offset chunks ──────────────────────────────────────────

    /**
     * Low-level Layer-1: write [data] at a caller-chosen byte [offset]
     * (half-open slot `[offset, offset+data.size)`). Mirrors the web
     * `cache.composite(parent).writeChunk(offset, data)`. Unlike id-addressed
     * members, offsets are yours to choose - useful for tiled assets / model
     * shards / any "one entry, many offset-addressed chunks" layout.
     */
    fun writeChunk(offset: Long, data: ByteArray) =
        cache.compositeWriteChunk(parentCacheKey, offset, data)

    /**
     * Low-level Layer-1: non-blocking present-or-`null` read of the
     * `[offset, offset+length)` slot (does NOT wait for an in-flight streaming
     * download). Mirrors the web `readChunk(offset, length)`.
     */
    fun readChunk(offset: Long, length: Long): ByteArray? =
        cache.compositeReadChunk(parentCacheKey, offset, length)

    /** Low-level Layer-1: cached byte ranges (`[fromBytes, toBytes)`). Mirrors `ranges()`. */
    fun ranges(): List<ByteRange> = cache.compositeChunkRanges(parentCacheKey)

    /**
     * Low-level Layer-1: drop the bytes in the `[offset, offset+length)` slot
     * (reclaims real disk in Segmented storage). Mirrors the web `evictChunk`.
     */
    fun evictChunk(offset: Long, length: Long) =
        cache.compositeEvictChunk(parentCacheKey, offset, length)

    companion object {
        /** The shared byte-range member-id convention (`"<url>#<fromBytes>-<toBytes>"`). */
        fun byteRangeMemberId(url: String, fromBytes: Long, toBytes: Long): String =
            NativeBridge.compositeByteRangeMemberId(url, fromBytes, toBytes)
    }
}

// ── VideoMemberStore ───────────────────────────────────────────────────

/** Member class - drives per-class TTL. Mirrors C++ `mediacache::MemberKind`. */
enum class MemberKind(val value: Int) {
    MANIFEST(0),
    SEGMENT(1),
    KEY(2),
}

/**
 * Configuration for a per-video member store. Any TTL left `null` inherits the
 * cache default; a `null` [resolveSignedUrl] inherits the cache-level resolver.
 */
data class VideoMemberStoreConfig(
    val strategy: CacheStrategy = CacheStrategy.CacheFirst,
    val manifestTtl: Long? = null,
    val segmentTtl: Long? = null,
    val keyTtl: Long? = null,
    val headers: Map<String, String> = emptyMap(),
    val includeQueryString: Boolean = true,
    /**
     * Explicit composite parent identity (the "cache key"). `null` → derive the
     * parent key from the first manifest/segment URL (legacy). Non-null → group
     * distinct manifest/segment URLs under one video entry while the URLs are
     * still used for fetches + member ids. Mirrors `GetOptions.cacheKey`.
     */
    val cacheKey: String? = null,
    /**
     * Adaptive members are always chunk-stored - the manifest has already split
     * them into separate objects - so only the eviction unit is a choice here.
     * `null` inherits the cache-level [CacheConfig.videoEvictionMode].
     */
    val videoEvictionMode: VideoShape? = null,
    /** `0` inherits the cache-level [CacheConfig.chunkSizeBytes]. */
    val chunkSizeBytes: Long = 0,
    /** "hls" | "dash" | null (informational). */
    val format: String? = null,
    val resolveSignedUrl: SignedUrlResolver? = null,
    // ── Parent-entry request defaults (mirror GetOptions) ──────────────
    // Applied to the single parent cache entry the first time a member lands,
    // so the video obeys the same TTL / tag / pin / priority / retry /
    // credentials rules as get(). Same 3-tier inheritance.
    /** Parent-entry TTL in seconds; null = inherit the cache default. */
    val ttl: Long? = null,
    /** Tags stamped on the parent entry. */
    val tags: List<String> = emptyList(),
    /** Pin the parent entry - survives eviction sweeps (offline downloads). */
    val pinned: Boolean = false,
    /** Download priority for the parent entry; null = inherit. */
    val priority: DownloadPriority? = null,
    /** Credentials mode ("include" | "omit" | "same-origin"); null = inherit. */
    val credentials: String? = null,
    /** Content version stamp on the parent entry (web `version`); null = unset. */
    val version: String? = null,
    /** Ignore server cache-control headers; null = inherit. */
    val ignoreServerHeaders: Boolean? = null,
    /** Per-video retry override; null = inherit the cache policy. */
    val retry: RetryConfig? = null,
    /** Member-fetch transport timeouts; `null` fields inherit [CacheConfig.timeouts]. */
    val timeouts: TransportTimeouts? = null,
) {
    companion object {
        /**
         * The member store a video player opens for an adaptive (HLS/DASH)
         * source, carrying the player's [request] onto the parent entry so the
         * video obeys the same TTL / tag / pin / priority / retry / timeout
         * rules as a progressive play with the same options. GetOptions'
         * non-null defaults (`NORMAL` priority, `false` ignoreServerHeaders)
         * map to `null` here, so they inherit rather than override.
         */
        @JvmStatic
        fun forPlayer(
            request: GetOptions?,
            strategy: CacheStrategy,
            format: String?,
            cacheKey: String?,
            videoEvictionMode: VideoShape?,
            chunkSizeBytes: Long,
        ): VideoMemberStoreConfig = VideoMemberStoreConfig(
            strategy = strategy,
            headers = request?.headers ?: emptyMap(),
            includeQueryString = request?.includeQueryString ?: true,
            cacheKey = cacheKey,
            videoEvictionMode = videoEvictionMode,
            chunkSizeBytes = chunkSizeBytes,
            format = format,
            resolveSignedUrl = request?.resolveSignedUrl,
            ttl = request?.ttl,
            tags = request?.tags ?: emptyList(),
            pinned = request?.pinned ?: false,
            priority = request?.priority?.takeIf { it != DownloadPriority.NORMAL },
            version = request?.version,
            ignoreServerHeaders = request?.ignoreServerHeaders?.takeIf { it },
            retry = request?.retry,
            timeouts = request?.timeouts,
        )
    }
}

/** Outcome of [MediaCache.warmVideoSection]: per-class member tallies. */
data class WarmSectionResult(val membersWarmed: Int, val membersFailed: Int)

/**
 * Options for the canonical [MediaCache.warmVideoSection] (url-first) - the
 * explicit `[fromSeconds, toSeconds)` adaptive (HLS/DASH) warm on the cache. Bundles the
 * window + rendition knobs with the full [GetOptions] request set; omit the
 * window to warm the whole video. Pass [store] to reuse an explicit member store
 * (default: implicit, auto-created/closed). Mirrors the JS core + native SDKs.
 */
data class WarmVideoSectionOptions(
    val fromSeconds: Double = -1.0,
    val toSeconds: Double = -1.0,
    val bitrate: String = "highest",
    /** Force the adaptive container; null sniffs `.m3u8` → HLS / `.mpd` → DASH. */
    val format: String? = null,
    /** Optional explicit member store (reuse across sections). Default implicit. */
    val store: VideoMemberStore? = null,
    val request: GetOptions = GetOptions(),
)

/** Thrown by [VideoMemberStore.fetchThrough] on a cache-only miss / network error. */
class VideoMemberException(message: String) : RuntimeException(message)

/**
 * Library-originated failure surfaced from the C++ core by [MediaCache.get] /
 * [MediaCache.getBlocking] - a failed download with nothing servable cached,
 * or a `CACHE_ONLY` miss. Mirrors the JS core's `MediaCacheError` rejection
 * contract ("response or throw"): the message carries the real transport /
 * HTTP cause instead of collapsing every failure into a null.
 *
 * [code] is `CACHE_ONLY_MISS` for cache-only misses (parity with the JS
 * `CacheOnlyMissError`), `GET_FAILED` otherwise.
 */
class MediaCacheException(
    message: String,
    /** From the core when it has one to give; otherwise inferred from [message]. */
    val code: String = if (message.startsWith("cache-only")) "CACHE_ONLY_MISS" else "GET_FAILED",
) : RuntimeException(message) {
    /**
     * The negative cache answered from a remembered failure and NO REQUEST WAS
     * MADE - distinct from a request that was made and failed.
     * [MediaCache.getFailure] has the detail, including when the asset will
     * next be probed.
     */
    val isSuppressed: Boolean get() = code == "REQUEST_SUPPRESSED"
}

/**
 * Stateful per-video member store (mirror of C++ `VideoMemberStore`). One per
 * video; borrows the cache's composite/range storage + HTTP client, so it MUST
 * be closed before its owning [MediaCache]. [Closeable].
 *
 * [close] is safe from any thread, including while a player's loader thread is
 * inside [fetchThrough]: that call finishes and the native store is freed when
 * it returns. After closing, [read] returns `null`, [write] and [note] do
 * nothing, [signUrl] returns the URL unchanged and [fetchThrough] throws
 * [VideoMemberException].
 */
class VideoMemberStore internal constructor(storePtr: Long) : Closeable {

    // A native registry id rather than a pointer, so a call racing close() finds
    // either the live store or nothing; 0 once closed.
    private val handle = AtomicLong(storePtr)
    private val storePtr: Long get() = handle.get()

    /** Underlying native handle, for cache-level ops like [MediaCache.warmVideoSection]. */
    internal val nativeStorePtr: Long get() = storePtr

    /** Note a request so the parent key / master manifest can be established. */
    fun note(url: String, isManifest: Boolean = false) {
        NativeBridge.videoMemberNote(storePtr, url, isManifest)
    }

    /** Resolved parent key (empty until the first note/fetch). */
    val parentCacheKey: String get() = NativeBridge.videoMemberParentCacheKey(storePtr)

    /** Member id for [url] (+ optional half-open byte range). */
    fun memberId(url: String, range: ByteRange? = null): String =
        NativeBridge.videoMemberId(storePtr, url, range?.fromBytes ?: -1L, range?.toBytes ?: -1L)

    /** Cache read honouring strategy; `null` on miss / network-first|only gate. */
    fun read(url: String, range: ByteRange? = null): ByteArray? =
        NativeBridge.videoMemberRead(storePtr, url, range?.fromBytes ?: -1L, range?.toBytes ?: -1L)

    /** Persist a member (no-op for cache-only strategy). */
    fun write(url: String, data: ByteArray, kind: MemberKind = MemberKind.SEGMENT, range: ByteRange? = null) {
        NativeBridge.videoMemberWrite(storePtr, url, data, kind.value, range?.fromBytes ?: -1L, range?.toBytes ?: -1L)
    }

    /**
     * Read-or-fetch a member honouring strategy. Fetches over the network on a
     * miss (re-signing + retrying once on 401/403, writing fetched bytes back).
     * Throws [VideoMemberException] on a cache-only miss / network error.
     */
    fun fetchThrough(url: String, kind: MemberKind = MemberKind.SEGMENT, range: ByteRange? = null): ByteArray {
        val ptr = storePtr
        return NativeBridge.videoMemberFetchThrough(ptr, url, kind.value, range?.fromBytes ?: -1L, range?.toBytes ?: -1L)
            ?: throw VideoMemberException(
                if (ptr == 0L) "fetchThrough failed for \"$url\": the VideoMemberStore is closed"
                else "fetchThrough failed for \"$url\" (cache-only miss or network error)",
            )
    }

    /**
     * Mint the network fetch URL via the resolver (reuse-until-expiry). Returns
     * [url] unchanged when no resolver is configured.
     */
    fun signUrl(url: String, forceRefresh: Boolean = false): String =
        NativeBridge.videoMemberSignUrl(storePtr, url, forceRefresh)

    /** Drop any cached signed URL for [url] so the next sign re-resolves. */
    fun invalidateSignedUrl(url: String) {
        NativeBridge.videoMemberInvalidateSignedUrl(storePtr, url)
    }

    override fun close() {
        val ptr = handle.getAndSet(0L)
        if (ptr != 0L) NativeBridge.destroyVideoMemberStore(ptr)
    }
}
