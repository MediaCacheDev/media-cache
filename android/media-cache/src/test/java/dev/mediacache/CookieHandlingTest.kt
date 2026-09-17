package dev.mediacache

import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

/**
 * Cookies on Android, end to end through the executor.
 *
 * The store itself is the WebView's in production (`platformCookieJar`), which
 * needs a WebView and so cannot be reached from a JVM test. What these tests
 * cover is everything around it: that a `Set-Cookie` is handed to the store,
 * that what the store returns is sent on the next request, that a login's
 * redirect hop is not the one place it all falls apart, and that a caller who
 * names a cookie themselves is not overruled. [InMemoryCookieJar] stands in for
 * the store - it is the same fallback production uses when WebView is absent,
 * so it is real code rather than a test double.
 */
class CookieHandlingTest {
    private lateinit var server: MockWebServer
    private lateinit var jar: InMemoryCookieJar
    private lateinit var executor: OkHttpExecutor

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        jar = InMemoryCookieJar()
        executor = OkHttpExecutor(cookieJar = jar)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun url(path: String = "/asset.bin"): String = server.url(path).toString()

    // ─── the round trip ───────────────────────────────────────

    @Test
    fun `a Set-Cookie from the origin is sent back on the next request`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=abc123; Path=/"))
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/login"), "GET", emptyMap())
        server.takeRequest()

        executor.execute(url("/asset.bin"), "GET", emptyMap())

