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
 * Serves network-only bodies from memory as `content://` URIs, so a
 * [CacheStrategy.NetworkOnly] result has a `src` every Android loader accepts
 * (Glide, Coil, `ImageView.setImageURI`, React Native's `<Image>`).
 *
 * Merged into the app from the library manifest, `exported=false`: only this
 * app can open the URIs unless it grants a permission on one. Read-only, and a
 * pipe, so the reader cannot seek - video goes through `stream()` instead.
 */
class NetworkOnlyBodyProvider : ContentProvider() {

    override fun onCreate(): Boolean {
        NetworkOnlyBodies.authority = context?.packageName?.let { "$it$AUTHORITY_SUFFIX" }
        return true
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("network-only bodies are read-only: $uri")
        val body = NetworkOnlyBodies.bodyFor(uri)
            ?: throw FileNotFoundException("network-only body was released or collected: $uri")
        val (read, write) = ParcelFileDescriptor.createPipe()
        thread(name = "mediacache-body-pipe", isDaemon = true) {
            try {
                ParcelFileDescriptor.AutoCloseOutputStream(write).use { it.write(body) }
            } catch (_: IOException) {
                // The reader closed early - a decoder that had enough, or a cancelled load.
            }
        }
        return read
    }

    override fun query(
        uri: Uri, projection: Array<out String>?, selection: String?,
        selectionArgs: Array<out String>?, sortOrder: String?,
    ): Cursor? {
        val body = NetworkOnlyBodies.bodyFor(uri) ?: return null
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns, 1).apply {
            addRow(columns.map { if (it == OpenableColumns.SIZE) body.size.toLong() else uri.lastPathSegment })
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
