package dev.mediacache

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.FileNotFoundException
import java.io.IOException
import kotlin.concurrent.thread

/**
 * Serves result bodies that have no file as `content://` URIs, so every
 * [CachedMedia] has a `src` Android loaders accept (Glide, Coil,
 * `ImageView.setImageURI`, React Native's `<Image>`): a
 * [CacheStrategy.NetworkOnly] body from memory, and a stored body from a
 * storage adapter that keeps no files, streamed through the cache.
 *
 * Merged into the app from the library manifest, `exported=false`: only this
 * app can open the URIs unless it grants a permission on one. Read-only, and a
 * pipe, so the reader cannot seek - video goes through `stream()` instead.
 */
class ResultBodyProvider : ContentProvider() {

    override fun onCreate(): Boolean {
        ResultBodies.authority = context?.packageName?.let { "$it$AUTHORITY_SUFFIX" }
        return true
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("result bodies are read-only: $uri")
        val media = ResultBodies.mediaFor(uri)
            ?: throw FileNotFoundException("result body was released or collected: $uri")
        val (read, write) = ParcelFileDescriptor.createPipe()
        thread(name = "mediacache-body-pipe", isDaemon = true) {
            try {
                ParcelFileDescriptor.AutoCloseOutputStream(write).use { media.writeBodyTo(it) }
            } catch (_: IOException) {
                // The reader closed early - a decoder that had enough, or a
                // cancelled load - or a stored body was evicted mid-read.
            }
        }
        return read
    }

    override fun query(
        uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?,
    ): Cursor? {
        val media = ResultBodies.mediaFor(uri) ?: return null
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns, 1).apply {
            addRow(columns.map { if (it == OpenableColumns.SIZE) media.bodySize else uri.lastPathSegment })
        }
    }

    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(
        uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?,
    ): Int = 0

    internal companion object {
        const val AUTHORITY_SUFFIX = ".mediacache.body"
    }
}