        assertEquals("sid=abc123", server.takeRequest().getHeader("Cookie"))
    }

    // A login that answers 302 + Set-Cookie is the common shape, and the reason
    // this belongs in the HTTP layer: OkHttp applies the jar per hop, so the
    // cookie set by the redirect is already on the request that follows it.
    @Test
    fun `a cookie set on a redirect hop is carried to the destination`() {
        server.enqueue(
            MockResponse()
                .setResponseCode(302)
                .addHeader("Set-Cookie", "sid=from-redirect; Path=/")
                .addHeader("Location", "/asset.bin")
        )
        server.enqueue(MockResponse().setBody("payload"))

        val result = executor.execute(url("/login"), "GET", emptyMap())

        assertEquals(200, result[0] as Int)
        server.takeRequest()
        assertEquals("sid=from-redirect", server.takeRequest().getHeader("Cookie"))
    }

    @Test
    fun `a cookie scoped to another path is not sent`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "admin=1; Path=/admin"))
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/admin/login"), "GET", emptyMap())
        server.takeRequest()

        executor.execute(url("/public/asset.bin"), "GET", emptyMap())

        assertNull(server.takeRequest().getHeader("Cookie"))
    }

    @Test
    fun `an expired Set-Cookie clears the session`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=abc123; Path=/"))
        server.enqueue(
            MockResponse().setBody("ok")
                .addHeader("Set-Cookie", "sid=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
        )
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/login"), "GET", emptyMap())
        server.takeRequest()
        executor.execute(url("/logout"), "GET", emptyMap())
        server.takeRequest()

        executor.execute(url("/asset.bin"), "GET", emptyMap())

        assertNull(server.takeRequest().getHeader("Cookie"))
    }

    // Streaming is the path video takes, and it builds its request separately
    // from `execute` - so it gets its own proof that the session travels.
    @Test
    fun `a streamed request carries the session too`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=streamed; Path=/"))
        server.enqueue(MockResponse().setBody("video-bytes"))

        executor.execute(url("/login"), "GET", emptyMap())
        server.takeRequest()

        val opened = executor.openStream(url("/video.mp4"), "GET", emptyMap())
        executor.closeStream(opened[3] as Long)

        assertEquals("sid=streamed", server.takeRequest().getHeader("Cookie"))
    }

    // ─── who wins ─────────────────────────────────────────────

    // OkHttp would replace a caller's `Cookie` header with whatever the store
    // holds. A caller who names the cookie has decided; the store stays out of
    // it, in both directions.
    @Test
    fun `a caller's own Cookie header is not replaced by the store`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=from-store; Path=/"))
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/login"), "GET", emptyMap())
        server.takeRequest()

        executor.execute(url("/asset.bin"), "GET", mapOf("Cookie" to "sid=chosen-by-caller"))

        assertEquals("sid=chosen-by-caller", server.takeRequest().getHeader("Cookie"))
    }

    @Test
    fun `a request that names its own cookie does not teach the store a new one`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=unwanted; Path=/"))
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/asset.bin"), "GET", mapOf("Cookie" to "sid=chosen-by-caller"))
        server.takeRequest()

        executor.execute(url("/other.bin"), "GET", emptyMap())

        assertNull(server.takeRequest().getHeader("Cookie"))
    }

    // ─── the off switch ───────────────────────────────────────

    @Test
    fun `cookies off means nothing is stored and nothing is sent`() {
        val noCookies = OkHttpExecutor(cookies = false)
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=abc123; Path=/"))
        server.enqueue(MockResponse().setBody("ok"))

        noCookies.execute(url("/login"), "GET", emptyMap())
        server.takeRequest()

        noCookies.execute(url("/asset.bin"), "GET", emptyMap())

        assertNull(server.takeRequest().getHeader("Cookie"))
    }

    // The cache is not a party to any of this: nothing it stores is a cookie,
    // and turning the store off leaves an explicitly passed one working.
    @Test
    fun `an explicit Cookie header still works with the store off`() {
        val noCookies = OkHttpExecutor(cookies = false)
        server.enqueue(MockResponse().setBody("ok"))

        noCookies.execute(url(), "GET", mapOf("Cookie" to "sid=manual"))

        assertEquals("sid=manual", server.takeRequest().getHeader("Cookie"))
    }

    // ─── the bridge Flutter reaches the store through ─────────
    //
    // Dart's HttpClient keeps its cookies in the VM, so a Flutter login has to
    // be handed over explicitly. These two methods are that hand-over, and the
    // contract is that afterwards the executor behaves exactly as if it had
    // made the login request itself.

    @Test
    fun `a cookie deposited from outside is sent on the next request`() {
        executor.storeCookies(url("/login"), listOf("sid=from-dart; Path=/"))
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/asset.bin"), "GET", emptyMap())

        assertEquals("sid=from-dart", server.takeRequest().getHeader("Cookie"))
    }

    @Test
    fun `several Set-Cookie lines are all deposited`() {
        executor.storeCookies(
            url("/login"),
            listOf("sid=abc; Path=/", "theme=dark; Path=/"),
        )
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url("/asset.bin"), "GET", emptyMap())

        val sent = server.takeRequest().getHeader("Cookie")
        assertTrue(sent!!.contains("sid=abc"))
        assertTrue(sent.contains("theme=dark"))
    }

    @Test
    fun `loadCookies reports what the next request would carry`() {
        executor.storeCookies(url("/login"), listOf("sid=abc; Path=/"))

        assertEquals("sid=abc", executor.loadCookies(url("/asset.bin")))
    }

    @Test
    fun `loadCookies is empty for a path the cookie is not scoped to`() {
        executor.storeCookies(url("/area"), listOf("sid=abc; Path=/area"))

        assertEquals("", executor.loadCookies(url("/elsewhere")))
    }

    @Test
    fun `a session learned from the wire is readable back through the bridge`() {
        server.enqueue(MockResponse().setBody("ok").addHeader("Set-Cookie", "sid=abc; Path=/"))

        executor.execute(url("/login"), "GET", emptyMap())

        assertEquals("sid=abc", executor.loadCookies(url("/asset.bin")))
    }

    @Test
    fun `the bridge is closed on a cache that opted out of the store`() {
        val noCookies = OkHttpExecutor(cookies = false)

        noCookies.storeCookies(url("/login"), listOf("sid=abc; Path=/"))

        assertEquals("", noCookies.loadCookies(url("/asset.bin")))
    }

    @Test
    fun `a malformed deposit is dropped rather than throwing`() {
        executor.storeCookies(url("/login"), listOf("this is not a cookie"))
        executor.storeCookies("not a url at all", listOf("sid=abc; Path=/"))

        assertEquals("", executor.loadCookies(url("/asset.bin")))
    }

    // ─── the store itself ─────────────────────────────────────

    @Test
    fun `the in-memory store keeps the newest value for a cookie`() {
        val target = "https://origin.test/".toHttpUrl()
        jar.saveFromResponse(target, listOf(Cookie.parse(target, "sid=first; Path=/")!!))
        jar.saveFromResponse(target, listOf(Cookie.parse(target, "sid=second; Path=/")!!))

        val loaded = jar.loadForRequest(target)

        assertEquals(1, loaded.size)
        assertEquals("second", loaded[0].value)
    }

    @Test
    fun `the in-memory store keeps a secure cookie off plain http`() {
        val secureUrl = "https://origin.test/".toHttpUrl()
        jar.saveFromResponse(secureUrl, listOf(Cookie.parse(secureUrl, "sid=x; Path=/; Secure")!!))

        assertTrue(jar.loadForRequest(secureUrl).isNotEmpty())
        assertTrue(jar.loadForRequest("http://origin.test/".toHttpUrl()).isEmpty())
    }

    // The production default resolves to *some* working jar even where WebView
    // is unreachable, which is exactly the situation this test runs in.
    @Test
    fun `the platform jar falls back rather than failing when WebView is absent`() {
        val fallback: CookieJar = platformCookieJar()

        assertTrue(fallback is InMemoryCookieJar)
    }
}
