package dev.mediacache

import android.net.Uri
import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * The network-only bodies [NetworkOnlyBodyProvider] serves as `content://` URIs.
 *
 * Holds each [CachedMedia] weakly: a URI opens for as long as the app keeps the
 * result (or a [Handle] holding it) reachable, and stops once it is collected
 * or [CachedMedia.release]d. The bytes live on the [CachedMedia] itself, so
 * nothing here keeps them alive.
 */
internal object NetworkOnlyBodies {

    /** Set by the provider when the app process starts; null if the provider was removed. */
    @Volatile
    var authority: String? = null

    private class Entry(val token: String, media: CachedMedia, queue: ReferenceQueue<CachedMedia>) :
        WeakReference<CachedMedia>(media, queue)

    private val entries = ConcurrentHashMap<String, Entry>()
    private val collected = ReferenceQueue<CachedMedia>()

    /** A fresh URI for a body, or null when no provider is registered. */
    fun newUri(): Uri? {
        val auth = authority ?: return null
        return Uri.Builder().scheme("content").authority(auth).appendPath(UUID.randomUUID().toString()).build()
    }

    fun register(uri: Uri, media: CachedMedia) {
        dropCollected()
        val token = uri.lastPathSegment ?: return
        entries[token] = Entry(token, media, collected)
    }

    /** The body behind [uri], or null once it was released or collected. */
    fun bodyFor(uri: Uri): ByteArray? {
        dropCollected()
        val token = uri.lastPathSegment ?: return null
        return entries[token]?.get()?.body
    }

    fun release(uri: Uri) {
        uri.lastPathSegment?.let { entries.remove(it) }
    }

    internal val size: Int get() = entries.size

    private fun dropCollected() {
        while (true) {
            val ref = collected.poll() as? Entry ?: return
            entries.remove(ref.token, ref)
        }
    }

    /** Test hook: behave as if the garbage collector reclaimed the result behind [uri]. */
    internal fun simulateCollected(uri: Uri) {
        val entry = entries[uri.lastPathSegment] ?: return
        entry.clear()
        entry.enqueue()
    }
}
