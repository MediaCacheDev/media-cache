package dev.mediacache

import okhttp3.Call
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class OkHttpExecutor @JvmOverloads constructor(
    /**
     * Whether the app's cookie store is attached to these requests - see
     * `CookieJars.kt`. On by default, which matches `URLSession` on Apple
     * platforms and React Native's own networking here. Turn it off for a cache
     * that should never present ambient credentials.
     */
    private val cookies: Boolean = true,
    /** Overridden by tests that want a store they can reason about. */
    private val cookieJar: CookieJar? = null,
) {
    /**
     * Set by the cache that owns this executor, so HTTP-layer records reach the
     * same sink at the same level as everything else. A property rather than a
     * constructor parameter because the Flutter plugin constructs this itself
     * and assigns the log afterwards.
     */
    public var log: MediaCacheLog = MediaCacheLog.SILENT

    // Built on first use rather than at construction: owners assign [log]
    // afterwards, and resolving the cookie store is the one part of this setup
    // that has something to say when it cannot do what was asked.
    /**
     * The store these requests draw on, resolved once. Held separately from the
     * client because [loadCookies] and [storeCookies] hand it to callers whose
     * own HTTP client has no way of reaching it - Flutter's `dart:io`
     * `HttpClient`, most of all, which keeps cookies in the Dart VM and would
     * otherwise leave a logged-in app unauthenticated here.
     *
     * `NO_COOKIES` when the owner opted out, which makes both of those methods
     * no-ops without a special case: a cache told not to take part in the app
     * session should not become a back door into it either.
     */
    private val jar: CookieJar by lazy {
        cookieJar ?: if (cookies) platformCookieJar(log) else CookieJar.NO_COOKIES
    }

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(DEFAULT_CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(DEFAULT_STALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .followRedirects(true)
            .cookieJar(jar)
            .build()
    }

    /**
     * For requests that carry a `Cookie` header of their own.
     *
     * OkHttp resolves the collision in the jar's favour - it *replaces* the
     * header with whatever the store has for that URL - which would quietly
     * discard a session the caller passed deliberately. A caller who names the
     * cookie has made the decision, so those requests run on a client with no
     * jar at all: nothing is substituted on the way out, and nothing is learned
     * from the response on the way back.
     *
     * `newBuilder()` shares the connection pool and the dispatcher, so this is
     * the same client in every respect that matters - including [cancel],
     * which sweeps the dispatcher both of them are on.
     */
    private val clientWithoutJar: OkHttpClient by lazy {
        client.newBuilder().cookieJar(CookieJar.NO_COOKIES).build()
    }

    /**
     * A timeout of 0 keeps the client's default. OkHttp's read timeout is the
     * gap allowed between bytes, which is exactly the stall limit; there is no
     * call timeout, so a long transfer that keeps moving is never cut off.
     */
    private fun clientFor(
        headers: Map<String, String>,
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
    ): OkHttpClient {
        val base = if (headers.keys.any { it.equals("Cookie", ignoreCase = true) }) clientWithoutJar
            else client
        val connectMs = if (connectTimeoutMs > 0) connectTimeoutMs else DEFAULT_CONNECT_TIMEOUT_MS
        val stallMs = if (stallTimeoutMs > 0) stallTimeoutMs else DEFAULT_STALL_TIMEOUT_MS
        if (connectMs == DEFAULT_CONNECT_TIMEOUT_MS && stallMs == DEFAULT_STALL_TIMEOUT_MS) return base
        return base.newBuilder()
            .connectTimeout(connectMs, TimeUnit.MILLISECONDS)
            .readTimeout(stallMs, TimeUnit.MILLISECONDS)
            .build()
    }

    /**
     * The `Cookie` header this executor would send to [url] right now, or an
     * empty string when the store has nothing (or is switched off).
     */
    fun loadCookies(url: String): String {
        val target = url.toHttpUrlOrNull() ?: return ""
        return try {
            val header = jar.loadForRequest(target).joinToString("; ") { "${it.name}=${it.value}" }
            log.debug(LogEvents.HTTP_COOKIES_BRIDGED) {
                mapOf(LogFields.URL to url, LogFields.MODE to "load", LogFields.COUNT to
                    (if (header.isEmpty()) 0 else header.count { it == ';' } + 1))
            }
            header
        } catch (t: Throwable) {
            log.warn(LogEvents.HTTP_COOKIE_BRIDGE_FAILED) {
                mapOf(
                    LogFields.URL to url,
                    LogFields.MODE to "load",
                    LogFields.ERROR to (t.message ?: t.javaClass.simpleName),
                )
            }
            ""
        }
    }

    /**
     * Teaches the store the `Set-Cookie` lines an HTTP response carried, as if
     * this executor had made the request itself. Values that don't parse
     * against [url] are dropped rather than failing the batch - a response can
     * legitimately carry a cookie scoped to a domain this URL isn't in.
     */
    fun storeCookies(url: String, setCookieHeaders: List<String>) {
        val target = url.toHttpUrlOrNull() ?: return
        val parsed = setCookieHeaders.mapNotNull { Cookie.parse(target, it) }
        if (parsed.isEmpty()) {
            if (setCookieHeaders.isNotEmpty()) {
                log.warn(LogEvents.HTTP_COOKIE_BRIDGE_FAILED) {
                    mapOf(
                        LogFields.URL to url,
                        LogFields.MODE to "store",
                        LogFields.COUNT to setCookieHeaders.size,
                        LogFields.REASON to "no-cookie-parsed-for-url",
                    )
                }
            }
            return
        }
        try {
            jar.saveFromResponse(target, parsed)
            log.debug(LogEvents.HTTP_COOKIES_BRIDGED) {
                mapOf(LogFields.URL to url, LogFields.MODE to "store", LogFields.COUNT to parsed.size)
            }
        } catch (t: Throwable) {
            log.warn(LogEvents.HTTP_COOKIE_BRIDGE_FAILED) {
                mapOf(
                    LogFields.URL to url,
                    LogFields.MODE to "store",
                    LogFields.COUNT to parsed.size,
                    LogFields.ERROR to (t.message ?: t.javaClass.simpleName),
                )
            }
        }
    }

    // Every in-flight Call, keyed by an internal id, retained from *before*
    // `execute()` until the request is fully done. This is what makes cancel
    // reliable: `cancel(url)` scans these Calls and cancels them directly.
    //
    // Why not just scan `client.dispatcher.{queued,running}Calls()`? A
    // *synchronous* OkHttp Call is removed from the Dispatcher's running list
    // the instant `execute()` returns the response headers - i.e. before the
    // body is drained (streaming) or read (`body.bytes()`). So the Dispatcher
    // scan can only see the connect/header phase; a Call parked reading a
    // delayed body is invisible to it and would park until the readTimeout.
    // Holding the Call ourselves closes that window in every phase.
    private class Holder(val call: Call, val url: String) {
        @Volatile var response: Response? = null
    }

    private val inFlight = ConcurrentHashMap<Long, Holder>()
    private val nextCallId = AtomicLong(1)

    // streamId → callId, so readChunk/closeStream can reach the retained Holder.
    private val streams = ConcurrentHashMap<Long, Long>()
    private val nextStreamId = AtomicLong(1)

    @Suppress("unused") // Called from JNI
    @JvmOverloads
    fun execute(
        url: String,
        method: String,
        headers: Map<String, String>,
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
    ): Array<Any?> {
        val callId = nextCallId.getAndIncrement()
        val call = clientFor(headers, connectTimeoutMs, stallTimeoutMs)
            .newCall(buildRequest(url, method, headers))
        inFlight[callId] = Holder(call, url)
        return try {
            val response = call.execute()
            val respHeaders = extractHeaders(response)
            val body = response.body?.use { it.bytes() } ?: ByteArray(0)
            arrayOf(Integer.valueOf(response.code), respHeaders, body, null)
        } catch (e: Exception) {
            arrayOf(Integer.valueOf(0), HashMap<String, String>(), ByteArray(0), e.message)
        } finally {
            inFlight.remove(callId)
        }
    }

    @Suppress("unused") // Called from JNI - opens HTTP connection, returns metadata without reading body
    @JvmOverloads
    fun openStream(
        url: String,
        method: String,
        headers: Map<String, String>,
        connectTimeoutMs: Long = 0,
        stallTimeoutMs: Long = 0,
    ): Array<Any?> {
        val callId = nextCallId.getAndIncrement()
        val call = clientFor(headers, connectTimeoutMs, stallTimeoutMs)
            .newCall(buildRequest(url, method, headers))
        val holder = Holder(call, url)
        // Register BEFORE execute() so a cancel arriving while we're parked
        // waiting for response headers (e.g. a server-side pre-header delay)
        // can still abort this Call - it isn't in the Dispatcher's running
        // list yet from our perspective, and won't be there at all once the
        // body starts streaming.
        inFlight[callId] = holder
        return try {
            val response = call.execute()
            holder.response = response
            val respHeaders = extractHeaders(response)
            val contentLength = response.body?.contentLength() ?: -1L
            val streamId = nextStreamId.getAndIncrement()
            streams[streamId] = callId
            arrayOf(
                Integer.valueOf(response.code),
                respHeaders,
                java.lang.Long.valueOf(contentLength),
                java.lang.Long.valueOf(streamId),
                null
            )
        } catch (e: Exception) {
            inFlight.remove(callId)
            arrayOf(Integer.valueOf(0), HashMap<String, String>(), java.lang.Long.valueOf(-1L), java.lang.Long.valueOf(0L), e.message)
        }
    }

    @Suppress("unused") // Called from JNI - reads next chunk from an open stream
    fun readChunk(streamId: Long, maxBytes: Int): ByteArray {
        val holder = streams[streamId]?.let { inFlight[it] } ?: return ByteArray(0)
        // A cancel may have landed between chunks; bail before parking on read.
        if (holder.call.isCanceled()) return ByteArray(0)
        return try {
            val source = holder.response?.body?.source() ?: return ByteArray(0)
            val buf = ByteArray(maxBytes)
            val read = source.read(buf, 0, maxBytes)
            if (read <= 0) ByteArray(0)
            else if (read == maxBytes) buf
            else buf.copyOfRange(0, read)
        } catch (e: Exception) {
            // Includes the "Socket closed" / "Canceled" thrown when cancel(url)
            // aborts this stream mid-read. Surfaced to the native streaming loop
            // as an empty chunk (end-of-stream), which unblocks the parked
            // blocking get() so teardown's drain barrier can proceed.
            // Reported as end-of-stream to the native loop, so without this
            // record a cancelled read and a genuinely finished body look
            // identical from every other vantage point.
            log.warn(LogEvents.DOWNLOAD_FAILED) {
                mapOf(
                    LogFields.ERROR to (e.message ?: e.javaClass.simpleName),
                    LogFields.REASON to "stream-read-failed",
                )
            }
            ByteArray(0)
        }
    }

    @Suppress("unused") // Called from JNI - closes an open stream
    fun closeStream(streamId: Long) {
        val callId = streams.remove(streamId) ?: return
        val holder = inFlight.remove(callId)
        try {
            holder?.response?.close()
        } catch (_: Exception) {}
    }

    @Suppress("unused") // Called from JNI
    fun cancel(url: String) {
        // Primary path: cancel the retained Call(s) for this URL directly. This
        // works in every phase - waiting for headers inside execute(), or
        // parked in a streaming body read - because we own the Call reference
        // regardless of where OkHttp's Dispatcher thinks it is.
        for (holder in inFlight.values) {
            if (holder.url == url) {
                try { holder.call.cancel() } catch (_: Exception) {}
            }
        }
        // Belt-and-braces: also sweep the Dispatcher in case a Call was created
        // by a path that didn't register above (future call sites).
        client.dispatcher.queuedCalls()
            .filter { it.request().url.toString() == url }
            .forEach { it.cancel() }
        client.dispatcher.runningCalls()
            .filter { it.request().url.toString() == url }
            .forEach { it.cancel() }
    }

    private fun buildRequest(url: String, method: String, headers: Map<String, String>): Request {
        val builder = Request.Builder().url(url)
        headers.forEach { (k, v) -> builder.addHeader(k, v) }
        when (method.uppercase()) {
            "HEAD" -> builder.head()
            "POST" -> builder.post(ByteArray(0).toRequestBody(null))
            "PUT" -> builder.put(ByteArray(0).toRequestBody(null))
            else -> builder.get()
        }
        return builder.build()
    }

    private fun extractHeaders(response: Response): HashMap<String, String> {
        val map = HashMap<String, String>()
        response.headers.forEach { (name, value) -> map[name.lowercase()] = value }
        return map
    }

    private companion object {
        /** Mirrors `kDefaultConnectTimeoutMs` / `kDefaultStallTimeoutMs` in platform_http.h. */
        const val DEFAULT_CONNECT_TIMEOUT_MS = 15_000L
        const val DEFAULT_STALL_TIMEOUT_MS = 30_000L
    }
}
