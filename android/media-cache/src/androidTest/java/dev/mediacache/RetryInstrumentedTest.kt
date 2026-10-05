package dev.mediacache

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * End-to-end retry tests on Android. Mirrors the iOS `RetryTests.swift`
 * structure and verifies that:
 *
 *   - Kotlin `RetryConfig` serialised via `toJsonString()` survives the
 *     JNI boundary (`retry_config_json` string fields on
 *     `mc_config_t` / `mc_get_options_t`) and lands intact in the
 *     C++ `StrategyEngine` retry loop.
 *   - The documented HTTP-lane behaviours (maxRetries, perStatusCode,
 *     enabled:false, per-request override, non-retriable 4xx) observed in
 *     the JS Playwright e2e suite also hold when driven from Kotlin.
 */
@RunWith(AndroidJUnit4::class)
class RetryInstrumentedTest {

    private lateinit var server: MockWebServer
    private lateinit var basePath: String

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()

        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        basePath = File(ctx.cacheDir, "test_retry_${System.nanoTime()}").absolutePath
    }

    @After
    fun tearDown() {
        server.shutdown()
        File(basePath).deleteRecursively()
    }

    private fun url(path: String = "/data"): String = server.url(path).toString()

    private fun makeCache(retry: RetryConfig? = null): MediaCache =
        MediaCache(CacheConfig(
            basePath = basePath,
            maxSizeBytes = 10L * 1024 * 1024,
            strategy = CacheStrategy.NetworkFirst(),
            retry = retry,
        ))

    // 503 × 2 then 200 → succeeds with maxRetries: 2, exactly 3 hits on wire.
    @Test
    fun succeedsAfterRetriableHttpFailures() {
        server.enqueue(MockResponse().setResponseCode(503).setBody("fail-1"))
        server.enqueue(MockResponse().setResponseCode(503).setBody("fail-2"))
        server.enqueue(MockResponse().setResponseCode(200).setBody("success"))

        val cache = makeCache(RetryConfig(http = HttpRetryConfig(
            enabled = true,
            maxRetries = 2,
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 20,
        )))
        try {
            val result = cache.getBlocking(url("/flaky.bin"),
                GetOptions(strategy = CacheStrategy.NetworkFirst()))
            assertNotNull("retry should have recovered on attempt 3", result)
            assertEquals(3, server.requestCount)
        } finally {
            cache.destroy()
        }
    }

    // Default policy (HTTP lane disabled) MUST NOT retry retriable HTTP errors.
    @Test
    fun defaultPolicyDoesNotRetryHttpErrors() {
        server.enqueue(MockResponse().setResponseCode(503).setBody("fail"))

        val cache = makeCache() // cache-level retry left null → engine default
        try {
            // A failed download with nothing servable cached now throws
            // MediaCacheException (the "response or throw" contract).
            try {
                cache.getBlocking(url("/default-fail.bin"),
                    GetOptions(strategy = CacheStrategy.NetworkFirst()))
                fail("failed fetch with nothing cached must throw")
            } catch (e: MediaCacheException) {
                assertEquals("GET_FAILED", e.code)
            }
            assertEquals(1, server.requestCount)
        } finally {
            cache.destroy()
        }
    }

    // Exhausted retries → null, exactly maxRetries + 1 hits.
    @Test
    fun exhaustedRetriesSurfaceAsFailure() {
        repeat(10) { server.enqueue(MockResponse().setResponseCode(503).setBody("fail")) }

        val cache = makeCache(RetryConfig(http = HttpRetryConfig(
            enabled = true,
            maxRetries = 2,
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 5,
        )))
        try {
            try {
                cache.getBlocking(url("/always-fail.bin"),
                    GetOptions(strategy = CacheStrategy.NetworkFirst()))
                fail("exhausted retries with nothing cached must throw")
            } catch (_: MediaCacheException) {
                // expected - the real HTTP cause is carried on the message
            }
            assertEquals("1 initial + 2 retries", 3, server.requestCount)
        } finally {
            cache.destroy()
        }
    }

    // `perStatusCode` opens the retry lane for 429 only; other codes stay on
    // the stricter cache default.
    @Test
    fun perStatusCodeOverrideOpensRetryLaneForSpecificCode() {
        server.enqueue(MockResponse().setResponseCode(429).setBody("rate-limited"))
        server.enqueue(MockResponse().setResponseCode(429).setBody("rate-limited"))
        server.enqueue(MockResponse().setResponseCode(200).setBody("recovered"))

        val cache = makeCache(RetryConfig(http = HttpRetryConfig(
            enabled = true,
            maxRetries = 0, // global HTTP retries off
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 5,
            perStatusCode = mapOf(
                429 to StatusCodeRetryConfig(retry = true, backoffMs = 5, maxRetries = 3),
            ),
        )))
        try {
            val result = cache.getBlocking(url("/rate-limited.bin"),
                GetOptions(strategy = CacheStrategy.NetworkFirst()))
            assertNotNull(result)
            assertEquals(3, server.requestCount)
        } finally {
            cache.destroy()
        }
    }

    // Per-request retry overrides cache-level retry (per-lane sparse merge).
    @Test
    fun perRequestRetryOverridesCacheLevel() {
        server.enqueue(MockResponse().setResponseCode(503).setBody("fail"))
        server.enqueue(MockResponse().setResponseCode(200).setBody("recovered"))

        val cache = makeCache(RetryConfig(http = HttpRetryConfig(
            enabled = true,
            maxRetries = 0,
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 5,
        )))
        try {
            val perRequest = RetryConfig(http = HttpRetryConfig(
                maxRetries = 2,
                backoff = RetryBackoff.FIXED,
                backoffDelayMs = 5,
            ))
            val result = cache.getBlocking(url("/override.bin"),
                GetOptions(
                    strategy = CacheStrategy.NetworkFirst(),
                    retry = perRequest,
                ))
            assertNotNull("per-request override must unlock retries", result)
            assertEquals(2, server.requestCount)
        } finally {
            cache.destroy()
        }
    }

    // `http.enabled: false` at the per-request level disables retries even
    // if the cache-level policy would allow them.
    @Test
    fun perRequestEnabledFalseDisablesRetries() {
        server.enqueue(MockResponse().setResponseCode(503).setBody("fail"))
        server.enqueue(MockResponse().setResponseCode(503).setBody("fail"))

        val cache = makeCache(RetryConfig(http = HttpRetryConfig(
            enabled = true,
            maxRetries = 5,
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 5,
        )))
        try {
            val perRequest = RetryConfig(http = HttpRetryConfig(enabled = false))
            try {
                cache.getBlocking(url("/no-retry.bin"),
                    GetOptions(
                        strategy = CacheStrategy.NetworkFirst(),
                        retry = perRequest,
                    ))
                fail("failed fetch with nothing cached must throw")
            } catch (_: MediaCacheException) {
                // expected
            }
            assertEquals("enabled:false must short-circuit the HTTP lane",
                1, server.requestCount)
        } finally {
            cache.destroy()
        }
    }

    // 4xx (non-408/429) status codes are NOT retriable by default.
    @Test
    fun nonRetriable4xxDoesNotRetry() {
        server.enqueue(MockResponse().setResponseCode(404).setBody("nope"))

        val cache = makeCache(RetryConfig(http = HttpRetryConfig(
            enabled = true,
            maxRetries = 5,
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 5,
        )))
        try {
            try {
                cache.getBlocking(url("/notfound.bin"),
                    GetOptions(strategy = CacheStrategy.NetworkFirst()))
                fail("non-retriable 4xx with nothing cached must throw")
            } catch (_: MediaCacheException) {
                // expected
            }
            assertEquals(
                "4xx (except 408/429) must not retry even with maxRetries set",
                1, server.requestCount
            )
        } finally {
            cache.destroy()
        }
    }

    // ── Transport lane (reconnect) ──────────────────────────────────
    //
    // Mirror of `RetryTransportLaneTests` in the Swift package. The
    // socket policy `DISCONNECT_AT_START` makes MockWebServer accept
    // the TCP connection and then close it without ever reading the
    // request or sending response bytes - OkHttp surfaces this as an
    // `IOException`, the executor catches it and returns `code = 0`,
    // and the C++ engine routes the result to the transport lane.
    //
    // Caveat: OkHttp's `retryOnConnectionFailure = true` (default) can
    // re-issue idempotent GETs internally a couple of times before
    // giving up on a single executor call, so the raw `requestCount`
    // is inflated relative to the cache engine's per-attempt count.
    // We use range assertions for that reason - the meaningful invariants
    // are (a) the engine made *at least* the expected attempts, and
    // (b) it didn't exceed `transport.maxRetries` by orders of magnitude.

    @Test
    fun maxReconnectRetriesZeroFailsFastOnTransportError() {
        // Queue a single drop; subsequent attempts (if any) would block
        // because the dispatcher has no more responses, so a bogus retry
        // would be very visible in test runtime.
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))

        val cache = makeCache(RetryConfig(transport = TransportRetryConfig(
            enabled = true,
            maxRetries = 0,
            waitForReconnect = true,
        )))
        try {
            val start = System.nanoTime()
            var failed = false
            try {
                cache.getBlocking(url("/no-reconnect.bin"),
                    GetOptions(strategy = CacheStrategy.NetworkFirst()))
            } catch (_: MediaCacheException) {
                failed = true
            }
            val elapsedMs = (System.nanoTime() - start) / 1_000_000

            assertTrue("transport.maxRetries:0 must not retry transport failures",
                failed)
            assertTrue("fail-fast should complete promptly (got ${elapsedMs}ms)",
                elapsedMs < 1_000)
            // 1 engine attempt; OkHttp may add a couple of internal retries
            // on top, so we cap at a generous upper bound.
            assertTrue("engine must hit the server at least once " +
                       "(requestCount=${server.requestCount})",
                server.requestCount >= 1)
            assertTrue("fail-fast must not span multiple engine attempts " +
                       "(requestCount=${server.requestCount})",
                server.requestCount <= 5)
        } finally {
            cache.destroy()
        }
    }

    @Test
    fun retryOnReconnectFalseSkipsOnlineWaitButStillRetries() {
        // 1 initial + 2 backoff retries = 3 engine attempts, all dropped.
        repeat(8) {
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        }

        val cache = makeCache(RetryConfig(transport = TransportRetryConfig(
            enabled = true,
            maxRetries = 2,              // 2 backoff retries
            waitForReconnect = false,    // skip online-wait
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 10,
        )))
        try {
            // With waitForReconnect=true this would park indefinitely -
            // but we set false, so the engine ignores the offline state
            // and just runs the bounded backoff loop.
            cache.setOnline(false)

            val start = System.nanoTime()
            var failed = false
            try {
                cache.getBlocking(url("/no-online-wait.bin"),
                    GetOptions(strategy = CacheStrategy.NetworkFirst()))
            } catch (_: MediaCacheException) {
                failed = true
            }
            val elapsedMs = (System.nanoTime() - start) / 1_000_000

            assertTrue("all attempts must fail with the connection drop", failed)
            assertTrue("must not wait for online when waitForReconnect:false " +
                       "(elapsed=${elapsedMs}ms)",
                elapsedMs < 2_000)
            assertTrue("should make at least 3 engine attempts (1 initial + 2 retries) " +
                       "(requestCount=${server.requestCount})",
                server.requestCount >= 3)
            assertTrue("must not exceed transport.maxRetries by an order of magnitude " +
                       "(requestCount=${server.requestCount})",
                server.requestCount <= 15)
        } finally {
            cache.destroy()
        }
    }

    @Test
    fun waitsWhileOfflineThenResumesOnReconnect() {
        // First attempt: dropped at the socket. Second attempt (after we
        // flip back online): a real 200 response.
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
        server.enqueue(MockResponse().setResponseCode(200).setBody("reconnect-payload"))

        val cache = makeCache(RetryConfig(transport = TransportRetryConfig(
            enabled = true,
            maxRetries = 2,
            waitForReconnect = true,
            reconnectWaitMs = -1,     // unbounded - gated on setOnline()
            backoff = RetryBackoff.FIXED,
            backoffDelayMs = 20,
        )))
        try {
            cache.setOnline(false)

            // `getBlocking` is synchronous - drive it off-thread so we
            // can flip online halfway.
            val resultRef = AtomicReference<CachedMedia?>(null)
            val done = CountDownLatch(1)
            val worker = thread(start = true) {
                resultRef.set(cache.getBlocking(url("/reconnect.bin"),
                    GetOptions(strategy = CacheStrategy.NetworkFirst())))
                done.countDown()
            }

            // Give the engine a beat to issue the first fetch, hit the
            // socket reset, and park in `waitForOnline`.
            Thread.sleep(250)
            assertNull("download must still be pending while offline",
                resultRef.get())

            // Flip online → retry loop should wake up, re-fetch, succeed.
            cache.setOnline(true)

            assertTrue("get() must complete after reconnect",
                done.await(5, TimeUnit.SECONDS))
            worker.join(1_000)

            val fetched = resultRef.get()
            assertNotNull("retry must succeed after reconnect", fetched)
            assertTrue("payload should be non-empty",
                (fetched?.sizeBytes ?: 0L) > 0)
            // Wire-level invariant: at least the dropped + recovered hits.
            assertTrue("server should have seen >= 2 hits (dropped + recovered) " +
                       "(requestCount=${server.requestCount})",
                server.requestCount >= 2)
        } finally {
            cache.destroy()
        }
    }
}
