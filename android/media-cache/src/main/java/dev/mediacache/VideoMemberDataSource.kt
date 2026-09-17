package dev.mediacache

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import java.io.Closeable
import java.io.IOException

/**
 * Classification + range mapping for [VideoMemberDataSource]. Extracted as a
 * pure object so the tricky bits (manifest detection, `DataSpec` → member range)
 * are unit-testable on the JVM without the native (JNI) [VideoMemberStore].
 */
internal object VideoMemberRequest {

    /**
     * Map a request URL to a [MemberKind]. Only the extension (sans query /
     * fragment) is used: `.m3u8`/`.m3u`/`.mpd` → manifest, `.key` → key,
     * everything else → segment.
     *
     * Manifest detection is the load-bearing case - the first manifest request
     * establishes the store's master / parent key. Media (variant) playlists are
     * `.m3u8` too, so they also map to manifest (manifest TTL). HLS AES keys
     * without a `.key` extension fall through to segment kind (TTL only - does
     * not affect correctness, since the member id is the URL either way).
     */
    fun classify(url: String): MemberKind {
        val path = url.substringBefore('?').substringBefore('#').lowercase()
        return when {
            path.endsWith(".m3u8") || path.endsWith(".m3u") || path.endsWith(".mpd") -> MemberKind.MANIFEST
            path.endsWith(".key") -> MemberKind.KEY
            else -> MemberKind.SEGMENT
        }
    }

    /**
     * Map a `DataSpec`'s `position`/`length` to a member byte range.
     * - whole resource (`position == 0`, length unset) → `null`
     * - bounded sub-range (length set) → closed `[position, position + length)`
     *   (matches the C++ exclusive-end convention)
     * - open-ended from an offset (position > 0, length unset) → `[position, )`
     */
    fun rangeOf(position: Long, length: Long): ByteRange? = when {
        position == 0L && length == C.LENGTH_UNSET.toLong() -> null
        length != C.LENGTH_UNSET.toLong() -> ByteRange(position, position + length)
        else -> ByteRange(position, -1L)
    }
}

/**
 * ExoPlayer `DataSource.Factory` for adaptive streaming (HLS/DASH) that routes
 * every manifest, segment and key fetch through a single per-video
 * [VideoMemberStore] - "one cache entry per video".
 *
 * Unlike iOS (which runs a local proxy and rewrites playlists), ExoPlayer parses
 * the manifest itself and requests each URL through this one factory, so no proxy
 * or URL rewriting is needed. The first manifest request establishes the store's
 * parent key (master manifest); all segments / keys / media playlists live under
 * it. Per-class TTLs, signed-URL resolution (resolve / reuse-until-expiry /
 * re-sign + retry on 401/403) and offline replay all apply via the store.
 *
 * The factory **owns** the store: wrap it with `DefaultMediaSourceFactory(...)`
 * (which auto-detects HLS/DASH from the `MediaItem` URI) and [close] it when the
 * player is released - the store borrows the cache's storage + HTTP client, so it
 * must be closed before the owning [MediaCache].
 */
@UnstableApi
class VideoMemberDataSourceFactory internal constructor(
    private val store: VideoMemberStore,
) : DataSource.Factory, Closeable {

    /** The owned store, exposed for advanced callers (e.g. prefetch / offline warming). */
    val videoMemberStore: VideoMemberStore get() = store

    override fun createDataSource(): DataSource = VideoMemberDataSource(store)

    override fun close() = store.close()
}

/**
 * A `DataSource` that serves one HLS/DASH member (manifest, segment or key, or a
 * byte-range slice of one) from a shared [VideoMemberStore]. Each `open()` pulls
 * the whole member (or requested range) into memory via [VideoMemberStore.fetchThrough]
 * - cache-hit or network - then streams it out. This mirrors the iOS proxy's
 * fetch-then-serve model and keeps `read()` non-blocking once `open()` returns.
 *
 * One store is shared across every `DataSource` the factory creates, so the
 * master manifest noted on the first `open()` anchors the parent key for all of
 * them.
 */
@UnstableApi
class VideoMemberDataSource internal constructor(
    private val store: VideoMemberStore,
) : BaseDataSource(/* isNetwork = */ true) {

    private var uri: Uri? = null
    private var data: ByteArray? = null
    private var readPosition = 0
    private var bytesRemaining = 0
    private var opened = false

    override fun open(dataSpec: DataSpec): Long {
        uri = dataSpec.uri
        transferInitializing(dataSpec)

        val url = dataSpec.uri.toString()
        val kind = VideoMemberRequest.classify(url)
        // The first manifest seen establishes the master / parent key.
        store.note(url, isManifest = kind == MemberKind.MANIFEST)

        val range = VideoMemberRequest.rangeOf(dataSpec.position, dataSpec.length)
        val bytes = try {
            store.fetchThrough(url, kind, range)
        } catch (e: VideoMemberException) {
            throw IOException("VideoMemberStore fetch failed for $url", e)
        }

        // fetchThrough already honoured the requested range, so the returned
        // bytes are exactly what this DataSpec asked for - serve from index 0.
        data = bytes
        readPosition = 0
        bytesRemaining = bytes.size
        opened = true
        transferStarted(dataSpec)
        return bytesRemaining.toLong()
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (bytesRemaining == 0) return C.RESULT_END_OF_INPUT
        val toRead = minOf(length, bytesRemaining)
        System.arraycopy(data!!, readPosition, buffer, offset, toRead)
        readPosition += toRead
        bytesRemaining -= toRead
        bytesTransferred(toRead)
        return toRead
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        if (opened) {
            opened = false
            transferEnded()
        }
        data = null
        uri = null
        readPosition = 0
        bytesRemaining = 0
    }
}
