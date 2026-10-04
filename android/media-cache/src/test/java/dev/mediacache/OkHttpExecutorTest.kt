package dev.mediacache

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.concurrent.TimeUnit

class OkHttpExecutorTest {
    private lateinit var server: MockWebServer
    private lateinit var executor: OkHttpExecutor

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        executor = OkHttpExecutor()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun url(path: String = "/test"): String = server.url(path).toString()

    // ─── execute ────────────────────────────────────────────────

    @Test
    fun `execute returns status code and body`() {
        server.enqueue(MockResponse().setBody("hello").setResponseCode(200))

        val result = executor.execute(url(), "GET", emptyMap())

        assertEquals(200, (result[0] as Int))
        assertArrayEquals("hello".toByteArray(), result[2] as ByteArray)
        assertNull(result[3])
    }

    @Test
    fun `execute returns headers lowercase`() {
        server.enqueue(
            MockResponse()
                .setBody("ok")
                .addHeader("X-Custom-Header", "value123")
        )

        val result = executor.execute(url(), "GET", emptyMap())

        @Suppress("UNCHECKED_CAST")
        val headers = result[1] as Map<String, String>
        assertEquals("value123", headers["x-custom-header"])
    }

    @Test
    fun `execute sends custom headers`() {
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url(), "GET", mapOf("Authorization" to "Bearer abc"))

        val request = server.takeRequest()
        assertEquals("Bearer abc", request.getHeader("Authorization"))
    }

    @Test
    fun `execute handles 404`() {
        server.enqueue(MockResponse().setResponseCode(404).setBody("not found"))

        val result = executor.execute(url(), "GET", emptyMap())

        assertEquals(404, (result[0] as Int))
    }

    @Test
    fun `execute returns error message on connection failure`() {
        server.shutdown()

        val result = executor.execute(url(), "GET", emptyMap())

        assertEquals(0, (result[0] as Int))
        assertNotNull(result[3])
    }

    @Test
    fun `execute HEAD sends no body`() {
        server.enqueue(MockResponse().setResponseCode(200))

        executor.execute(url(), "HEAD", emptyMap())

        val request = server.takeRequest()
        assertEquals("HEAD", request.method)
        assertEquals(0L, request.bodySize)
    }

    @Test
    fun `execute POST sends empty body`() {
        server.enqueue(MockResponse().setBody("ok"))

        executor.execute(url(), "POST", emptyMap())

        val request = server.takeRequest()
        assertEquals("POST", request.method)
    }

    // ─── streaming (openStream / readChunk / closeStream) ───────

    @Test
    fun `openStream returns status and streamId`() {
        server.enqueue(MockResponse().setBody("stream-data"))

        val result = executor.openStream(url(), "GET", emptyMap())

        assertEquals(200, (result[0] as Int))
        val streamId = (result[3] as Long)
        assertTrue(streamId > 0)
        assertNull(result[4])

        executor.closeStream(streamId)
    }

    @Test
    fun `readChunk returns body bytes incrementally`() {
        val body = "abcdefghij" // 10 bytes
        server.enqueue(MockResponse().setBody(body))

        val result = executor.openStream(url(), "GET", emptyMap())
        val streamId = (result[3] as Long)

        val chunk1 = executor.readChunk(streamId, 5)
        assertEquals("abcde", String(chunk1))

        val chunk2 = executor.readChunk(streamId, 5)
        assertEquals("fghij", String(chunk2))

        val chunk3 = executor.readChunk(streamId, 5)
        assertEquals(0, chunk3.size)

        executor.closeStream(streamId)
    }

    @Test
    fun `closeStream on invalid id does not crash`() {
        executor.closeStream(99999L)
    }

    @Test
    fun `readChunk on invalid streamId returns empty`() {
        val bytes = executor.readChunk(99999L, 100)
        assertEquals(0, bytes.size)
    }

    @Test
    fun `openStream error returns error message`() {
        server.shutdown()

        val result = executor.openStream(url(), "GET", emptyMap())

        assertEquals(0, (result[0] as Int))
        assertNotNull(result[4])
    }

    // ─── cancel ─────────────────────────────────────────────────

    @Test
    fun `cancel does not crash when no matching calls`() {
        executor.cancel("https://nonexistent.example.com/file")
    }

    // ─── timeouts ───────────────────────────────────────────────

    @Test
    fun `execute gives up on a body that stalls past the stall timeout`() {
        server.enqueue(MockResponse().setBody("late").setBodyDelay(2, TimeUnit.SECONDS))

        val result = executor.execute(url(), "GET", emptyMap(), stallTimeoutMs = 200)

        assertEquals(0, (result[0] as Int))
        assertNotNull(result[3])
    }

    @Test
    fun `execute keeps a slow but steady body`() {
        val body = "0123456789"
        server.enqueue(MockResponse().setBody(body).throttleBody(2, 100, TimeUnit.MILLISECONDS))

        val result = executor.execute(url(), "GET", emptyMap(), stallTimeoutMs = 300)

        assertEquals(200, (result[0] as Int))
        assertEquals(body, String(result[2] as ByteArray))
    }

    @Test
    fun `readChunk ends a stream that stalls past the stall timeout`() {
        server.enqueue(MockResponse().setBody("late").setBodyDelay(2, TimeUnit.SECONDS))

        val result = executor.openStream(url(), "GET", emptyMap(), stallTimeoutMs = 200)
        val streamId = (result[3] as Long)
        val started = System.nanoTime()
        val chunk = executor.readChunk(streamId, 4)
        val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)

        assertEquals(0, chunk.size)
        assertTrue("stalled read took ${elapsedMs}ms", elapsedMs < 1500)
        executor.closeStream(streamId)
    }

    // ─── large body ─────────────────────────────────────────────

    @Test
    fun `execute handles large body`() {
        val largeBody = ByteArray(1024 * 1024) { (it % 256).toByte() }
        server.enqueue(MockResponse().setBody(okio.Buffer().write(largeBody)))

        val result = executor.execute(url(), "GET", emptyMap())

        assertEquals(200, (result[0] as Int))
        val received = result[2] as ByteArray
        assertEquals(largeBody.size, received.size)
        assertArrayEquals(largeBody, received)
    }
}
