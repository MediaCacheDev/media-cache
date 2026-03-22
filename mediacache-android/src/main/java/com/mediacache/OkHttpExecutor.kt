package com.mediacache

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class OkHttpExecutor {
    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    private val openStreams = ConcurrentHashMap<Long, Response>()
    private val nextStreamId = AtomicLong(1)

    @Suppress("unused") // Called from JNI
    fun execute(url: String, method: String, headers: Map<String, String>): Array<Any?> {
        return try {
            val request = buildRequest(url, method, headers)
            val response = client.newCall(request).execute()
            val respHeaders = extractHeaders(response)
            val body = response.body?.use { it.bytes() } ?: ByteArray(0)
            arrayOf(Integer.valueOf(response.code), respHeaders, body, null)
        } catch (e: Exception) {
            arrayOf(Integer.valueOf(0), HashMap<String, String>(), ByteArray(0), e.message)
        }
    }

    @Suppress("unused") // Called from JNI — opens HTTP connection, returns metadata without reading body
    fun openStream(url: String, method: String, headers: Map<String, String>): Array<Any?> {
        return try {
            val request = buildRequest(url, method, headers)
            val response = client.newCall(request).execute()
            val respHeaders = extractHeaders(response)
            val contentLength = response.body?.contentLength() ?: -1L
            val streamId = nextStreamId.getAndIncrement()
            openStreams[streamId] = response
            arrayOf(
                Integer.valueOf(response.code),
                respHeaders,
                java.lang.Long.valueOf(contentLength),
                java.lang.Long.valueOf(streamId),
                null
            )
        } catch (e: Exception) {
            arrayOf(Integer.valueOf(0), HashMap<String, String>(), java.lang.Long.valueOf(-1L), java.lang.Long.valueOf(0L), e.message)
        }
    }

    @Suppress("unused") // Called from JNI — reads next chunk from an open stream
    fun readChunk(streamId: Long, maxBytes: Int): ByteArray {
        val response = openStreams[streamId] ?: return ByteArray(0)
        return try {
            val source = response.body?.source() ?: return ByteArray(0)
            val buf = ByteArray(maxBytes)
            val read = source.read(buf, 0, maxBytes)
            if (read <= 0) ByteArray(0)
            else if (read == maxBytes) buf
            else buf.copyOfRange(0, read)
        } catch (e: Exception) {
            Log.w(TAG, "readChunk error for stream $streamId: ${e.message}")
            ByteArray(0)
        }
    }

    @Suppress("unused") // Called from JNI — closes an open stream
    fun closeStream(streamId: Long) {
        val response = openStreams.remove(streamId)
        try {
            response?.close()
        } catch (_: Exception) {}
    }

    @Suppress("unused") // Called from JNI
    fun cancel(url: String) {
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

    companion object {
        private const val TAG = "OkHttpExecutor"
    }
}
