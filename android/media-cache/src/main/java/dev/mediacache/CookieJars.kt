package dev.mediacache

import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl

/**
 * Where cookies live on Android.
 *
 * OkHttp already understands cookies - it parses `Set-Cookie`, and
 * [Cookie.matches] implements the domain/path/secure rules - but it ships with
 * [CookieJar.NO_COOKIES], because storage is a decision it refuses to make for
 * you. This file makes it: by default the cache uses the same store as the rest
 * of the app, so a session established by a WebView login, by
 * `react-native-blob-util`, or by any other client is one the cache
 * automatically presents. That is what `URLSession` already does on Apple
 * platforms, and matching it is the whole point.
 *
 * The cache itself never stores a cookie. Its entry metadata is keyed per asset
 * and replayed indefinitely, so a cookie kept there would go stale, and -
 * because two identities share one cache entry - would hand one user's session
 * to another and write it to disk in the process. Cookies are transport state;
 * they belong to the transport.
 */

/**
 * The app-wide cookie store, or an in-process stand-in if it cannot be reached.
 *
 * `android.webkit.CookieManager` is a WebView API, and WebView is missing or
 * stubbed in a few real places - unit tests on the JVM, some headless and
 * embedded images. Rather than fail the request or silently drop the feature,
 * fall back to a jar that behaves the same way for the life of the process and
 * say so once, in a record, so the difference is visible to whoever is
 * wondering why a session did not survive a restart.
 */
internal fun platformCookieJar(log: MediaCacheLog = MediaCacheLog.SILENT): CookieJar {
    return try {
        val manager = android.webkit.CookieManager.getInstance()
        manager.setAcceptCookie(true)
        WebViewCookieJar(manager)
    } catch (t: Throwable) {
        log.warn(LogEvents.CONFIG_OPTION_DOWNGRADED) {
            mapOf(
                LogFields.FIELD to "cookies",
                LogFields.REASON to "webview-cookie-store-unavailable",
                LogFields.ERROR to (t.message ?: t.javaClass.simpleName),
                LogFields.MESSAGE to
                    "cookies are kept in memory for this process only - the WebView cookie " +
                    "store could not be reached, so sessions will not be shared with the rest " +
                    "of the app and will not survive a restart",
            )
        }
        InMemoryCookieJar()
    }
}

/**
 * Bridges OkHttp to the WebView cookie store - the same bridge React Native
 * builds for its own networking, which is why an RN app's `fetch` session and
 * this cache's requests end up on the same cookies.
 *
 * Storage handles the rules: `setCookie` applies domain, path, expiry and
 * `Secure` as the attributes dictate, and `getCookie` returns only what matches
 * the URL being requested. Reparsing that header against the request URL turns
 * it back into the `name=value` pairs OkHttp wants.
 */
internal class WebViewCookieJar(
    private val manager: android.webkit.CookieManager,
) : CookieJar {

    @Volatile private var lastFlushMs = 0L

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (cookies.isEmpty()) return
        val target = url.toString()
        // `Cookie.toString()` renders the attributes back out, so expiry and
        // scope survive the round trip rather than degrading to session cookies.
        for (cookie in cookies) manager.setCookie(target, cookie.toString())

        // Storing is cheap; persisting is a disk write, and plenty of origins
        // re-set a sticky cookie on *every* response - one flush per range
        // request of a video would be absurd. Rate-limiting it keeps the
        // session recoverable after a process death without paying per byte.
        // WebView also flushes on its own when the app backgrounds.
        val now = System.currentTimeMillis()
        if (now - lastFlushMs >= FLUSH_INTERVAL_MS) {
            lastFlushMs = now
            runCatching { manager.flush() }
        }
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val header = runCatching { manager.getCookie(url.toString()) }.getOrNull()
        if (header.isNullOrEmpty()) return emptyList()
        return header.split(';').mapNotNull { Cookie.parse(url, it.trim()) }
    }

    private companion object {
        const val FLUSH_INTERVAL_MS = 5_000L
    }
}

/**
 * A jar for the life of the process. Used when the WebView store is out of
 * reach, and by tests that want a store they can reason about.
 */
internal class InMemoryCookieJar : CookieJar {
    private val jar = mutableListOf<Cookie>()

    @Synchronized
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        val now = System.currentTimeMillis()
        for (cookie in cookies) {
            // Same name, domain and path is the same cookie being replaced -
            // including the replacement whose only purpose is to expire it.
            jar.removeAll {
                it.name == cookie.name && it.domain == cookie.domain && it.path == cookie.path
            }
            if (cookie.expiresAt > now) jar.add(cookie)
        }
    }

    @Synchronized
    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val now = System.currentTimeMillis()
        jar.removeAll { it.expiresAt <= now }
        return jar.filter { it.matches(url) }
    }
}
