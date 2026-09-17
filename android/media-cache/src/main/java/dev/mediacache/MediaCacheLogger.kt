package dev.mediacache

import android.util.Log
import java.util.concurrent.Executor

/**
 * Where MediaCache's diagnostics go. See docs/logging-and-error-handling-design.md.
 *
 * A library does not own the host's output, so nothing here writes anywhere by
 * default that the app has not asked for. Install one of these and every record
 * - from the Kotlin SDK *and* from the C++ core underneath it - arrives in one
 * stream, correctly interleaved, as structured fields rather than a formatted
 * sentence.
 *
 * ```kotlin
 * CacheConfig(
 *     logLevel = LogLevel.DEBUG,
 *     logger = MediaCacheLogger { level, event, context ->
 *         Timber.log(level.toAndroidPriority(), "%s %s", event, context)
 *     },
 * )
 * ```
 *
 * **Your implementation is called from arbitrary threads.** Records originate on
 * download workers, the index flush thread, eviction cleanup, cache sync and
 * detached prefetch threads - up to six concurrent callers, none of them the
 * main thread. `Timber` and `android.util.Log` are thread-safe, so the common
 * cases need no thought; a sink that appends to a file or mutates a list does.
 * Wrap it with [serialized] if you would rather not think about it.
 *
 * **It must also not block.** A slow sink stalls whichever download worker
 * happened to log, because there is no queue between you and it.
 *
 * The single method is deliberate: it makes a Timber or Crashlytics adapter a
 * one-line lambda, and it is the same shape in TypeScript, Swift and Dart, so
 * one team's mental model carries across platforms.
 */
public fun interface MediaCacheLogger {
    /**
     * @param level severity; already filtered against the configured level, so
     *   there is no need to check it again.
     * @param event a stable, low-cardinality name from [LogEvents] such as
     *   `download.failed` - safe to group and alert on.
     * @param context structured fields keyed by [LogFields] names. URLs are
     *   already redacted (query strings and credentials stripped) unless the
     *   cache was configured otherwise.
     */
    public fun log(level: LogLevel, event: String, context: Map<String, Any?>)

    public companion object {
        /**
         * Writes to logcat under the `MediaCache` tag, one line per record.
         *
         * This is what a host gets by installing nothing but a `logLevel`, and
         * it exists so that "turn logging up and look" needs no code. Not a
         * production destination: logcat is unreachable on a user's device.
         */
        @JvmStatic
        public fun logcat(tag: String = "MediaCache"): MediaCacheLogger =
            MediaCacheLogger { level, event, context ->
                val line = if (context.isEmpty()) event else "$event $context"
                when (level) {
                    LogLevel.TRACE, LogLevel.DEBUG -> Log.d(tag, line)
                    LogLevel.INFO -> Log.i(tag, line)
                    LogLevel.WARN -> Log.w(tag, line)
                    LogLevel.ERROR -> Log.e(tag, line)
                    LogLevel.SILENT -> Unit
                }
            }

        /** Discards everything. The default when no logger is configured. */
        @JvmStatic
        public val NONE: MediaCacheLogger = MediaCacheLogger { _, _, _ -> }
    }
}

/**
 * Hands records to [this] one at a time on [executor], for sinks that are not
 * thread-safe.
 *
 * Opt-in rather than automatic: most sinks are already thread-safe, and forcing
 * everyone through a queue would add a hop that Timber and logcat users do not
 * need. Note the trade - records arrive later than the thing they describe, and
 * a record emitted just before a crash may never be delivered at all.
 */
public fun MediaCacheLogger.serialized(executor: Executor): MediaCacheLogger =
    MediaCacheLogger { level, event, context ->
        executor.execute { log(level, event, context) }
    }

/** The `android.util.Log` priority matching this level, for Timber adapters. */
public fun LogLevel.toAndroidPriority(): Int = when (this) {
    LogLevel.TRACE -> Log.VERBOSE
    LogLevel.DEBUG -> Log.DEBUG
    LogLevel.INFO -> Log.INFO
    LogLevel.WARN -> Log.WARN
    LogLevel.ERROR -> Log.ERROR
    LogLevel.SILENT -> Log.ASSERT
}

/**
 * The SDK's own view of a logger: a level check that costs an int comparison,
 * and lambda-built context so that a record nobody will see costs nothing to
 * *not* build.
 *
 * Every internal call site goes through this rather than touching
 * [MediaCacheLogger] directly, which is what makes the gating uniform and
 * removes any temptation to reach for `android.util.Log`.
 *
 * Public because the React Native, Capacitor and Flutter bridges log at their
 * own boundaries and need the same level check, the same redaction and the same
 * event vocabulary; three private copies of this would be three chances for the
 * rules to drift. Host apps can use it for the same reason.
 */
