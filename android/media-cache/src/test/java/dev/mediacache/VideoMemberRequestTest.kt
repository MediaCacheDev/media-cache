package dev.mediacache

import org.junit.Assert.*
import org.junit.Test

/**
 * Pure-JVM tests for [VideoMemberRequest] — the manifest/segment/key
 * classification and `DataSpec`-range → member-range mapping used by
 * [VideoMemberDataSource]. No NativeBridge / Android framework needed
 * (`C.LENGTH_UNSET` is an inlined `-1` compile-time constant).
 */
class VideoMemberRequestTest {

    // ─── classify ───────────────────────────────────────────────

    @Test
    fun `m3u8 master and media playlists are manifests`() {
        assertEquals(MemberKind.MANIFEST, VideoMemberRequest.classify("https://cdn/x/master.m3u8"))
        assertEquals(MemberKind.MANIFEST, VideoMemberRequest.classify("https://cdn/x/720p/playlist.m3u8"))
    }

    @Test
    fun `mpd is a manifest`() {
        assertEquals(MemberKind.MANIFEST, VideoMemberRequest.classify("https://cdn/x/manifest.mpd"))
    }

    @Test
    fun `m3u extension is a manifest`() {
        assertEquals(MemberKind.MANIFEST, VideoMemberRequest.classify("https://cdn/x/legacy.m3u"))
    }

    @Test
    fun `key extension is a key`() {
        assertEquals(MemberKind.KEY, VideoMemberRequest.classify("https://keys/x/enc.key"))
    }

    @Test
    fun `ts m4s mp4 aac are segments`() {
        assertEquals(MemberKind.SEGMENT, VideoMemberRequest.classify("https://cdn/x/seg0.ts"))
        assertEquals(MemberKind.SEGMENT, VideoMemberRequest.classify("https://cdn/x/seg0.m4s"))
        assertEquals(MemberKind.SEGMENT, VideoMemberRequest.classify("https://cdn/x/init.mp4"))
        assertEquals(MemberKind.SEGMENT, VideoMemberRequest.classify("https://cdn/x/audio.aac"))
    }

    @Test
    fun `query string and fragment are ignored for classification`() {
        assertEquals(MemberKind.MANIFEST,
            VideoMemberRequest.classify("https://cdn/x/master.m3u8?token=abc&exp=123"))
        assertEquals(MemberKind.SEGMENT,
            VideoMemberRequest.classify("https://cdn/x/seg0.ts?sig=xyz#frag"))
    }

    @Test
    fun `classification is case insensitive`() {
        assertEquals(MemberKind.MANIFEST, VideoMemberRequest.classify("https://cdn/X/MASTER.M3U8"))
        assertEquals(MemberKind.SEGMENT, VideoMemberRequest.classify("https://cdn/X/SEG0.TS"))
    }

    @Test
    fun `unknown extension falls back to segment`() {
        assertEquals(MemberKind.SEGMENT, VideoMemberRequest.classify("https://cdn/x/chunk-00001"))
    }

    // ─── rangeOf ────────────────────────────────────────────────

    private val unset = -1L // C.LENGTH_UNSET

    @Test
    fun `whole resource maps to null range`() {
        assertNull(VideoMemberRequest.rangeOf(position = 0L, length = unset))
    }

    @Test
    fun `bounded sub-range maps to closed exclusive-end range`() {
        // EXT-X-BYTERANGE / DASH segment: bytes [1000, 1500)
        assertEquals(ByteRange(1000L, 1500L), VideoMemberRequest.rangeOf(1000L, 500L))
    }

    @Test
    fun `bounded range from zero maps to closed range`() {
        // First byte-range segment of a single-file representation: [0, 1000)
        assertEquals(ByteRange(0L, 1000L), VideoMemberRequest.rangeOf(0L, 1000L))
    }

    @Test
    fun `open-ended from offset maps to open range`() {
        // Resume / open-ended read from an offset to EOF: [2048, )
        assertEquals(ByteRange(2048L, -1L), VideoMemberRequest.rangeOf(2048L, unset))
    }
}
