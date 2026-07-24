package dev.mediacache

import android.content.Context
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector

/**
 * Parser for the public `bitrate` option — the single knob that drives both
 * warm/prefetch rendition selection and player ABR capping across every layer.
 *
 * Mirrors the web `parseBitrate` / C++ core semantics: it turns a `bitrate`
 * string into the native wire pair `(preference, maxBitrate)` the JNI
 * `warmVideoSection` and the C-ABI expect (`0` = highest, `1` = lowest,
 * `2` = bits/sec cap).
 */
object BitrateOption {
    /** Native wire pair: `preference` (0/1/2) + `maxBitrate` bits/sec (`-1` when N/A). */
    data class Parsed(val preference: Int, val maxBitrate: Long)

    private val RE = Regex("^(\\d+(?:\\.\\d+)?)\\s*([kmg])?$")

    /**
     * Parse a `bitrate` string. Accepts unset / `""` / `"highest"` / `"auto"`
     * (→ highest), `"lowest"`, plain bits/sec digits, or a numeric string with a
     * `k`/`M`/`G` suffix. Lenient — unparseable input resolves to highest.
     */
    fun parse(bitrate: String?): Parsed {
        if (bitrate == null) return Parsed(0, -1L)
        val s = bitrate.trim().lowercase()
        if (s.isEmpty() || s == "highest" || s == "auto") return Parsed(0, -1L)
        if (s == "lowest") return Parsed(1, -1L)
        val m = RE.matchEntire(s)
        if (m != null) {
            var n = m.groupValues[1].toDouble()
            when (m.groupValues[2]) {
                "k" -> n *= 1_000
                "m" -> n *= 1_000_000
                "g" -> n *= 1_000_000_000
            }
            if (n.isFinite() && n > 0) return Parsed(2, n.toLong())
        }
        return Parsed(0, -1L)
    }

    /**
     * The ExoPlayer `setMaxVideoBitrate` value for a `bitrate` string, or `null`
     * for `highest` (no cap). `lowest` clamps to `1` (ExoPlayer then picks the
     * smallest rendition); a numeric cap passes through (bits/sec).
     */
    fun maxVideoBitrate(bitrate: String?): Int? {
        val p = parse(bitrate)
        return when (p.preference) {
            1 -> 1
            2 -> p.maxBitrate.coerceIn(1L, Int.MAX_VALUE.toLong()).toInt()
            else -> null
        }
    }
}

/**
 * Apply a `bitrate` cap to a fresh [ExoPlayer.Builder] via a
 * [DefaultTrackSelector]. No-op for `highest`/unset. Call before `build()`.
 */
@UnstableApi
fun ExoPlayer.Builder.applyBitrate(context: Context, bitrate: String?): ExoPlayer.Builder {
    val cap = BitrateOption.maxVideoBitrate(bitrate) ?: return this
    val ts = DefaultTrackSelector(context)
    ts.parameters = ts.buildUponParameters().setMaxVideoBitrate(cap).build()
    return setTrackSelector(ts)
}

/**
 * Apply a `bitrate` cap to an existing [DefaultTrackSelector] (for player sites
 * that already construct their own). No-op for `highest`/unset.
 */
@UnstableApi
fun DefaultTrackSelector.applyBitrate(bitrate: String?) {
    val cap = BitrateOption.maxVideoBitrate(bitrate) ?: return
    parameters = buildUponParameters().setMaxVideoBitrate(cap).build()
}