public class MediaCacheLog(
    @PublishedApi internal val sink: MediaCacheLogger,
    @PublishedApi internal val threshold: LogLevel,
    @PublishedApi internal val bound: Map<String, Any?> = emptyMap(),
    /** Per-instance rather than global: two caches may disagree about it. */
    @PublishedApi internal val redactUrls: Boolean = true,
) {
    /** A logger that adds [fields] to every record - a session id, a cache key. */
    public fun with(vararg fields: Pair<String, Any?>): MediaCacheLog =
        MediaCacheLog(sink, threshold, bound + fields.toMap(), redactUrls)

    public fun isEnabled(level: LogLevel): Boolean =
        threshold != LogLevel.SILENT && level.value >= threshold.value

    public inline fun trace(event: String, context: () -> Map<String, Any?> = { emptyMap() }): Unit =
        emit(LogLevel.TRACE, event, context)

    public inline fun debug(event: String, context: () -> Map<String, Any?> = { emptyMap() }): Unit =
        emit(LogLevel.DEBUG, event, context)

    public inline fun info(event: String, context: () -> Map<String, Any?> = { emptyMap() }): Unit =
        emit(LogLevel.INFO, event, context)

    public inline fun warn(event: String, context: () -> Map<String, Any?> = { emptyMap() }): Unit =
        emit(LogLevel.WARN, event, context)

    public inline fun error(event: String, context: () -> Map<String, Any?> = { emptyMap() }): Unit =
        emit(LogLevel.ERROR, event, context)

    /**
     * Inline so the [context] lambda is not allocated when the level is off -
     * this sits in the ExoPlayer read loop, which runs thousands of times per
     * file.
     */
    @PublishedApi
    internal inline fun emit(level: LogLevel, event: String, context: () -> Map<String, Any?>) {
        if (!isEnabled(level)) return
        deliver(level, event, context())
    }

    /**
     * A throwing sink must not take down the caller - which here is often a
     * playback thread. There is nowhere to report the failure to, so it goes to
     * logcat as the one destination that cannot itself be the broken sink.
     */
    @PublishedApi
    internal fun deliver(level: LogLevel, event: String, context: Map<String, Any?>) {
        val merged = if (bound.isEmpty()) context else bound + context
        try {
            sink.log(level, event, if (redactUrls) MediaCacheRedaction.apply(merged) else merged)
        } catch (t: Throwable) {
            Log.w("MediaCache", "logger threw while handling $event", t) // log-sink-fallback
        }
    }

    public companion object {
        /** For code paths that run before or without a configured cache. */
        @JvmField
        public val SILENT: MediaCacheLog = MediaCacheLog(MediaCacheLogger.NONE, LogLevel.SILENT)
    }
}

/**
 * Strips credentials from URL-shaped fields before they reach a sink.
 *
 * The C++ core redacts its own records; this covers the ones the Kotlin SDK
 * emits, so the rule holds wherever a record came from. Applied centrally for
 * the same reason it is in the core: a new call site cannot forget, and a
 * third-party sink cannot bypass it.
 */
internal object MediaCacheRedaction {
    fun apply(context: Map<String, Any?>): Map<String, Any?> {
        if (context.isEmpty()) return context
        var copy: MutableMap<String, Any?>? = null
        for ((key, value) in context) {
            if (value !is String || !needsRedaction(key, value)) continue
            val redacted = redactUrl(value)
            if (redacted != value) {
                (copy ?: context.toMutableMap().also { copy = it })[key] = redacted
            }
        }
        return copy ?: context
    }

    private fun isUrlField(key: String): Boolean = key.length >= 3 && key.endsWith("url", true)

    /**
     * Two rules, because a signature does not only travel in fields called
     * "url". The default cache key *is* the request URL, so a name-based rule
     * alone leaks the signature in `cacheKey` on the first signed request; any
     * value shaped like an absolute URL is treated as one. An app-authored key
     * such as `video?id=7` has no scheme and is left alone.
     */
    private fun needsRedaction(key: String, value: String): Boolean {
        if (!value.contains('?') && !value.contains('@')) return false
        return isUrlField(key) || value.contains("://")
    }

    /**
     * Keeps scheme, host and path; drops the query string and any userinfo.
     * `https://cdn.x/a.mp4?X-Amz-Signature=…` becomes `https://cdn.x/a.mp4?…`.
     */
    fun redactUrl(raw: String): String {
        var url = raw
        val schemeEnd = url.indexOf("://")
        if (schemeEnd >= 0) {
            val authorityStart = schemeEnd + 3
            val authorityEnd = url.indexOf('/', authorityStart).let {
                if (it == -1) url.length else it
            }
            val at = url.lastIndexOf('@', authorityEnd - 1)
            if (at >= authorityStart) url = url.removeRange(authorityStart, at + 1)
        }
        val query = url.indexOf('?')
        return if (query == -1) url else url.substring(0, query) + "?…"
    }
}
